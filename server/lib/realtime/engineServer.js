// Engine.IO v4 server: admission, sessions, heartbeat and the polling and WebSocket transports with upgrade.
//
// Wire behavior follows engine.io 6.6.12 (MIT, notice in LICENSE.socket.io) so
// socket.io-client 4.x peers on older PortOS releases keep connecting:
// handshake `0{sid,upgrades,pingInterval,pingTimeout,maxPayload}`, the
// server-initiated ping/pong heartbeat, `2probe`/`3probe` plus `5` upgrade with
// a `6` noop flush of the pending poll, the same HTTP error bodies and the same
// close reasons ('transport close', 'transport error', 'ping timeout',
// 'parse error', 'forced close'), plus 'write buffer overflow'.
//
// Admission is the security boundary for host-control events (shells included):
// - every request and upgrade, with or without a sid, runs the `use()`
//   middleware chain first; a middleware error answers 400 MIDDLEWARE_FAILURE;
// - a handshake (no sid) must also pass `allowRequest`, refused with 403 on
//   polling and a written 400 + destroyed socket on an upgrade;
// - CORS headers are added only once a request is admitted (a known session,
//   or a handshake or preflight `allowRequest` accepted); engine.io's `cors`
//   middleware ran before admission and reflected them on refusals too;
// - session ids are 15 bytes from crypto.randomBytes (120 bits);
// - polling bodies and WebSocket messages over `maxHttpBufferSize` are
//   refused (413, or ws close 1009 → 'transport error');
// - malformed packets close the session ('parse error'), and every callback
//   that runs outside a request handler is guarded so a peer cannot throw
//   into Node's event loop.
// Not implemented (unused by PortOS): EIO=3, JSONP polling, WebTransport,
// HTTP response compression, the `cookie` option and per-packet send callbacks.

import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { decodeEnginePacket, decodeEnginePayload, encodeEnginePacket, encodeEnginePayload, ENGINE_PROTOCOL } from './protocol.js';

function packetDataBytes(data) {
  return typeof data === 'string' ? Buffer.byteLength(data) : data?.byteLength ?? data?.size ?? 0;
}

function oversizedPacketBytes(data, dataBytes, limit) {
  // A text packet includes its Engine.IO packet type byte.
  const bytes = dataBytes + (typeof data === 'string' ? 1 : 0);
  return bytes > limit ? bytes : 0;
}

function logOversizedPacket(conn, event, bytes) {
  const label = typeof event === 'string' ? JSON.stringify(event.slice(0, 80)) : 'message';
  console.warn(`⚠️ realtime socket ${conn.id} refused oversized ${label} packet (${bytes} bytes)`);
}

export const ENGINE_ERRORS = Object.freeze({
  UNKNOWN_TRANSPORT: 0,
  UNKNOWN_SID: 1,
  BAD_HANDSHAKE_METHOD: 2,
  BAD_REQUEST: 3,
  FORBIDDEN: 4,
  UNSUPPORTED_PROTOCOL_VERSION: 5,
});

export const ENGINE_ERROR_MESSAGES = Object.freeze({
  0: 'Transport unknown',
  1: 'Session ID unknown',
  2: 'Bad handshake method',
  3: 'Bad request',
  4: 'Forbidden',
  5: 'Unsupported protocol version',
});

const TRANSPORT_UPGRADES = Object.freeze({ polling: ['websocket'], websocket: [] });
const kResponseHeaders = Symbol('realtimeResponseHeaders');
const noop = () => {};

export const generateSessionId = () => randomBytes(15).toString('base64url');

// Run a callback that is outside any request handler (timer, socket event):
// an exception becomes a log line instead of an uncaught exception.
const guard = (label, fn) => (...args) => {
  try {
    return fn(...args);
  } catch (err) {
    console.error(`❌ realtime ${label} failed: ${err?.message ?? err}`);
    return undefined;
  }
};

// engine.io's header-char table: TAB, 0x20-0x7E and 0x80-0xFF are valid.
const hasInvalidHeaderChar = (value) => {
  const text = `${value}`;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!(code === 9 || (code >= 32 && code <= 126) || (code >= 128 && code <= 255))) return true;
  }
  return false;
};

// --- CORS (the subset of the `cors` package engine.io used) ---

const isOriginAllowed = (origin, allowed) => {
  if (Array.isArray(allowed)) return allowed.some((entry) => isOriginAllowed(origin, entry));
  if (typeof allowed === 'string') return origin === allowed;
  if (allowed instanceof RegExp) return allowed.test(origin);
  return !!allowed;
};

const addVary = (res, field) => {
  const current = res.getHeader('Vary');
  if (!current) return res.setHeader('Vary', field);
  const list = String(current).split(/\s*,\s*/);
  if (list.includes('*') || list.some((entry) => entry.toLowerCase() === field.toLowerCase())) return undefined;
  return res.setHeader('Vary', `${current}, ${field}`);
};

const joinList = (value) => (Array.isArray(value) ? value.join(',') : value);

// Apply CORS headers to an admitted request; for a preflight, also answer it.
const applyCors = (options, req, res, preflight) => {
  const requestOrigin = req.headers.origin;
  if (!options.origin || options.origin === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (typeof options.origin === 'string') {
    res.setHeader('Access-Control-Allow-Origin', options.origin);
    addVary(res, 'Origin');
  } else {
    if (requestOrigin && isOriginAllowed(requestOrigin, options.origin)) res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    addVary(res, 'Origin');
  }
  if (options.credentials === true) res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (preflight) {
    res.setHeader('Access-Control-Allow-Methods', joinList(options.methods ?? 'GET,HEAD,PUT,PATCH,POST,DELETE'));
    let allowedHeaders = options.allowedHeaders ?? options.headers;
    if (!allowedHeaders) {
      allowedHeaders = req.headers['access-control-request-headers'];
      addVary(res, 'Access-Control-Request-Headers');
    }
    allowedHeaders = joinList(allowedHeaders);
    if (allowedHeaders) res.setHeader('Access-Control-Allow-Headers', allowedHeaders);
    if (options.maxAge != null && `${options.maxAge}`) res.setHeader('Access-Control-Max-Age', `${options.maxAge}`);
  }
  const exposed = joinList(options.exposedHeaders);
  if (exposed) res.setHeader('Access-Control-Expose-Headers', exposed);
};

// --- transports ---

const createTransportBase = (name, req) => {
  const transport = new EventEmitter();
  Object.assign(transport, {
    name,
    writable: false,
    readyState: 'open',
    discarded: false,
    protocol: ENGINE_PROTOCOL,
    supportsBinary: !req._query.b64,
    sid: undefined,
  });
  transport.discard = () => { transport.discarded = true; };
  transport.onError = (message, description) => {
    if (transport.listenerCount('error') === 0) return;
    const err = new Error(message);
    err.type = 'TransportError';
    err.description = description;
    transport.emit('error', err);
  };
  transport.onPacket = (packet) => transport.emit('packet', packet);
  transport.onClose = () => {
    transport.readyState = 'closed';
    transport.emit('close');
  };
  transport.close = (fn, terminate) => {
    if (transport.readyState === 'closed' || transport.readyState === 'closing') return;
    transport.readyState = 'closing';
    transport.doClose(fn || noop, terminate);
  };
  transport.responseHeaders = (request, headers = {}) => {
    headers['cache-control'] = 'no-store';
    transport.emit('headers', headers, request);
    return headers;
  };
  return transport;
};

const createPollingTransport = (req, { maxHttpBufferSize }) => {
  const transport = createTransportBase('polling', req);
  transport.maxHttpBufferSize = maxHttpBufferSize;
  transport.closeTimeout = 30 * 1000;
  let pollReq = null;
  let pollRes = null;
  let dataReq = null;
  let shouldClose = null;

  const onPollRequest = (request, res) => {
    if (pollReq) {
      transport.onError('overlap from client');
      res.writeHead(400);
      res.end();
      return;
    }
    pollReq = request;
    pollRes = res;
    const onClose = guard('poll close', () => transport.onError('poll connection closed prematurely'));
    request.on('close', onClose);
    request.cleanup = () => {
      request.removeListener('close', onClose);
      pollReq = null;
      pollRes = null;
    };
    transport.writable = true;
    transport.emit('ready');
    if (transport.writable && shouldClose) transport.send([{ type: 'noop' }]);
  };

  const onDataRequest = (request, res) => {
    if (dataReq) {
      transport.onError('data request overlap from client');
      res.writeHead(400);
      res.end();
      return;
    }
    if (request.headers['content-type'] === 'application/octet-stream') {
      transport.onError('invalid content');
      res.writeHead(400).end();
      return;
    }
    dataReq = request;
    let body = '';
    let length = 0;
    let exceeded = false;
    const cleanup = () => {
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('close', onClose);
      dataReq = null;
    };
    const onClose = guard('poll data close', () => {
      cleanup();
      transport.onError('data request connection closed prematurely');
    });
    const onData = guard('poll data', (chunk) => {
      length += Buffer.byteLength(chunk);
      if (length > transport.maxHttpBufferSize) {
        exceeded = true;
        res.writeHead(413).end();
        cleanup();
        return;
      }
      body += chunk;
    });
    const onEnd = guard('poll data end', () => {
      if (exceeded) return;
      cleanup();
      transport.onData(body);
      res.writeHead(200, transport.responseHeaders(request, { 'Content-Type': 'text/html', 'Content-Length': '2' }));
      res.end('ok');
    });
    request.on('close', onClose);
    request.setEncoding('utf8');
    request.on('data', onData);
    request.on('end', onEnd);
  };

  transport.onRequest = (request) => {
    const res = request.res;
    request.res = null;
    if (request.method === 'GET') onPollRequest(request, res);
    else if (request.method === 'POST') onDataRequest(request, res);
    else {
      res.writeHead(500);
      res.end();
    }
  };

  transport.onData = (payload) => {
    for (const packet of decodeEnginePayload(payload, 'nodebuffer')) {
      if (packet.type === 'close') {
        transport.onClose();
        return;
      }
      transport.onPacket(packet);
    }
  };

  const baseOnClose = transport.onClose;
  transport.onClose = () => {
    if (transport.writable) transport.send([{ type: 'noop' }]);
    baseOnClose();
  };

  transport.send = (packets) => {
    transport.writable = false;
    if (shouldClose) {
      packets.push({ type: 'close' });
      shouldClose();
      shouldClose = null;
    }
    const body = encodeEnginePayload(packets);
    const request = pollReq;
    const res = pollRes;
    if (!res) return;
    res.writeHead(200, transport.responseHeaders(request, {
      'Content-Type': 'text/plain; charset=UTF-8',
      'Content-Length': Buffer.byteLength(body),
    }));
    res.end(body);
    request.cleanup();
    transport.emit('drain');
  };

  transport.doClose = (fn) => {
    let closeTimer;
    if (dataReq) dataReq.destroy();
    const onClose = () => {
      clearTimeout(closeTimer);
      fn();
      transport.onClose();
    };
    if (transport.writable) {
      transport.send([{ type: 'close' }]);
      onClose();
    } else if (transport.discarded) {
      onClose();
    } else {
      shouldClose = onClose;
      closeTimer = setTimeout(guard('poll close timeout', onClose), transport.closeTimeout);
    }
  };
  return transport;
};

const createWebSocketTransport = (req) => {
  const transport = createTransportBase('websocket', req);
  const ws = req.websocket;
  ws.on('message', guard('websocket message', (data, isBinary) => {
    transport.onPacket(decodeEnginePacket(isBinary ? data : data.toString(), 'nodebuffer'));
  }));
  ws.once('close', guard('websocket close', () => transport.onClose()));
  ws.on('error', guard('websocket error', (err) => transport.onError('websocket error', err?.stack)));
  transport.writable = true;
  transport.onRequest = noop;

  transport.send = (packets) => {
    transport.writable = false;
    packets.forEach((packet, index) => {
      const last = index === packets.length - 1;
      ws.send(encodeEnginePacket(packet, transport.supportsBinary), guard('websocket send', (err) => {
        if (err) {
          transport.onError('write error', err.stack);
          return;
        }
        if (last) {
          transport.emit('drain');
          transport.writable = true;
          transport.emit('ready');
        }
      }));
    });
  };
  transport.doClose = (fn, terminate) => {
    if (terminate) ws.terminate();
    else ws.close();
    fn?.();
  };
  return transport;
};

// --- engine socket (one session) ---

const createEngineSocket = ({ id, engine, transport, req }) => {
  const conn = new EventEmitter();
  let pingIntervalTimer = null;
  let pingTimeoutTimer = null;
  let hasRefreshedPingTimeout = false;
  let writeBufferBytes = 0;
  const cleanupFns = [];
  const { opts } = engine;

  Object.assign(conn, {
    id,
    server: engine,
    request: req,
    protocol: ENGINE_PROTOCOL,
    remoteAddress: req?.websocket?._socket?.remoteAddress ?? req?.socket?.remoteAddress,
    readyState: 'opening',
    upgrading: false,
    upgraded: false,
    writeBuffer: [],
    transport: null,
  });

  const flush = () => {
    if (conn.readyState === 'closed' || !conn.transport.writable || conn.writeBuffer.length === 0) return;
    const buffer = conn.writeBuffer;
    conn.writeBuffer = [];
    writeBufferBytes = 0;
    conn.emit('flush', buffer);
    engine.emit('flush', conn, buffer);
    conn.transport.send(buffer);
    conn.emit('drain');
    engine.emit('drain', conn);
  };

  const schedulePing = () => {
    pingIntervalTimer = setTimeout(guard('ping', () => {
      hasRefreshedPingTimeout = false;
      pingTimeoutTimer = setTimeout(guard('ping timeout', () => onClose('ping timeout')), opts.pingTimeout);
      sendPacket('ping');
    }), opts.pingInterval);
  };

  const clearTransport = (terminate = false) => {
    while (cleanupFns.length) cleanupFns.shift()();
    conn.transport.on('error', noop);
    conn.transport.close(undefined, terminate);
  };

  const onClose = (reason, description) => {
    if (conn.readyState === 'closed') return;
    conn.readyState = 'closed';
    clearTimeout(pingIntervalTimer);
    clearTimeout(pingTimeoutTimer);
    pingTimeoutTimer = null;
    conn.writeBuffer = [];
    writeBufferBytes = 0;
    if (reason === 'write buffer overflow') conn.transport.discard();
    clearTransport(reason === 'ping timeout' || reason === 'write buffer overflow');
    conn.emit('close', reason, description);
  };

  const onError = (err) => onClose('transport error', err);

  const onPacket = (packet) => {
    if (conn.readyState !== 'open') return;
    conn.emit('packet', packet);
    if (pingTimeoutTimer !== null && !hasRefreshedPingTimeout && packet.type !== 'pong') {
      pingTimeoutTimer.refresh();
      hasRefreshedPingTimeout = true;
    }
    switch (packet.type) {
      case 'ping':
        onError(new Error('invalid heartbeat direction'));
        break;
      case 'pong':
        if (pingTimeoutTimer === null) break;
        clearTimeout(pingTimeoutTimer);
        pingTimeoutTimer = null;
        schedulePing();
        conn.emit('heartbeat');
        break;
      case 'error':
        onClose('parse error');
        break;
      case 'message':
        conn.emit('data', packet.data);
        conn.emit('message', packet.data);
        break;
      default:
        break;
    }
  };

  const setTransport = (next) => {
    const handlers = {
      error: guard('transport error', onError),
      ready: guard('transport ready', flush),
      packet: guard('transport packet', onPacket),
      close: guard('transport close', () => onClose('transport close')),
    };
    conn.transport = next;
    next.once('error', handlers.error);
    next.on('ready', handlers.ready);
    next.on('packet', handlers.packet);
    next.once('close', handlers.close);
    cleanupFns.push(() => {
      for (const [event, handler] of Object.entries(handlers)) next.removeListener(event, handler);
    });
  };

  const sendPacket = (type, data, options = {}) => {
    if (conn.readyState === 'closing' || conn.readyState === 'closed') return;
    const packet = { type, options: { ...options, compress: options.compress !== false } };
    if (data) packet.data = data;
    conn.emit('packetCreate', packet);
    if (conn.readyState === 'closed') return;
    // Empty packets still occupy a queue entry.
    const dataBytes = packetDataBytes(packet.data);
    if (type === 'message') {
      const oversized = oversizedPacketBytes(packet.data, dataBytes, opts.maxHttpBufferSize);
      if (oversized) {
        logOversizedPacket(conn, options.event, oversized);
        return;
      }
    }
    const queuedBytes = writeBufferBytes + Math.max(1, dataBytes);
    if (queuedBytes > opts.maxWriteBufferBytes) {
      console.log(`⚠️ realtime socket ${conn.id} write buffer overflow (${writeBufferBytes} bytes queued, ${queuedBytes} bytes attempted)`);
      onClose('write buffer overflow');
      return;
    }
    writeBufferBytes = queuedBytes;
    conn.writeBuffer.push(packet);
    flush();
  };

  conn.send = (data, options) => {
    sendPacket('message', data, typeof options === 'object' && options ? options : {});
    return conn;
  };
  conn.write = conn.send;

  conn.writeMessages = (messages, options) => {
    // Validate the whole Socket.IO packet before sending a binary header.
    // Without all its attachments the client cannot decode the next event.
    if (messages.length > 1) {
      for (const message of messages) {
        const oversized = oversizedPacketBytes(message, packetDataBytes(message), opts.maxHttpBufferSize);
        if (!oversized) continue;
        logOversizedPacket(conn, options.event, oversized);
        return;
      }
    }
    for (const message of messages) conn.write(message, options);
  };

  conn.getAvailableUpgrades = () => (opts.allowUpgrades
    ? (TRANSPORT_UPGRADES[conn.transport.name] || []).filter((name) => opts.transports.includes(name))
    : []);

  const closeTransport = (discard) => {
    if (discard) conn.transport.discard();
    conn.transport.close(() => onClose('forced close'));
  };

  conn.close = (discard) => {
    if (discard && (conn.readyState === 'open' || conn.readyState === 'closing')) return closeTransport(discard);
    if (conn.readyState !== 'open') return undefined;
    conn.readyState = 'closing';
    if (conn.writeBuffer.length) {
      conn.once('drain', () => closeTransport(discard));
      return undefined;
    }
    return closeTransport(discard);
  };

  // Probe and switch to a WebSocket transport opened with this session's sid.
  conn.maybeUpgrade = (next) => {
    conn.upgrading = true;
    let candidate = next;
    let checkTimer = null;
    const upgradeTimer = setTimeout(guard('upgrade timeout', () => {
      cleanup();
      if (candidate?.readyState === 'open') candidate.close();
    }), opts.upgradeTimeout);
    // Answer the pending poll with a noop so the client can pause polling.
    const check = guard('upgrade check', () => {
      if (conn.transport.name === 'polling' && conn.transport.writable) conn.transport.send([{ type: 'noop' }]);
    });
    const onUpgradePacket = guard('upgrade packet', (packet) => {
      if (packet.type === 'ping' && packet.data === 'probe') {
        candidate.send([{ type: 'pong', data: 'probe' }]);
        conn.emit('upgrading', candidate);
        clearInterval(checkTimer);
        checkTimer = setInterval(check, 100);
      } else if (packet.type === 'upgrade' && conn.readyState !== 'closed') {
        cleanup();
        conn.transport.discard();
        conn.upgraded = true;
        // The session keeps its heartbeat deadline across a transport upgrade.
        clearTransport();
        setTransport(candidate);
        conn.emit('upgrade', candidate);
        flush();
        if (conn.readyState === 'closing') candidate.close(() => onClose('forced close'));
      } else {
        cleanup();
        candidate.close();
      }
    });
    const onFailure = guard('upgrade failure', () => {
      cleanup();
      candidate?.close();
      candidate = null;
    });
    function cleanup() {
      conn.upgrading = false;
      clearInterval(checkTimer);
      clearTimeout(upgradeTimer);
      if (candidate) {
        candidate.removeListener('packet', onUpgradePacket);
        candidate.removeListener('close', onFailure);
        candidate.removeListener('error', onFailure);
      }
      conn.removeListener('close', onFailure);
    }
    candidate.on('packet', onUpgradePacket);
    candidate.once('close', onFailure);
    candidate.once('error', onFailure);
    conn.once('close', onFailure);
  };

  setTransport(transport);
  conn.readyState = 'open';
  transport.sid = id;
  sendPacket('open', JSON.stringify({
    sid: id,
    upgrades: conn.getAvailableUpgrades(),
    pingInterval: opts.pingInterval,
    pingTimeout: opts.pingTimeout,
    maxPayload: opts.maxHttpBufferSize,
  }));
  if (conn.readyState === 'open') {
    conn.emit('open');
    schedulePing();
  }
  return conn;
};

// --- HTTP refusals ---

const abortRequest = (res, code, context) => {
  const status = code === ENGINE_ERRORS.FORBIDDEN ? 403 : 400;
  const message = context?.message ? context.message : ENGINE_ERROR_MESSAGES[code];
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code, message }));
};

const abortUpgrade = (socket, code, context = {}) => {
  socket.on('error', noop);
  if (socket.writable) {
    const message = context.message || ENGINE_ERROR_MESSAGES[code];
    socket.write(`HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-type: text/html\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  }
  socket.destroy();
};

// The response object engine middleware sees during a WebSocket upgrade:
// headers it sets are added to the 101 response; end() refuses the upgrade.
const createUpgradeResponse = (req, socket) => {
  const res = new EventEmitter();
  req[kResponseHeaders] = {};
  socket.once('close', () => res.emit('close'));
  Object.assign(res, {
    req,
    socket,
    headersSent: false,
    writableEnded: false,
    setHeader: (name, value) => { req[kResponseHeaders][name] = value; },
    getHeader: (name) => req[kResponseHeaders][name],
    removeHeader: (name) => { delete req[kResponseHeaders][name]; },
    write: noop,
    writeHead: () => res,
    end: () => {
      res.writableEnded = true;
      res.emit('finish');
      socket.destroy();
    },
  });
  return res;
};

const runMiddleware = (middleware, req, res) => new Promise((resolve, reject) => {
  let settled = false;
  const next = (err) => {
    if (settled) return;
    settled = true;
    if (err) reject(err);
    else resolve();
  };
  try {
    Promise.resolve(middleware(req, res, next)).catch(next);
  } catch (err) {
    next(err);
  }
});

// --- engine server ---

export const createEngine = (options = {}) => {
  const engine = new EventEmitter();
  const opts = {
    pingTimeout: 20000,
    pingInterval: 25000,
    upgradeTimeout: 10000,
    maxHttpBufferSize: 1e6,
    maxWriteBufferBytes: 64 * 1024 * 1024,
    transports: ['polling', 'websocket'],
    allowUpgrades: true,
    cors: false,
    ...options,
  };
  const middlewares = [];
  let wss = null;

  Object.assign(engine, { opts, clients: Object.create(null), clientsCount: 0, middlewares });

  engine.generateId = () => generateSessionId();
  engine.use = (fn) => { middlewares.push(fn); };

  const emitConnectionError = (req, code, context) => {
    engine.emit('connection_error', { req, code, message: ENGINE_ERROR_MESSAGES[code], context });
  };

  const prepare = (req) => {
    if (!req._query) req._query = Object.fromEntries(new URL(req.url, 'https://socket.io').searchParams.entries());
  };

  // Always returns a promise; with no middleware the callback runs synchronously.
  const applyMiddlewares = (req, res, callback) => {
    if (middlewares.length === 0) {
      try {
        callback();
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    let chain = Promise.resolve();
    for (const middleware of middlewares) chain = chain.then(() => runMiddleware(middleware, req, res));
    return chain.then(() => callback(), (err) => callback(err || new Error('middleware failure')));
  };

  const allowHandshake = (req, fn) => {
    if (!opts.allowRequest) return fn();
    let answered = false;
    return opts.allowRequest(req, (message, success) => {
      if (answered) return undefined;
      answered = true;
      if (!success) return fn(ENGINE_ERRORS.FORBIDDEN, { message });
      return fn();
    });
  };

  const verify = (req, upgrade, fn) => {
    const transport = req._query.transport;
    if (!opts.transports.includes(transport)) return fn(ENGINE_ERRORS.UNKNOWN_TRANSPORT, { transport });
    if (hasInvalidHeaderChar(req.headers.origin)) {
      const origin = req.headers.origin;
      req.headers.origin = null;
      return fn(ENGINE_ERRORS.BAD_REQUEST, { name: 'INVALID_ORIGIN', origin });
    }
    const sid = req._query.sid;
    if (sid) {
      const client = engine.clients[sid];
      if (!client) return fn(ENGINE_ERRORS.UNKNOWN_SID, { sid });
      if (!upgrade && client.transport.name !== transport) {
        return fn(ENGINE_ERRORS.BAD_REQUEST, { name: 'TRANSPORT_MISMATCH', transport, previousTransport: client.transport.name });
      }
      const protocol = req._query.EIO === '4' ? 4 : 3;
      if (client.protocol !== protocol) {
        return fn(ENGINE_ERRORS.BAD_REQUEST, { name: 'PROTOCOL_MISMATCH', protocol, previousProtocol: client.protocol });
      }
      return fn();
    }
    if (req.method !== 'GET') return fn(ENGINE_ERRORS.BAD_HANDSHAKE_METHOD, { method: req.method });
    if (transport === 'websocket' && !upgrade) return fn(ENGINE_ERRORS.BAD_REQUEST, { name: 'TRANSPORT_HANDSHAKE_ERROR' });
    return allowHandshake(req, fn);
  };

  const handshake = async (transportName, req, closeConnection) => {
    if (req._query.EIO !== '4') {
      emitConnectionError(req, ENGINE_ERRORS.UNSUPPORTED_PROTOCOL_VERSION, { protocol: 3 });
      closeConnection(ENGINE_ERRORS.UNSUPPORTED_PROTOCOL_VERSION);
      return;
    }
    let id;
    try {
      id = await engine.generateId(req);
    } catch (error) {
      emitConnectionError(req, ENGINE_ERRORS.BAD_REQUEST, { name: 'ID_GENERATION_ERROR', error });
      closeConnection(ENGINE_ERRORS.BAD_REQUEST);
      return;
    }
    const transport = transportName === 'polling'
      ? createPollingTransport(req, { maxHttpBufferSize: opts.maxHttpBufferSize })
      : createWebSocketTransport(req);
    const conn = createEngineSocket({ id, engine, transport, req });
    if (conn.readyState === 'closed') {
      if (transportName === 'polling') closeConnection(ENGINE_ERRORS.BAD_REQUEST);
      return;
    }
    transport.on('headers', (headers, request) => {
      if (!request._query.sid) engine.emit('initial_headers', headers, request);
      engine.emit('headers', headers, request);
    });
    transport.onRequest(req);
    engine.clients[id] = conn;
    engine.clientsCount++;
    conn.once('close', () => {
      delete engine.clients[id];
      engine.clientsCount--;
    });
    engine.emit('connection', conn);
  };

  const isPreflight = (req) => opts.cors && req.method === 'OPTIONS';

  const answerPreflight = (req, res) => {
    applyCors(opts.cors, req, res, true);
    res.statusCode = opts.cors.optionsSuccessStatus ?? 204;
    res.setHeader('Content-Length', '0');
    res.end();
  };

  engine.handleRequest = (req, res) => {
    try {
      prepare(req);
    } catch {
      abortRequest(res, ENGINE_ERRORS.BAD_REQUEST, { name: 'INVALID_URL' });
      return;
    }
    req.res = res;
    const done = guard('request', (code, context) => {
      if (code !== undefined) {
        emitConnectionError(req, code, context);
        abortRequest(res, code, context);
        return;
      }
      if (isPreflight(req)) {
        answerPreflight(req, res);
        return;
      }
      if (opts.cors) applyCors(opts.cors, req, res, false);
      if (req._query.sid) {
        engine.clients[req._query.sid].transport.onRequest(req);
      } else {
        handshake(req._query.transport, req, (errorCode, errorContext) => abortRequest(res, errorCode, errorContext))
          .catch((err) => console.error(`❌ realtime handshake failed: ${err?.message ?? err}`));
      }
    });
    applyMiddlewares(req, res, (err) => {
      if (err) return done(ENGINE_ERRORS.BAD_REQUEST, { name: 'MIDDLEWARE_FAILURE' });
      if (isPreflight(req)) {
        // A preflight is admitted like the handshake it announces.
        if (req._query.sid) {
          return engine.clients[req._query.sid] ? done() : done(ENGINE_ERRORS.UNKNOWN_SID, { sid: req._query.sid });
        }
        if (!opts.transports.includes(req._query.transport)) {
          return done(ENGINE_ERRORS.UNKNOWN_TRANSPORT, { transport: req._query.transport });
        }
        return allowHandshake(req, done);
      }
      return verify(req, false, done);
    }).catch((err) => console.error(`❌ realtime request admission failed: ${err?.message ?? err}`));
  };

  const onWebSocket = (req, socket, websocket) => {
    const onUpgradeError = noop;
    websocket.on('error', onUpgradeError);
    if (req._query.transport !== 'websocket') {
      websocket.close();
      return;
    }
    req.websocket = websocket;
    const sid = req._query.sid;
    if (sid) {
      const client = engine.clients[sid];
      if (!client || client.upgrading || client.upgraded) {
        websocket.close();
        return;
      }
      websocket.removeListener('error', onUpgradeError);
      client.maybeUpgrade(createWebSocketTransport(req));
      return;
    }
    handshake('websocket', req, (code, context) => abortUpgrade(socket, code, context))
      .catch((err) => console.error(`❌ realtime handshake failed: ${err?.message ?? err}`));
  };

  engine.handleUpgrade = (req, socket, upgradeHead) => {
    try {
      prepare(req);
    } catch {
      abortUpgrade(socket, ENGINE_ERRORS.BAD_REQUEST);
      return;
    }
    const res = createUpgradeResponse(req, socket);
    let head = upgradeHead;
    const done = guard('upgrade', (code, context) => {
      if (code !== undefined) {
        emitConnectionError(req, code, context);
        abortUpgrade(socket, code, context);
        return;
      }
      const copy = Buffer.from(head);
      head = null;
      if (!wss) init();
      wss.handleUpgrade(req, socket, copy, guard('websocket upgrade', (websocket) => onWebSocket(req, socket, websocket)));
    });
    applyMiddlewares(req, res, (err) => {
      if (err) return done(ENGINE_ERRORS.BAD_REQUEST, { name: 'MIDDLEWARE_FAILURE' });
      return verify(req, true, done);
    }).catch((err) => console.error(`❌ realtime upgrade admission failed: ${err?.message ?? err}`));
  };

  const init = () => {
    if (!opts.transports.includes('websocket')) return;
    wss?.close();
    wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: opts.perMessageDeflate ?? false,
      maxPayload: opts.maxHttpBufferSize,
    });
    wss.on('headers', (headersArray, req) => {
      const additional = req[kResponseHeaders] || {};
      delete req[kResponseHeaders];
      if (!req._query.sid) engine.emit('initial_headers', additional, req);
      engine.emit('headers', additional, req);
      for (const [key, value] of Object.entries(additional)) headersArray.push(`${key}: ${value}`);
    });
  };
  engine.init = init;

  engine.close = () => {
    for (const sid of Object.keys(engine.clients)) engine.clients[sid].close(true);
    wss?.close();
    return engine;
  };

  // Intercept `path` on an http(s) server; other requests reach the
  // server's existing request listeners in their original order.
  engine.attach = (server, attachOptions = {}) => {
    const path = `${(attachOptions.path || '/engine.io').replace(/\/$/, '')}${attachOptions.addTrailingSlash === false ? '' : '/'}`;
    const destroyUpgradeTimeout = attachOptions.destroyUpgradeTimeout || 1000;
    const matches = (req) => typeof req.url === 'string' && req.url.slice(0, path.length) === path;
    const listeners = server.listeners('request').slice(0);
    server.removeAllListeners('request');
    server.on('close', () => engine.close());
    server.on('listening', () => init());
    server.on('request', (req, res) => {
      if (matches(req)) {
        engine.handleRequest(req, res);
        return;
      }
      for (const listener of listeners) listener.call(server, req, res);
    });
    if (!opts.transports.includes('websocket')) return;
    init();
    server.on('upgrade', (req, socket, head) => {
      if (matches(req)) {
        engine.handleUpgrade(req, socket, head);
      } else if (attachOptions.destroyUpgrade !== false) {
        // Node destroys an unhandled upgrade, but adding this listener stops
        // that, so end a socket nobody else wrote to.
        socket.on('error', noop);
        setTimeout(() => {
          if (socket.writable && socket.bytesWritten <= 0) socket.end();
        }, destroyUpgradeTimeout);
      }
    });
  };

  return engine;
};
