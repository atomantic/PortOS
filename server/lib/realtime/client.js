// Socket.IO v5 client (`io`, `Manager`, `Socket`) for the browser, over `fetch` polling and the global WebSocket.
//
// A drop-in for the socket.io-client 4.8.4 API PortOS uses; behavior follows
// socket.io-client 4.8.4 (MIT, notice in LICENSE.socket.io):
// - `io(uri?, opts)` reuses one Manager per scheme://host:port+path unless
//   `forceNew`/`multiplex: false` or the namespace is already open on it;
// - reconnection backoff is `min(delay * 2^attempt ± jitter, delayMax)` with
//   `randomizationFactor` 0.5 drawn from Math.random, `reconnectionDelay` 1000,
//   `reconnectionDelayMax` 5000, `reconnectionAttempts` Infinity and a 20 s
//   connect `timeout` by default;
// - non-volatile emits made while disconnected are buffered and flushed on
//   connect; a volatile emit is dropped when the transport cannot write;
// - `connect()` reuses an in-flight connection and can advance a scheduled reconnect;
// - `timeout(ms)` acks call back with an Error first, `connect_error` carries
//   the server middleware's `message` and `data`, and a CONNECT_ERROR stops
//   that socket's reconnection.
// `createRealtimeClient` builds the same API over other transports
// (nodeClient.js). Listener exceptions are logged rather than thrown into the
// transport callbacks. Not implemented: `retries`, connection state recovery
// and custom parsers.

import { mixinEmitter } from './emitter.js';
import { createEngineSocket, createPollingTransport, createWebSocketTransport, guard, nextTick, parseUri } from './engineClient.js';
import { createSocketDecoder, encodeSocketPacket, isReservedEvent, PacketType, SOCKET_PROTOCOL } from './protocol.js';

export const protocol = SOCKET_PROTOCOL;

const onEvent = (emitter, event, fn) => {
  emitter.on(event, fn);
  return () => emitter.off(event, fn);
};

const createBackoff = ({ min = 100, max = 10000, factor = 2, jitter = 0 } = {}) => {
  const backoff = { ms: min, max, factor, jitter: jitter > 0 && jitter <= 1 ? jitter : 0, attempts: 0 };
  backoff.duration = () => {
    let ms = backoff.ms * backoff.factor ** backoff.attempts++;
    if (backoff.jitter) {
      const rand = Math.random();
      const deviation = Math.floor(rand * backoff.jitter * ms);
      ms = (Math.floor(rand * 10) & 1) === 0 ? ms - deviation : ms + deviation;
    }
    return Math.min(ms, backoff.max) | 0;
  };
  backoff.reset = () => { backoff.attempts = 0; };
  backoff.setMin = (value) => { backoff.ms = value; };
  backoff.setMax = (value) => { backoff.max = value; };
  backoff.setJitter = (value) => { backoff.jitter = value; };
  return backoff;
};

// Resolve `io()`'s first argument against the page location (socket.io-client url()).
// Without a page location (Node, or a test environment without a DOM),
// socket.io-client reads `loc` as `false`, so a missing uri resolves to
// `https://undefined//undefined` instead of throwing at import; kept as is.
const resolveUrl = (uri, path = '', loc = typeof location !== 'undefined' ? location : false) => {
  let text = uri;
  if (text == null) text = `${loc.protocol}//${loc.host}`;
  if (text.charAt(0) === '/') text = text.charAt(1) === '/' ? `${loc.protocol}${text}` : `${loc.host}${text}`;
  if (!/^(https?|wss?):\/\//.test(text)) text = loc ? `${loc.protocol}//${text}` : `https://${text}`;
  const parsed = parseUri(text);
  if (!parsed.port) {
    if (/^(http|ws)$/.test(parsed.protocol)) parsed.port = '80';
    else if (/^(http|ws)s$/.test(parsed.protocol)) parsed.port = '443';
  }
  parsed.path = parsed.path || '/';
  const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  parsed.id = `${parsed.protocol}://${host}:${parsed.port}${path}`;
  parsed.href = `${parsed.protocol}://${host}${loc && loc.port === parsed.port ? '' : `:${parsed.port}`}`;
  return parsed;
};

const queryKey = (query) => {
  const data = {};
  query.replace(/(?:^|&)([^&=]*)=?([^&]*)/g, (_match, key, value) => {
    if (key) Object.defineProperty(data, key, { value, enumerable: true, writable: true, configurable: true });
    return '';
  });
  return data;
};

export const createRealtimeClient = ({ transportFactories, binaryType }) => {
  function Socket(manager, nsp, opts) {
    const socket = mixinEmitter({
      io: manager,
      nsp,
      connected: false,
      recovered: false,
      receiveBuffer: [],
      sendBuffer: [],
      ids: 0,
      acks: {},
      flags: {},
      id: undefined,
      subs: undefined,
    });
    if (opts?.retries) throw new Error('realtime client does not support the retries option');
    if (opts?.auth) socket.auth = opts.auth;
    socket._opts = { ...opts };
    const localEmit = socket.emitReserved;
    let anyListeners = [];
    let pendingConnect;
    let connectTimer;
    const clearPendingConnect = () => {
      clearTimeout(connectTimer);
      connectTimer = undefined;
      pendingConnect = undefined;
    };

    const dispatch = (event, args) => {
      // Like socket.io-client, catch-all listeners receive the event name first.
      for (const listener of anyListeners.slice()) guard('onAny listener', listener)(event, ...args);
      guard(`'${String(event)}' listener`, () => localEmit(event, ...args))();
    };
    const emitLocal = (event, ...args) => guard(`'${String(event)}' listener`, () => localEmit(event, ...args))();

    const packet = (pkt) => {
      pkt.nsp = nsp;
      manager._packet(pkt);
    };

    const registerAck = (id, ack) => {
      const timeout = socket.flags.timeout ?? socket._opts.ackTimeout;
      if (timeout === undefined) {
        socket.acks[id] = ack;
        return;
      }
      const timer = setTimeout(guard('ack timeout', () => {
        delete socket.acks[id];
        socket.sendBuffer = socket.sendBuffer.filter((buffered) => buffered.id !== id);
        ack.call(socket, new Error('operation has timed out'));
      }), timeout);
      const fn = (...args) => {
        clearTimeout(timer);
        ack.apply(socket, args);
      };
      fn.withError = true;
      socket.acks[id] = fn;
    };

    const subEvents = () => {
      if (socket.subs) return;
      socket.subs = [
        onEvent(manager, 'open', () => socket.onopen()),
        onEvent(manager, 'packet', (pkt) => onPacket(pkt)),
        onEvent(manager, 'error', (err) => {
          if (!socket.connected) emitLocal('connect_error', err);
        }),
        onEvent(manager, 'close', (reason, description) => onClose(reason, description)),
      ];
    };

    socket.connect = () => {
      if (socket.connected || pendingConnect) return socket;
      subEvents();
      if (manager._reconnecting) manager._advanceReconnect?.();
      else manager.open();
      if (manager._readyState === 'open') socket.onopen();
      return socket;
    };
    socket.open = socket.connect;

    socket.emit = (event, ...args) => {
      if (isReservedEvent(event)) throw new Error(`"${String(event)}" is a reserved event name`);
      const data = [event, ...args];
      const pkt = { type: PacketType.EVENT, data, options: { compress: socket.flags.compress !== false } };
      if (typeof data[data.length - 1] === 'function') {
        const id = socket.ids++;
        registerAck(id, data.pop());
        pkt.id = id;
      }
      const writable = manager.engine?.transport?.writable;
      const connected = socket.connected && !manager.engine?._hasPingExpired();
      if (socket.flags.volatile && !writable) {
        // dropped: a volatile packet is never buffered
      } else if (connected) {
        packet(pkt);
      } else {
        socket.sendBuffer.push(pkt);
      }
      socket.flags = {};
      return socket;
    };
    socket.emitWithAck = (event, ...args) => new Promise((resolve, reject) => {
      const fn = (arg1, arg2) => (arg1 ? reject(arg1) : resolve(arg2));
      fn.withError = true;
      socket.emit(event, ...args, fn);
    });

    socket.onopen = () => {
      if (socket.connected || pendingConnect) return;
      let sent = false;
      const sendConnectPacket = (data) => {
        // Auth callbacks can outlive the transport or run more than once.
        if (pendingConnect !== sendConnectPacket || sent) return;
        sent = true;
        const attempt = (retry) => {
          if (manager._timeout !== false) {
            connectTimer = setTimeout(guard('namespace connect timeout', () => {
              if (pendingConnect !== sendConnectPacket || manager._readyState !== 'open') return;
              if (retry) {
                clearPendingConnect();
                emitLocal('connect_error', new Error('timeout'));
              } else {
                attempt(true);
              }
            }), manager._timeout);
            if (manager.opts.autoUnref) connectTimer.unref?.();
          }
          packet({ type: PacketType.CONNECT, data });
        };
        attempt(false);
      };
      pendingConnect = sendConnectPacket;
      if (typeof socket.auth === 'function') socket.auth(sendConnectPacket);
      else sendConnectPacket(socket.auth);
    };

    const clearAcks = () => {
      for (const id of Object.keys(socket.acks)) {
        if (socket.sendBuffer.some((buffered) => String(buffered.id) === id)) continue;
        const ack = socket.acks[id];
        delete socket.acks[id];
        if (ack.withError) guard('ack', ack).call(socket, new Error('socket has been disconnected'));
      }
    };

    function onClose(reason, description) {
      clearPendingConnect();
      socket.connected = false;
      socket.id = undefined;
      emitLocal('disconnect', reason, description);
      clearAcks();
    }

    const ackFor = (id) => {
      let sent = false;
      return (...args) => {
        if (sent) return;
        sent = true;
        packet({ type: PacketType.ACK, id, data: args });
      };
    };

    const onConnect = (id) => {
      socket.id = id;
      socket.recovered = false;
      socket.connected = true;
      for (const args of socket.receiveBuffer) dispatch(args[0], args.slice(1));
      socket.receiveBuffer = [];
      for (const buffered of socket.sendBuffer) packet(buffered);
      socket.sendBuffer = [];
      emitLocal('connect');
    };

    function onPacket(pkt) {
      if (pkt.nsp !== nsp) return;
      switch (pkt.type) {
        case PacketType.CONNECT:
          clearPendingConnect();
          if (pkt.data?.sid) onConnect(pkt.data.sid);
          else emitLocal('connect_error', new Error('It seems you are trying to reach a Socket.IO server in v2.x with a v3.x client, but they are not compatible (more information here: https://socket.io/docs/v3/migrating-from-2-x-to-3-0/)'));
          break;
        case PacketType.EVENT: {
          const args = pkt.data || [];
          if (pkt.id != null) args.push(ackFor(pkt.id));
          if (socket.connected) dispatch(args[0], args.slice(1));
          else socket.receiveBuffer.push(Object.freeze(args));
          break;
        }
        case PacketType.ACK: {
          const ack = socket.acks[pkt.id];
          if (typeof ack !== 'function') break;
          delete socket.acks[pkt.id];
          const args = pkt.data;
          if (ack.withError) args.unshift(null);
          guard('ack', ack).apply(socket, args);
          break;
        }
        case PacketType.DISCONNECT:
          socket.destroy();
          onClose('io server disconnect');
          break;
        case PacketType.CONNECT_ERROR: {
          socket.destroy();
          const err = new Error(pkt.data?.message ?? pkt.data);
          err.data = pkt.data?.data;
          emitLocal('connect_error', err);
          break;
        }
        default:
          break;
      }
    }

    socket.destroy = () => {
      clearPendingConnect();
      if (socket.subs) {
        socket.subs.forEach((unsubscribe) => unsubscribe());
        socket.subs = undefined;
      }
      manager._destroy(socket);
    };

    socket.disconnect = () => {
      if (socket.connected) packet({ type: PacketType.DISCONNECT });
      socket.destroy();
      if (socket.connected) onClose('io client disconnect');
      return socket;
    };
    socket.close = socket.disconnect;

    socket.compress = (compress) => {
      socket.flags.compress = compress;
      return socket;
    };
    socket.timeout = (timeout) => {
      socket.flags.timeout = timeout;
      return socket;
    };
    socket.onAny = (listener) => {
      anyListeners.push(listener);
      return socket;
    };
    socket.prependAny = (listener) => {
      anyListeners.unshift(listener);
      return socket;
    };
    socket.offAny = (listener) => {
      anyListeners = listener ? anyListeners.filter((entry) => entry !== listener) : [];
      return socket;
    };
    socket.listenersAny = () => anyListeners;

    Object.defineProperties(socket, {
      disconnected: { get: () => !socket.connected },
      active: { get: () => !!socket.subs },
      volatile: {
        get: () => {
          socket.flags.volatile = true;
          return socket;
        },
      },
    });

    if (manager._autoConnect) socket.open();
    return socket;
  }

  function Manager(uri, options) {
    let source = uri;
    let opts = options;
    if (source && typeof source === 'object') {
      opts = source;
      source = undefined;
    }
    opts = opts || {};
    opts.path = opts.path || '/socket.io';
    const manager = mixinEmitter({ nsps: {}, subs: [], opts, uri: source, engine: undefined, _readyState: 'closed', skipReconnect: false, _reconnecting: false });
    const decoder = createSocketDecoder();

    manager.reconnection = function reconnection(value) {
      if (!arguments.length) return manager._reconnection;
      manager._reconnection = !!value;
      if (!value) manager.skipReconnect = true;
      return manager;
    };
    manager.reconnectionAttempts = (value) => {
      if (value === undefined) return manager._reconnectionAttempts;
      manager._reconnectionAttempts = value;
      return manager;
    };
    manager.reconnectionDelay = (value) => {
      if (value === undefined) return manager._reconnectionDelay;
      manager._reconnectionDelay = value;
      manager.backoff?.setMin(value);
      return manager;
    };
    manager.randomizationFactor = (value) => {
      if (value === undefined) return manager._randomizationFactor;
      manager._randomizationFactor = value;
      manager.backoff?.setJitter(value);
      return manager;
    };
    manager.reconnectionDelayMax = (value) => {
      if (value === undefined) return manager._reconnectionDelayMax;
      manager._reconnectionDelayMax = value;
      manager.backoff?.setMax(value);
      return manager;
    };
    manager.timeout = function timeout(value) {
      if (!arguments.length) return manager._timeout;
      manager._timeout = value;
      return manager;
    };

    manager.reconnection(opts.reconnection !== false);
    manager.reconnectionAttempts(opts.reconnectionAttempts || Infinity);
    manager.reconnectionDelay(opts.reconnectionDelay || 1000);
    manager.reconnectionDelayMax(opts.reconnectionDelayMax || 5000);
    manager.randomizationFactor(opts.randomizationFactor ?? 0.5);
    manager.backoff = createBackoff({ min: manager.reconnectionDelay(), max: manager.reconnectionDelayMax(), jitter: manager.randomizationFactor() });
    manager.timeout(opts.timeout == null ? 20000 : opts.timeout);
    manager._autoConnect = opts.autoConnect !== false;

    const cleanup = () => {
      manager.subs.forEach((unsubscribe) => unsubscribe());
      manager.subs.length = 0;
      decoder.destroy();
    };
    manager.cleanup = cleanup;

    const maybeReconnectOnOpen = () => {
      if (!manager._reconnecting && manager._reconnection && manager.backoff.attempts === 0) reconnect();
    };

    const onclose = (reason, description) => {
      cleanup();
      manager.engine?.close();
      manager.backoff.reset();
      manager._readyState = 'closed';
      manager.emitReserved('close', reason, description);
      if (manager._readyState === 'closed' && manager._reconnection && !manager.skipReconnect) reconnect();
    };
    manager.onclose = onclose;

    const ondata = (data) => {
      let pkt;
      try {
        pkt = decoder.add(data);
      } catch (err) {
        onclose('parse error', err);
        return;
      }
      if (pkt) nextTick(() => manager.emitReserved('packet', pkt));
    };

    const onopen = () => {
      cleanup();
      manager._readyState = 'open';
      manager.emitReserved('open');
      const engine = manager.engine;
      manager.subs.push(
        onEvent(engine, 'ping', () => manager.emitReserved('ping')),
        onEvent(engine, 'data', ondata),
        onEvent(engine, 'error', (err) => manager.emitReserved('error', err)),
        onEvent(engine, 'close', onclose),
      );
    };

    manager.open = (fn) => {
      if (manager._readyState.includes('open')) return manager;
      const engine = createEngineSocket(manager.uri, manager.opts, { transportFactories, binaryType });
      manager.engine = engine;
      manager._readyState = 'opening';
      manager.skipReconnect = false;
      const openSubDestroy = onEvent(engine, 'open', () => {
        onopen();
        fn?.();
      });
      const onError = (err) => {
        cleanup();
        manager._readyState = 'closed';
        manager.emitReserved('error', err);
        if (fn) fn(err);
        else maybeReconnectOnOpen();
      };
      const errorSub = onEvent(engine, 'error', onError);
      if (manager._timeout !== false) {
        const timer = setTimeout(guard('connect timeout', () => {
          openSubDestroy();
          onError(new Error('timeout'));
          engine.close();
        }), manager._timeout);
        if (opts.autoUnref) timer.unref?.();
        manager.subs.push(() => clearTimeout(timer));
      }
      manager.subs.push(openSubDestroy, errorSub);
      return manager;
    };
    manager.connect = manager.open;

    function reconnect() {
      if (manager._reconnecting || manager.skipReconnect) return manager;
      if (manager.backoff.attempts >= manager._reconnectionAttempts) {
        manager.backoff.reset();
        manager.emitReserved('reconnect_failed');
        manager._reconnecting = false;
        return manager;
      }
      const delay = manager.backoff.duration();
      manager._reconnecting = true;
      const attempt = guard('reconnect', () => {
        cancelTimer();
        if (manager.skipReconnect) return;
        manager.emitReserved('reconnect_attempt', manager.backoff.attempts);
        if (manager.skipReconnect) return;
        manager.open((err) => {
          if (err) {
            manager._reconnecting = false;
            reconnect();
            manager.emitReserved('reconnect_error', err);
          } else {
            const attempt = manager.backoff.attempts;
            manager._reconnecting = false;
            manager.backoff.reset();
            manager.emitReserved('reconnect', attempt);
          }
        });
      });
      const timer = setTimeout(attempt, delay);
      const cancelTimer = () => {
        clearTimeout(timer);
        manager._advanceReconnect = undefined;
      };
      manager._advanceReconnect = attempt;
      if (opts.autoUnref) timer.unref?.();
      manager.subs.push(cancelTimer);
      return manager;
    }
    manager.reconnect = reconnect;

    manager.socket = (nsp, socketOpts) => {
      let socket = manager.nsps[nsp];
      if (!socket) {
        socket = Socket(manager, nsp, socketOpts);
        manager.nsps[nsp] = socket;
      } else if (manager._autoConnect && !socket.active) {
        socket.connect();
      }
      return socket;
    };

    manager._destroy = () => {
      if (Object.values(manager.nsps).some((socket) => socket.active)) return;
      manager._close();
    };

    manager._packet = (pkt) => {
      for (const message of encodeSocketPacket(pkt)) manager.engine.write(message, pkt.options);
    };

    manager._close = () => {
      manager.skipReconnect = true;
      manager._reconnecting = false;
      onclose('forced close');
    };
    manager.disconnect = manager._close;

    if (manager._autoConnect) manager.open();
    return manager;
  }

  const cache = {};

  function io(uri, options) {
    let source = uri;
    let opts = options;
    if (typeof source === 'object') {
      opts = source;
      source = undefined;
    }
    opts = opts || {};
    const parsed = resolveUrl(source, opts.path || '/socket.io');
    const { id, path } = parsed;
    const sameNamespace = cache[id] && path in cache[id].nsps;
    const newConnection = opts.forceNew || opts['force new connection'] || opts.multiplex === false || sameNamespace;
    let manager;
    if (newConnection) {
      manager = Manager(parsed.source, opts);
    } else {
      if (!cache[id]) cache[id] = Manager(parsed.source, opts);
      manager = cache[id];
    }
    if (parsed.query && !opts.query) opts.query = queryKey(parsed.query);
    return manager.socket(parsed.path, opts);
  }
  Object.assign(io, { Manager, Socket, io, connect: io, protocol: SOCKET_PROTOCOL });
  return { io, connect: io, Manager, Socket };
};

// --- browser transports ---

const fetchRequest = ({ method, uri, data, opts }) => {
  const headers = new Headers(opts.extraHeaders);
  if (method === 'POST') headers.set('content-type', 'text/plain;charset=UTF-8');
  // XHR's withCredentials=false still sends same-origin cookies, which the
  // PortOS auth gate relies on; fetch needs 'same-origin' for that.
  return fetch(uri, {
    method,
    body: method === 'POST' ? data : null,
    headers,
    credentials: opts.withCredentials ? 'include' : 'same-origin',
  }).then((res) => {
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return res.text();
  });
};

const browserTransports = Object.freeze({
  polling: (opts) => createPollingTransport(opts, { request: fetchRequest }),
  websocket: (opts) => createWebSocketTransport(opts, {
    createSocket: (uri, protocols) => (protocols ? new WebSocket(uri, protocols) : new WebSocket(uri)),
  }),
});

const browserClient = createRealtimeClient({ transportFactories: browserTransports, binaryType: 'arraybuffer' });

export const io = browserClient.io;
export const connect = browserClient.connect;
export const Manager = browserClient.Manager;
export const Socket = browserClient.Socket;
export default io;
