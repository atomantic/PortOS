// Engine.IO v4 client: handshake, heartbeat watchdog, write buffering and the polling → WebSocket upgrade probe.
//
// Browser safe: the transports are built from injected primitives, so this
// file imports neither `ws` nor Node modules. client.js supplies `fetch` and
// the global `WebSocket`; nodeClient.js supplies `ws` and `node:http(s)`.
// Behavior follows engine.io-client 6.6.4 (MIT, notice in LICENSE.socket.io):
// transports are tried in the configured order only when `tryAllTransports`
// is set (otherwise the first one is used), the client answers server pings
// and closes with 'ping timeout' after pingInterval + pingTimeout of silence,
// polling writes are split at the server's `maxPayload`, and a browser going
// `offline` closes non-localhost connections with 'transport close'.
// Not implemented (unused by PortOS): WebTransport, JSONP, `rememberUpgrade`
// across page loads beyond this module's lifetime, and cookie jars.

import { mixinEmitter } from './emitter.js';
import { decodeEnginePacket, decodeEnginePayload, encodeEnginePacket, encodeEnginePayload, ENGINE_PROTOCOL } from './protocol.js';

// Callbacks here run from socket events and promise continuations, outside
// any caller's try/catch; a throw (often from an application listener) is
// reported instead of becoming an uncaught exception or unhandled rejection.
export const guard = (label, fn) => (...args) => {
  try {
    return fn(...args);
  } catch (err) {
    console.error(`❌ realtime client ${label} failed: ${err?.message ?? err}`);
    return undefined;
  }
};

export const nextTick = (fn) => {
  Promise.resolve().then(guard('deferred callback', fn));
};

const encodeQuery = (query) => Object.keys(query)
  .filter((key) => Object.hasOwn(query, key))
  .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(query[key])}`)
  .join('&');

const decodeQuery = (text) => Object.fromEntries(text.split('&').filter(Boolean).map((pair) => {
  const [key, value] = pair.split('=');
  return [decodeURIComponent(key), decodeURIComponent(value ?? 'undefined')];
}));

// engine.io-client's cache-busting value.
const randomString = () => Date.now().toString(36).substring(3) + Math.random().toString(36).substring(2, 5);

// Split `scheme://host:port/path?query#hash` the way engine.io-client's parseuri
// does for the fields this client reads (IPv6 hosts come back unbracketed).
export const parseUri = (text) => {
  if (text.length > 8000) throw new Error('URI too long');
  const url = new URL(text);
  return {
    source: text,
    protocol: url.protocol.replace(/:$/, ''),
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port,
    path: url.pathname,
    query: url.search.replace(/^\?/, ''),
  };
};

const utf8Length = (text) => {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code < 0xd800 || code >= 0xe000) length += 3;
    else {
      i++;
      length += 4;
    }
  }
  return length;
};

// Size estimate used to keep one polling POST under the server's maxPayload.
const byteLength = (data) => (typeof data === 'string' ? utf8Length(data) : Math.ceil((data.byteLength || data.size) * 1.33));

const hasBlob = typeof Blob === 'function';

const createTransportError = (reason, description, context) => {
  const err = new Error(reason);
  err.type = 'TransportError';
  err.description = description;
  err.context = context;
  return err;
};

// --- transports ---

const createTransportBase = (name, opts) => {
  const transport = mixinEmitter({
    name,
    opts,
    query: opts.query,
    socket: opts.socket,
    supportsBinary: !opts.forceBase64,
    writable: false,
    readyState: undefined,
  });
  transport.onError = (reason, description, context) => transport.emitReserved('error', createTransportError(reason, description, context));
  transport.open = () => {
    transport.readyState = 'opening';
    transport.doOpen();
    return transport;
  };
  transport.close = () => {
    if (transport.readyState === 'opening' || transport.readyState === 'open') {
      transport.doClose();
      transport.onClose();
    }
    return transport;
  };
  transport.send = (packets) => {
    if (transport.readyState === 'open') transport.write(packets);
  };
  transport.onOpen = () => {
    transport.readyState = 'open';
    transport.writable = true;
    transport.emitReserved('open');
  };
  transport.onPacket = (packet) => transport.emitReserved('packet', packet);
  transport.onClose = (details) => {
    transport.readyState = 'closed';
    transport.emitReserved('close', details);
  };
  transport.pause = () => {};
  transport.createUri = (schema, query = {}) => {
    const { hostname, port, secure, path } = opts;
    const host = hostname.includes(':') ? `[${hostname}]` : hostname;
    const portPart = port && ((secure && Number(port) !== 443) || (!secure && Number(port) !== 80)) ? `:${port}` : '';
    const search = encodeQuery(query);
    return `${schema}://${host}${portPart}${path}${search ? `?${search}` : ''}`;
  };
  return transport;
};

// Replace Blobs with their bytes before a text (base64) encoding.
const readBlobs = (packets) => {
  if (!hasBlob || !packets.some((packet) => packet.data instanceof Blob)) return packets;
  return Promise.all(packets.map(async (packet) => (packet.data instanceof Blob
    ? { ...packet, data: await packet.data.arrayBuffer() }
    : packet)));
};

// HTTP long-polling. `request({ method, uri, data, opts })` resolves with the
// response body text or rejects with `{ status }` / an Error.
export const createPollingTransport = (opts, { request }) => {
  const transport = createTransportBase('polling', opts);
  let polling = false;

  const uri = () => {
    const query = transport.query || {};
    if (opts.timestampRequests !== false) query[opts.timestampParam] = randomString();
    if (!transport.supportsBinary && !query.sid) query.b64 = 1;
    return transport.createUri(opts.secure ? 'https' : 'http', query);
  };
  transport.uri = uri;

  const onData = (payload) => {
    for (const packet of decodeEnginePayload(payload, transport.socket.binaryType)) {
      if (transport.readyState === 'opening' && packet.type === 'open') transport.onOpen();
      if (packet.type === 'close') {
        transport.onClose({ description: 'transport closed by the server' });
        break;
      }
      transport.onPacket(packet);
    }
    if (transport.readyState !== 'closed') {
      polling = false;
      transport.emitReserved('pollComplete');
      if (transport.readyState === 'open') poll();
    }
  };

  const doPoll = () => {
    request({ method: 'GET', uri: uri(), opts }).then(
      guard('poll response', (text) => {
        if (transport.readyState !== 'closed') onData(text);
      }),
      guard('poll error', (err) => transport.onError('xhr poll error', err?.status ?? err, err)),
    );
  };

  function poll() {
    polling = true;
    doPoll();
    transport.emitReserved('poll');
  }

  transport.doOpen = () => poll();

  transport.pause = (onPause) => {
    transport.readyState = 'pausing';
    const pause = () => {
      transport.readyState = 'paused';
      onPause();
    };
    if (!polling && transport.writable) {
      pause();
      return;
    }
    let total = 0;
    if (polling) {
      total++;
      transport.once('pollComplete', () => { if (--total === 0) pause(); });
    }
    if (!transport.writable) {
      total++;
      transport.once('drain', () => { if (--total === 0) pause(); });
    }
  };

  transport.write = (packets) => {
    transport.writable = false;
    // The engine may hand over its live write buffer and keep appending to it;
    // encode the packets as they are now (reading a Blob is asynchronous).
    const batch = packets.slice();
    Promise.resolve(readBlobs(batch)).then((readable) => {
      const data = encodeEnginePayload(readable);
      return request({ method: 'POST', uri: uri(), data, opts }).then(
        guard('post response', () => {
          transport.writable = true;
          transport.emitReserved('drain');
        }),
        guard('post error', (err) => transport.onError('xhr post error', err?.status ?? err, err)),
      );
    }).catch(guard('post encode', (err) => transport.onError('xhr post error', err, err)));
  };

  transport.doClose = () => {
    const close = () => transport.write([{ type: 'close' }]);
    if (transport.readyState === 'open') close();
    else transport.once('open', close);
  };
  return transport;
};

// WebSocket. `createSocket(uri, protocols, opts)` returns an object with the
// browser WebSocket surface (onopen/onclose/onmessage/onerror, send, close).
export const createWebSocketTransport = (opts, { createSocket, send }) => {
  const transport = createTransportBase('websocket', opts);
  let ws = null;

  transport.uri = () => {
    const query = transport.query || {};
    if (opts.timestampRequests) query[opts.timestampParam] = randomString();
    if (!transport.supportsBinary) query.b64 = 1;
    return transport.createUri(opts.secure ? 'wss' : 'ws', query);
  };

  transport.doOpen = () => {
    try {
      ws = createSocket(transport.uri(), opts.protocols, opts);
    } catch (err) {
      transport.emitReserved('error', err);
      return;
    }
    ws.binaryType = transport.socket.binaryType;
    ws.onopen = guard('websocket open', () => transport.onOpen());
    ws.onclose = guard('websocket close', (closeEvent) => transport.onClose({ description: 'websocket connection closed', context: closeEvent }));
    ws.onmessage = guard('websocket message', (event) => transport.onPacket(decodeEnginePacket(event.data, transport.socket.binaryType)));
    ws.onerror = guard('websocket error', (event) => transport.onError('websocket error', event));
  };

  transport.write = (packets) => {
    transport.writable = false;
    packets.forEach((packet, index) => {
      const data = encodeEnginePacket(packet, transport.supportsBinary);
      try {
        if (send) send(ws, packet, data);
        else ws.send(data);
      } catch {
        // A send on a closing socket is surfaced by its close event.
      }
      if (index === packets.length - 1) {
        nextTick(() => {
          transport.writable = true;
          transport.emitReserved('drain');
        });
      }
    });
  };

  transport.doClose = () => {
    if (ws) {
      ws.onerror = () => {};
      ws.close();
      ws = null;
    }
  };
  return transport;
};

// --- engine socket ---

const OFFLINE_LISTENERS = [];
const withEventListeners = typeof addEventListener === 'function' && typeof removeEventListener === 'function';
if (withEventListeners) {
  addEventListener('offline', guard('offline', () => OFFLINE_LISTENERS.slice().forEach((listener) => listener())), false);
}

let priorWebsocketSuccess = false;

// `transportFactories` maps a transport name to `(opts) => transport`.
export const createEngineSocket = (uri, options = {}, { transportFactories, binaryType }) => {
  let opts = options;
  let source = uri;
  if (source && typeof source === 'object') {
    opts = source;
    source = null;
  }
  opts = { ...opts };
  if (source) {
    const parsed = parseUri(source);
    opts.hostname = parsed.host;
    opts.secure = parsed.protocol === 'https' || parsed.protocol === 'wss';
    opts.port = parsed.port;
    if (parsed.query) opts.query = parsed.query;
  } else if (opts.host) {
    opts.hostname = parseUri(`http://${opts.host}`).host;
  }

  const hasLocation = typeof location !== 'undefined';
  const engine = mixinEmitter({ binaryType, writeBuffer: [], readyState: undefined, id: null, transport: null, upgrading: false });
  engine.secure = opts.secure != null ? opts.secure : hasLocation && location.protocol === 'https:';
  if (opts.hostname && !opts.port) opts.port = engine.secure ? '443' : '80';
  engine.hostname = opts.hostname || (hasLocation ? location.hostname : 'localhost');
  engine.port = opts.port || (hasLocation && location.port ? location.port : engine.secure ? '443' : '80');
  engine.transports = (opts.transports || ['polling', 'websocket']).filter((name) => transportFactories[name]);

  engine.opts = {
    path: '/engine.io',
    agent: false,
    withCredentials: false,
    upgrade: true,
    timestampParam: 't',
    rememberUpgrade: false,
    addTrailingSlash: true,
    rejectUnauthorized: true,
    perMessageDeflate: { threshold: 1024 },
    transportOptions: {},
    closeOnBeforeunload: false,
    ...opts,
  };
  engine.opts.path = engine.opts.path.replace(/\/$/, '') + (engine.opts.addTrailingSlash ? '/' : '');
  if (typeof engine.opts.query === 'string') engine.opts.query = decodeQuery(engine.opts.query);

  let prevBufferLen = 0;
  let pingInterval = -1;
  let pingTimeout = -1;
  let maxPayload = -1;
  let pingTimeoutTime = Infinity;
  let pingTimeoutTimer = null;
  let upgrades = [];
  let beforeunloadListener = null;
  let offlineListener = null;

  if (withEventListeners) {
    if (engine.opts.closeOnBeforeunload) {
      beforeunloadListener = () => {
        if (engine.transport) {
          engine.transport.removeAllListeners();
          engine.transport.close();
        }
      };
      addEventListener('beforeunload', beforeunloadListener, false);
    }
    if (engine.hostname !== 'localhost') {
      offlineListener = () => onClose('transport close', { description: 'network connection lost' });
      OFFLINE_LISTENERS.push(offlineListener);
    }
  }

  const createTransport = (name) => {
    const query = { ...engine.opts.query, EIO: ENGINE_PROTOCOL, transport: name };
    if (engine.id) query.sid = engine.id;
    return transportFactories[name]({
      ...engine.opts,
      query,
      socket: engine,
      hostname: engine.hostname,
      secure: engine.secure,
      port: engine.port,
      ...engine.opts.transportOptions[name],
    });
  };

  const setTransport = (transport) => {
    engine.transport?.removeAllListeners();
    engine.transport = transport;
    transport
      .on('drain', onDrain)
      .on('packet', onPacket)
      .on('error', onError)
      .on('close', (reason) => onClose('transport close', reason));
  };

  const resetPingTimeout = () => {
    clearTimeout(pingTimeoutTimer);
    const delay = pingInterval + pingTimeout;
    pingTimeoutTime = Date.now() + delay;
    pingTimeoutTimer = setTimeout(guard('ping timeout', () => onClose('ping timeout')), delay);
    if (engine.opts.autoUnref) pingTimeoutTimer.unref?.();
  };

  const writablePackets = () => {
    const check = maxPayload && engine.transport.name === 'polling' && engine.writeBuffer.length > 1;
    if (!check) return engine.writeBuffer;
    let size = 1;
    for (let i = 0; i < engine.writeBuffer.length; i++) {
      const { data } = engine.writeBuffer[i];
      if (data) size += byteLength(data);
      if (i > 0 && size > maxPayload) return engine.writeBuffer.slice(0, i);
      size += 2;
    }
    return engine.writeBuffer;
  };

  const flush = () => {
    if (engine.readyState !== 'closed' && engine.transport.writable && !engine.upgrading && engine.writeBuffer.length) {
      const packets = writablePackets();
      engine.transport.send(packets);
      prevBufferLen = packets.length;
      engine.emitReserved('flush');
    }
  };
  engine.flush = flush;

  function onDrain() {
    engine.writeBuffer.splice(0, prevBufferLen);
    prevBufferLen = 0;
    if (engine.writeBuffer.length === 0) engine.emitReserved('drain');
    else flush();
  }

  const sendPacket = (type, data, options, fn) => {
    if (engine.readyState === 'closing' || engine.readyState === 'closed') return;
    const packet = { type, data, options: { ...options, compress: options?.compress !== false } };
    engine.emitReserved('packetCreate', packet);
    engine.writeBuffer.push(packet);
    if (fn) engine.once('flush', fn);
    flush();
  };

  engine.write = (msg, options, fn) => {
    sendPacket('message', msg, typeof options === 'function' ? undefined : options, typeof options === 'function' ? options : fn);
    return engine;
  };
  engine.send = engine.write;

  // True (and closes on the next tick) once the server's heartbeat is overdue,
  // e.g. after the machine slept and timers did not fire.
  engine._hasPingExpired = () => {
    if (!pingTimeoutTime) return true;
    const expired = Date.now() > pingTimeoutTime;
    if (expired) {
      pingTimeoutTime = 0;
      nextTick(() => onClose('ping timeout'));
    }
    return expired;
  };

  function onClose(reason, description) {
    if (engine.readyState !== 'opening' && engine.readyState !== 'open' && engine.readyState !== 'closing') return;
    clearTimeout(pingTimeoutTimer);
    engine.transport.removeAllListeners('close');
    engine.transport.close();
    engine.transport.removeAllListeners();
    if (beforeunloadListener) removeEventListener('beforeunload', beforeunloadListener, false);
    if (offlineListener) {
      const index = OFFLINE_LISTENERS.indexOf(offlineListener);
      if (index !== -1) OFFLINE_LISTENERS.splice(index, 1);
    }
    engine.readyState = 'closed';
    engine.id = null;
    engine.emitReserved('close', reason, description);
    engine.writeBuffer = [];
    prevBufferLen = 0;
  }

  function onError(err) {
    priorWebsocketSuccess = false;
    if (engine.opts.tryAllTransports && engine.transports.length > 1 && engine.readyState === 'opening') {
      engine.transports.shift();
      open();
      return;
    }
    engine.emitReserved('error', err);
    onClose('transport error', err);
  }

  const probe = (name) => {
    let transport = createTransport(name);
    let failed = false;
    priorWebsocketSuccess = false;

    const cleanup = () => {
      transport.removeListener('open', onTransportOpen);
      transport.removeListener('error', onProbeError);
      transport.removeListener('close', onTransportClose);
      engine.off('close', onEngineClose);
      engine.off('upgrading', onUpgrading);
    };
    const freeze = () => {
      if (failed) return;
      failed = true;
      cleanup();
      transport.close();
      transport = null;
    };
    function onProbeError(err) {
      const error = new Error(`probe error: ${err}`);
      error.transport = transport.name;
      freeze();
      engine.emitReserved('upgradeError', error);
    }
    function onTransportClose() { onProbeError('transport closed'); }
    function onEngineClose() { onProbeError('socket closed'); }
    function onUpgrading(to) {
      if (transport && to.name !== transport.name) freeze();
    }
    function onTransportOpen() {
      if (failed) return;
      transport.send([{ type: 'ping', data: 'probe' }]);
      transport.once('packet', (msg) => {
        if (failed) return;
        if (msg.type === 'pong' && msg.data === 'probe') {
          engine.upgrading = true;
          engine.emitReserved('upgrading', transport);
          if (!transport) return;
          priorWebsocketSuccess = transport.name === 'websocket';
          engine.transport.pause(() => {
            if (failed || engine.readyState === 'closed') return;
            cleanup();
            setTransport(transport);
            transport.send([{ type: 'upgrade' }]);
            engine.emitReserved('upgrade', transport);
            transport = null;
            engine.upgrading = false;
            flush();
          });
        } else {
          const err = new Error('probe error');
          err.transport = transport.name;
          engine.emitReserved('upgradeError', err);
        }
      });
    }

    transport.once('open', onTransportOpen);
    transport.once('error', onProbeError);
    transport.once('close', onTransportClose);
    engine.once('close', onEngineClose);
    engine.once('upgrading', onUpgrading);
    transport.open();
  };

  const onHandshake = (data) => {
    upgrades = (data.upgrades || []).filter((name) => engine.transports.includes(name));
    engine.emitReserved('handshake', data);
    engine.id = data.sid;
    engine.transport.query.sid = data.sid;
    pingInterval = data.pingInterval;
    pingTimeout = data.pingTimeout;
    maxPayload = data.maxPayload;
    // onOpen
    engine.readyState = 'open';
    priorWebsocketSuccess = engine.transport.name === 'websocket';
    engine.emitReserved('open');
    flush();
    if (engine.readyState === 'open' && engine.opts.upgrade) upgrades.forEach(probe);
    if (engine.readyState === 'closed') return;
    resetPingTimeout();
  };

  function onPacket(packet) {
    if (engine.readyState !== 'opening' && engine.readyState !== 'open' && engine.readyState !== 'closing') return;
    engine.emitReserved('packet', packet);
    engine.emitReserved('heartbeat');
    switch (packet.type) {
      case 'open': {
        let data;
        try {
          data = JSON.parse(packet.data);
        } catch (err) {
          onError(err);
          return;
        }
        onHandshake(data);
        break;
      }
      case 'ping':
        sendPacket('pong');
        engine.emitReserved('ping');
        engine.emitReserved('pong');
        resetPingTimeout();
        break;
      case 'error': {
        const err = new Error('server error');
        err.code = packet.data;
        onError(err);
        break;
      }
      case 'message':
        engine.emitReserved('data', packet.data);
        engine.emitReserved('message', packet.data);
        break;
      default:
        break;
    }
  }

  function open() {
    if (engine.transports.length === 0) {
      setTimeout(() => engine.emitReserved('error', 'No transports available'), 0);
      return;
    }
    const name = engine.opts.rememberUpgrade && priorWebsocketSuccess && engine.transports.includes('websocket')
      ? 'websocket'
      : engine.transports[0];
    engine.readyState = 'opening';
    const transport = createTransport(name);
    transport.open();
    setTransport(transport);
  }

  engine.close = () => {
    const close = () => {
      onClose('forced close');
      engine.transport.close();
    };
    const cleanupAndClose = () => {
      engine.off('upgrade', cleanupAndClose);
      engine.off('upgradeError', cleanupAndClose);
      close();
    };
    const waitForUpgrade = () => {
      engine.once('upgrade', cleanupAndClose);
      engine.once('upgradeError', cleanupAndClose);
    };
    if (engine.readyState === 'opening' || engine.readyState === 'open') {
      engine.readyState = 'closing';
      if (engine.writeBuffer.length) {
        engine.once('drain', () => (engine.upgrading ? waitForUpgrade() : close()));
      } else if (engine.upgrading) {
        waitForUpgrade();
      } else {
        close();
      }
    }
    return engine;
  };

  open();
  return engine;
};
