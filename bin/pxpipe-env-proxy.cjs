'use strict';

// Preloaded into pxpipe via `node --require` when HTTP_PROXY / HTTPS_PROXY is set.
// 1. Makes custom http.Agent / https.Agent instances inherit `proxyEnv: process.env`
//    (Node 24 only applies NODE_USE_ENV_PROXY to globalAgent / fetch by default).
// 2. Tunnels raw net.connect / tls.connect calls (used by pxpipe warp's CONNECT
//    passthrough and WebSocket upgrade passthrough) through HTTP_PROXY / HTTPS_PROXY
//    while honoring NO_PROXY.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { Duplex } = require('node:stream');
const { syncBuiltinESMExports } = require('node:module');

const env = process.env;
const httpProxyUrl = env.HTTP_PROXY || env.http_proxy || '';
const httpsProxyUrl = env.HTTPS_PROXY || env.https_proxy || '';

if (!httpProxyUrl && !httpsProxyUrl) {
  return;
}

const origHttpAgent = http.Agent;
const origHttpsAgent = https.Agent;
const origNetConnect = net.connect;
const origTlsConnect = tls.connect;

// 1. Patch http.Agent and https.Agent to opt into Node 24's built-in proxyEnv.
class ProxyHttpAgent extends origHttpAgent {
  constructor(options) {
    super(options && options.proxyEnv !== undefined ? options : { ...options, proxyEnv: process.env });
  }
}

class ProxyHttpsAgent extends origHttpsAgent {
  constructor(options) {
    super(options && options.proxyEnv !== undefined ? options : { ...options, proxyEnv: process.env });
  }
}

http.Agent = ProxyHttpAgent;
https.Agent = ProxyHttpsAgent;

// 2. Helpers for NO_PROXY and upstream proxy selection.
function isLoopbackHost(host) {
  if (!host) return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.');
}

function matchesNoProxy(host, port) {
  if (isLoopbackHost(host)) return true;
  const raw = env.NO_PROXY || env.no_proxy || '';
  if (!raw) return false;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  const p = port ? String(port) : '';
  for (const entry of raw.split(',')) {
    const token = entry.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    let patternHost = token;
    let patternPort = '';
    if (token.startsWith('[')) {
      const idx = token.indexOf(']');
      if (idx !== -1) {
        patternHost = token.slice(1, idx);
        if (token[idx + 1] === ':') patternPort = token.slice(idx + 2);
      }
    } else {
      const colonIdx = token.lastIndexOf(':');
      if (colonIdx !== -1 && token.indexOf(':') === colonIdx) {
        patternHost = token.slice(0, colonIdx);
        patternPort = token.slice(colonIdx + 1);
      }
    }
    if (patternPort && p && patternPort !== p) continue;
    const bare = patternHost.startsWith('.') ? patternHost.slice(1) : patternHost;
    if (h === bare || h.endsWith('.' + bare)) return true;
  }
  return false;
}

function parseProxy(urlStr) {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    let authHeader = null;
    if (u.username || u.password) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
      authHeader = `Basic ${Buffer.from(cred).toString('base64')}`;
    }
    return {
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port,
      authHeader,
    };
  } catch {
    return null;
  }
}

const parsedHttpsProxy = parseProxy(httpsProxyUrl || httpProxyUrl);

let connectingToProxy = false;

function openConnectTunnel(proxy, targetHost, targetPort, onReady, onError) {
  const authority = targetHost.includes(':') && !targetHost.startsWith('[')
    ? `[${targetHost}]:${targetPort}`
    : `${targetHost}:${targetPort}`;

  const connectOpts = { host: proxy.hostname, port: proxy.port };
  connectingToProxy = true;
  let proxySocket;
  try {
    proxySocket = proxy.protocol === 'https:'
      ? origTlsConnect({ ...connectOpts, servername: proxy.hostname })
      : origNetConnect(connectOpts);
  } finally {
    connectingToProxy = false;
  }

  let settled = false;
  let buf = Buffer.alloc(0);

  const fail = (err) => {
    if (settled) return;
    settled = true;
    proxySocket.destroy();
    onError(err);
  };

  proxySocket.on('error', fail);
  proxySocket.on('close', () => {
    if (!settled) fail(new Error(`Proxy closed connection during CONNECT ${authority}`));
  });

  const onConnect = () => {
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
    ];
    if (proxy.authHeader) {
      lines.push(`Proxy-Authorization: ${proxy.authHeader}`);
    }
    proxySocket.write(`${lines.join('\r\n')}\r\n\r\n`);
  };

  proxySocket.once(proxy.protocol === 'https:' ? 'secureConnect' : 'connect', onConnect);

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      if (buf.length > 16384) fail(new Error('Proxy CONNECT response headers too large'));
      return;
    }
    proxySocket.off('data', onData);
    const headerText = buf.subarray(0, headerEnd).toString('latin1');
    const statusLine = headerText.split('\r\n', 1)[0] || '';
    const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
    const statusCode = match ? Number(match[1]) : 0;
    if (statusCode < 200 || statusCode >= 300) {
      fail(new Error(`Proxy CONNECT ${authority} failed: ${statusLine || 'invalid response'}`));
      return;
    }
    settled = true;
    const leftover = buf.subarray(headerEnd + 4);
    if (leftover.length > 0) {
      proxySocket.unshift(leftover);
    }
    onReady(proxySocket);
  };

  proxySocket.on('data', onData);
  return proxySocket;
}

function createTunneledDuplex(proxy, targetHost, targetPort, wrapTlsOpts, connectListener) {
  let inner = null;
  let pendingWrites = [];
  let proxySock = null;

  const stream = new Duplex({
    read() {
      if (inner) inner.resume();
    },
    write(chunk, encoding, callback) {
      if (inner) {
        inner.write(chunk, encoding, callback);
      } else {
        pendingWrites.push([chunk, encoding, callback]);
      }
    },
    final(callback) {
      if (inner) {
        inner.end(callback);
      } else {
        pendingWrites.push([null, null, callback]);
      }
    },
    destroy(err, callback) {
      if (inner) inner.destroy();
      else if (proxySock) proxySock.destroy();
      for (const [, , cb] of pendingWrites) {
        cb(err || new Error('Socket destroyed before connect'));
      }
      pendingWrites = [];
      callback(err);
    },
  });

  stream.setNoDelay = (noDelay) => {
    if (inner && typeof inner.setNoDelay === 'function') inner.setNoDelay(noDelay);
    return stream;
  };

  if (typeof connectListener === 'function') {
    stream.once(wrapTlsOpts ? 'secureConnect' : 'connect', connectListener);
  }

  const attachSocket = (sock) => {
    if (stream.destroyed) {
      sock.destroy();
      return;
    }
    inner = sock;
    sock.on('data', (chunk) => {
      if (!stream.push(chunk)) sock.pause();
    });
    sock.on('end', () => stream.push(null));
    sock.on('error', (err) => stream.destroy(err));
    sock.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });

    const queued = pendingWrites;
    pendingWrites = [];
    for (const [chunk, enc, cb] of queued) {
      if (chunk === null) sock.end(cb);
      else sock.write(chunk, enc, cb);
    }

    stream.emit(wrapTlsOpts ? 'secureConnect' : 'connect');
  };

  proxySock = openConnectTunnel(
    proxy,
    targetHost,
    targetPort,
    (tunnelSocket) => {
      if (stream.destroyed) {
        tunnelSocket.destroy();
        return;
      }
      if (!wrapTlsOpts) {
        attachSocket(tunnelSocket);
        return;
      }
      connectingToProxy = true;
      let tlsSock;
      try {
        const { host: _h, port: _p, ...restTlsOpts } = wrapTlsOpts;
        tlsSock = origTlsConnect({
          ...restTlsOpts,
          socket: tunnelSocket,
          servername: wrapTlsOpts.servername || targetHost,
        });
      } finally {
        connectingToProxy = false;
      }
      tlsSock.once('secureConnect', () => attachSocket(tlsSock));
      tlsSock.on('error', (err) => stream.destroy(err));
    },
    (err) => stream.destroy(err),
  );

  return stream;
}

function shouldTunnel(opts) {
  if (connectingToProxy || !parsedHttpsProxy) return false;
  if (!opts || typeof opts !== 'object') return false;
  if (opts.path || opts.socket || opts.fd != null) return false;
  const host = opts.host || opts.hostname;
  const port = opts.port;
  if (!host || !port) return false;
  if (host === parsedHttpsProxy.hostname && Number(port) === parsedHttpsProxy.port) return false;
  if (matchesNoProxy(host, port)) return false;
  return true;
}

net.connect = function patchedNetConnect(options, connectListener) {
  if (shouldTunnel(options)) {
    return createTunneledDuplex(
      parsedHttpsProxy,
      options.host || options.hostname,
      Number(options.port),
      null,
      connectListener,
    );
  }
  return origNetConnect.apply(this, arguments);
};

tls.connect = function patchedTlsConnect(options, secureConnectListener) {
  if (shouldTunnel(options)) {
    return createTunneledDuplex(
      parsedHttpsProxy,
      options.host || options.hostname,
      Number(options.port),
      options,
      secureConnectListener,
    );
  }
  return origTlsConnect.apply(this, arguments);
};

syncBuiltinESMExports();
