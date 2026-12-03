// Socket.IO v5 server (`Server`) over the owned Engine.IO engine: namespaces, middleware, rooms, broadcasts and acks.
//
// A drop-in for the subset of socket.io 4.8.4's server API PortOS uses
// (`new Server(httpServer, opts)`, `io.of`, `io.use`, `io.to/in/except`,
// `io.emit`, `io.engine.use`, socket `join/leave/rooms`, `socket.use`,
// `socket.volatile`, `socket.timeout`, acks, `socket.disconnect`). `Server` is
// a factory, so `new Server(...)` and `Server(...)` both return the server.
// Behavior follows socket.io 4.8.4 and socket.io-adapter 2.5.6 (MIT, notice in
// LICENSE.socket.io) with an in-memory adapter only. Differences:
// - a listener or middleware that throws (or rejects) is logged instead of
//   escaping into the event loop; a rejected `io.use` middleware refuses the
//   connection like `next(err)`;
// - the served `<path>/socket.io.js` is the owned client (clientBundle.js);
// - dynamic (RegExp/function) namespaces, connection state recovery, other
//   adapters, custom parsers and `serverSideEmit` are not implemented and
//   throw if requested.

import { EventEmitter } from 'node:events';
import { getClientBundle } from './clientBundle.js';
import { createEngine, generateSessionId } from './engineServer.js';
import { createSocketDecoder, DEFAULT_MAX_ATTACHMENTS, encodeSocketPacket, isReservedEvent, PacketType } from './protocol.js';

const noop = () => {};

const describe = (err) => err?.message ?? String(err);

// Call a handler that application code supplied; a throw or a rejection is
// reported, never propagated into the event loop.
const callSafely = (label, fn, thisArg, args) => {
  try {
    const result = fn.apply(thisArg, args);
    if (result && typeof result.then === 'function') {
      result.then(undefined, (err) => console.error(`❌ realtime ${label} rejected: ${describe(err)}`));
    }
  } catch (err) {
    console.error(`❌ realtime ${label} threw: ${describe(err)}`);
  }
};

// Defer internal work to the next tick, outside every request handler.
const defer = (label, fn) => process.nextTick(() => callSafely(label, fn, undefined, []));

// Dispatch a local event to every listener, isolating each one.
const emitLocally = (emitter, label, event, args) => {
  for (const listener of emitter.rawListeners(event)) {
    if (listener.listener) emitter.removeListener(event, listener.listener);
    callSafely(`${label} '${String(event)}' listener`, listener.listener ?? listener, emitter, args);
  }
};

const assertSendable = (event) => {
  if (isReservedEvent(event)) throw new Error(`"${String(event)}" is a reserved event name`);
};

// Run a middleware chain; the first error short-circuits. A middleware that
// throws or rejects counts as next(err); a second next() call is ignored.
const runChain = (fns, arg, done) => {
  if (fns.length === 0) return done();
  const step = (i) => {
    let called = false;
    const next = (err) => {
      if (called) return;
      called = true;
      if (err) return done(err);
      if (i + 1 >= fns.length) return done();
      return step(i + 1);
    };
    try {
      const result = fns[i](arg, next);
      if (result && typeof result.then === 'function') result.then(undefined, (err) => next(err || new Error('middleware rejected')));
    } catch (err) {
      next(err);
    }
  };
  return step(0);
};

const toSet = (rooms) => new Set(Array.isArray(rooms) ? rooms : [rooms]);

// --- in-memory adapter (rooms ↔ socket ids for one namespace) ---

const createAdapter = (nsp) => {
  const adapter = new EventEmitter();
  const rooms = new Map();
  const sids = new Map();

  const removeFromRoom = (room, id) => {
    const members = rooms.get(room);
    if (!members) return;
    if (members.delete(id)) adapter.emit('leave-room', room, id);
    if (members.size === 0 && rooms.delete(room)) adapter.emit('delete-room', room);
  };

  const exceptIds = (exceptRooms) => {
    const ids = new Set();
    for (const room of exceptRooms ?? []) {
      for (const id of rooms.get(room) ?? []) ids.add(id);
    }
    return ids;
  };

  // Visit every connected socket the rooms/except selection targets, once.
  const apply = ({ rooms: targetRooms = new Set(), except } = {}, callback) => {
    const excluded = exceptIds(except);
    if (targetRooms.size) {
      const seen = new Set();
      for (const room of targetRooms) {
        for (const id of rooms.get(room) ?? []) {
          if (seen.has(id) || excluded.has(id)) continue;
          const socket = nsp.sockets.get(id);
          if (socket) {
            seen.add(id);
            callback(socket);
          }
        }
      }
      return;
    }
    for (const id of sids.keys()) {
      if (excluded.has(id)) continue;
      const socket = nsp.sockets.get(id);
      if (socket) callback(socket);
    }
  };

  const broadcastPacket = (packet, opts, perSocket) => {
    const flags = opts.flags || {};
    const packetOpts = { volatile: flags.volatile, compress: flags.compress, event: packet.data?.[0] };
    packet.nsp = nsp.name;
    const encoded = encodeSocketPacket(packet);
    apply(opts, (socket) => {
      perSocket?.(socket);
      socket.client.writeToEngine(encoded, packetOpts);
    });
  };

  Object.assign(adapter, {
    nsp,
    rooms,
    sids,
    addAll(id, roomSet) {
      if (!sids.has(id)) sids.set(id, new Set());
      for (const room of roomSet) {
        sids.get(id).add(room);
        if (!rooms.has(room)) {
          rooms.set(room, new Set());
          adapter.emit('create-room', room);
        }
        if (!rooms.get(room).has(id)) {
          rooms.get(room).add(id);
          adapter.emit('join-room', room, id);
        }
      }
    },
    del(id, room) {
      sids.get(id)?.delete(room);
      removeFromRoom(room, id);
    },
    delAll(id) {
      if (!sids.has(id)) return;
      for (const room of sids.get(id)) removeFromRoom(room, id);
      sids.delete(id);
    },
    socketRooms: (id) => sids.get(id),
    apply,
    broadcast: (packet, opts) => broadcastPacket(packet, opts),
    broadcastWithAck(packet, opts, clientCountCallback, ack) {
      packet.id = nsp._ids++;
      let clientCount = 0;
      broadcastPacket(packet, opts, (socket) => {
        clientCount++;
        socket.acks.set(packet.id, ack);
      });
      clientCountCallback(clientCount);
    },
    sockets(targetRooms) {
      const ids = new Set();
      apply({ rooms: targetRooms }, (socket) => ids.add(socket.id));
      return Promise.resolve(ids);
    },
    fetchSockets(opts) {
      const found = [];
      apply(opts, (socket) => found.push(socket));
      return Promise.resolve(found);
    },
    addSockets: (opts, roomList) => apply(opts, (socket) => socket.join(roomList)),
    delSockets: (opts, roomList) => apply(opts, (socket) => roomList.forEach((room) => socket.leave(room))),
    disconnectSockets: (opts, close) => apply(opts, (socket) => socket.disconnect(close)),
  });
  return adapter;
};

// --- broadcast operator (immutable rooms/except/flags selection) ---

const createBroadcastOperator = (adapter, rooms = new Set(), exceptRooms = new Set(), flags = {}) => {
  const selection = () => ({ rooms, except: exceptRooms, flags });
  const operator = {
    adapter,
    rooms,
    exceptRooms,
    flags,
    to(room) {
      const next = new Set(rooms);
      toSet(room).forEach((r) => next.add(r));
      return createBroadcastOperator(adapter, next, exceptRooms, flags);
    },
    in: (room) => operator.to(room),
    except(room) {
      const next = new Set(exceptRooms);
      toSet(room).forEach((r) => next.add(r));
      return createBroadcastOperator(adapter, rooms, next, flags);
    },
    compress: (compress) => createBroadcastOperator(adapter, rooms, exceptRooms, { ...flags, compress }),
    timeout: (timeout) => createBroadcastOperator(adapter, rooms, exceptRooms, { ...flags, timeout }),
    emit(event, ...args) {
      assertSendable(event);
      const data = [event, ...args];
      const packet = { type: PacketType.EVENT, data };
      if (typeof data[data.length - 1] !== 'function') {
        adapter.broadcast(packet, selection());
        return true;
      }
      const ack = data.pop();
      let timedOut = false;
      const responses = [];
      let expectedClients = -1;
      const timer = setTimeout(() => {
        timedOut = true;
        if (packet.id !== undefined) adapter.nsp.sockets.forEach((socket) => socket.acks.delete(packet.id));
        callSafely('broadcast ack', ack, operator, [new Error('operation has timed out'), responses]);
      }, flags.timeout);
      const complete = () => {
        if (!timedOut && expectedClients === responses.length) {
          clearTimeout(timer);
          callSafely('broadcast ack', ack, operator, [null, responses]);
        }
      };
      adapter.broadcastWithAck(packet, selection(), (count) => {
        expectedClients = count;
        complete();
      }, (response) => {
        responses.push(response);
        complete();
      });
      return true;
    },
    emitWithAck: (event, ...args) => new Promise((resolve, reject) => {
      operator.emit(event, ...args, (err, responses) => {
        if (err) {
          err.responses = responses;
          reject(err);
        } else {
          resolve(responses);
        }
      });
    }),
    allSockets: () => adapter.sockets(rooms),
    fetchSockets: () => adapter.fetchSockets(selection()),
    socketsJoin: (room) => adapter.addSockets(selection(), Array.isArray(room) ? room : [room]),
    socketsLeave: (room) => adapter.delSockets(selection(), Array.isArray(room) ? room : [room]),
    disconnectSockets: (close = false) => adapter.disconnectSockets(selection(), close),
  };
  Object.defineProperties(operator, {
    volatile: { get: () => createBroadcastOperator(adapter, rooms, exceptRooms, { ...flags, volatile: true }) },
    local: { get: () => createBroadcastOperator(adapter, rooms, exceptRooms, { ...flags, local: true }) },
  });
  return operator;
};

// --- server-side socket (one client in one namespace) ---

const createSocket = (nsp, client, auth) => {
  const socket = new EventEmitter();
  let fns = [];
  let anyListeners = [];
  let join = (rooms) => nsp.adapter.addAll(socket.id, toSet(rooms));

  Object.assign(socket, {
    id: generateSessionId(),
    nsp,
    client,
    server: nsp.server,
    adapter: nsp.adapter,
    data: {},
    connected: false,
    recovered: false,
    acks: new Map(),
    flags: {},
  });
  const request = client.conn.request;
  socket.handshake = {
    headers: request?.headers || {},
    time: `${new Date()}`,
    address: client.conn.remoteAddress,
    xdomain: !!request?.headers.origin,
    secure: !request || !!request.socket?.encrypted,
    issued: Date.now(),
    url: request?.url,
    query: request?._query || {},
    auth,
  };

  const takeFlags = () => {
    const flags = socket.flags;
    socket.flags = {};
    return flags;
  };

  const packet = (pkt, opts = {}) => {
    pkt.nsp = nsp.name;
    client.packet(pkt, { ...opts, compress: opts.compress !== false });
  };

  const registerAck = (id, ack, timeout) => {
    if (timeout === undefined) {
      socket.acks.set(id, ack);
      return;
    }
    const timer = setTimeout(() => {
      socket.acks.delete(id);
      callSafely('ack timeout', ack, socket, [new Error('operation has timed out')]);
    }, timeout);
    socket.acks.set(id, (...args) => {
      clearTimeout(timer);
      ack.apply(socket, [null, ...args]);
    });
  };

  socket.emit = (event, ...args) => {
    assertSendable(event);
    const data = [event, ...args];
    const pkt = { type: PacketType.EVENT, data };
    const flags = takeFlags();
    if (typeof data[data.length - 1] === 'function') {
      const id = nsp._ids++;
      registerAck(id, data.pop(), flags.timeout);
      pkt.id = id;
    }
    packet(pkt, flags);
    return true;
  };
  socket.emitWithAck = (event, ...args) => {
    const withErr = socket.flags.timeout !== undefined;
    return new Promise((resolve, reject) => {
      socket.emit(event, ...args, (arg1, arg2) => {
        if (!withErr) return resolve(arg1);
        return arg1 ? reject(arg1) : resolve(arg2);
      });
    });
  };

  const newBroadcastOperator = () => createBroadcastOperator(nsp.adapter, new Set(), new Set([socket.id]), takeFlags());
  socket.to = (room) => newBroadcastOperator().to(room);
  socket.in = (room) => newBroadcastOperator().in(room);
  socket.except = (room) => newBroadcastOperator().except(room);

  socket.join = (rooms) => join(rooms);
  socket.leave = (room) => nsp.adapter.del(socket.id, room);
  socket.leaveAll = () => nsp.adapter.delAll(socket.id);

  socket.compress = (compress) => {
    socket.flags.compress = compress;
    return socket;
  };
  socket.timeout = (timeout) => {
    socket.flags.timeout = timeout;
    return socket;
  };
  socket.use = (fn) => {
    fns.push(fn);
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

  const ackFor = (id) => {
    let sent = false;
    return (...args) => {
      if (sent) return;
      sent = true;
      packet({ id, type: PacketType.ACK, data: args });
    };
  };

  const dispatch = (event) => {
    runChain(fns.slice(), event, (err) => {
      defer('packet dispatch', () => {
        if (err) {
          emitLocally(socket, 'socket', 'error', [err]);
          return;
        }
        if (socket.connected) emitLocally(socket, 'socket', event[0], event.slice(1));
      });
    });
  };

  const onEvent = (pkt) => {
    const args = pkt.data || [];
    if (pkt.id != null) args.push(ackFor(pkt.id));
    for (const listener of anyListeners.slice()) callSafely('socket onAny listener', listener, socket, args);
    dispatch(args);
  };

  const onAck = (pkt) => {
    const ack = socket.acks.get(pkt.id);
    if (typeof ack !== 'function') return;
    socket.acks.delete(pkt.id);
    callSafely('ack', ack, socket, pkt.data);
  };

  socket._onpacket = (pkt) => {
    switch (pkt.type) {
      case PacketType.EVENT:
        onEvent(pkt);
        break;
      case PacketType.ACK:
        onAck(pkt);
        break;
      case PacketType.DISCONNECT:
        socket._onclose('client namespace disconnect');
        break;
      default:
        break;
    }
  };

  socket._onconnect = () => {
    socket.connected = true;
    socket.join(socket.id);
    packet({ type: PacketType.CONNECT, data: { sid: socket.id } });
  };

  socket._onerror = (err) => emitLocally(socket, 'socket', 'error', [err]);

  socket._cleanup = () => {
    socket.leaveAll();
    nsp._remove(socket);
    join = noop;
  };

  socket._error = (err) => packet({ type: PacketType.CONNECT_ERROR, data: err });

  socket._onclose = (reason, description) => {
    if (!socket.connected) return socket;
    emitLocally(socket, 'socket', 'disconnecting', [reason, description]);
    socket._cleanup();
    client.remove(socket);
    socket.connected = false;
    emitLocally(socket, 'socket', 'disconnect', [reason, description]);
    return undefined;
  };

  socket.disconnect = (close = false) => {
    if (!socket.connected) return socket;
    if (close) {
      client.disconnectAll();
    } else {
      packet({ type: PacketType.DISCONNECT });
      socket._onclose('server namespace disconnect');
    }
    return socket;
  };

  Object.defineProperties(socket, {
    request: { get: () => client.conn.request },
    conn: { get: () => client.conn },
    rooms: { get: () => nsp.adapter.socketRooms(socket.id) || new Set() },
    disconnected: { get: () => !socket.connected },
    volatile: {
      get: () => {
        socket.flags.volatile = true;
        return socket;
      },
    },
    broadcast: { get: () => newBroadcastOperator() },
    local: { get: () => newBroadcastOperator().local },
  });

  // Matches socket.io: an unhandled 'error' on a socket is not fatal.
  socket.on('error', noop);
  return socket;
};

// --- namespace ---

const createNamespace = (server, name) => {
  const nsp = new EventEmitter();
  const fns = [];
  Object.assign(nsp, {
    name,
    server,
    sockets: new Map(),
    _preConnectSockets: new Map(),
    _fns: fns,
    _ids: 0,
  });
  nsp.adapter = createAdapter(nsp);

  const operator = () => createBroadcastOperator(nsp.adapter);
  nsp.use = (fn) => {
    fns.push(fn);
    return nsp;
  };
  nsp.to = (room) => operator().to(room);
  nsp.in = (room) => operator().in(room);
  nsp.except = (room) => operator().except(room);
  nsp.emit = (event, ...args) => operator().emit(event, ...args);
  nsp.compress = (compress) => operator().compress(compress);
  nsp.timeout = (timeout) => operator().timeout(timeout);
  nsp.allSockets = () => operator().allSockets();
  nsp.fetchSockets = () => operator().fetchSockets();
  nsp.socketsJoin = (room) => operator().socketsJoin(room);
  nsp.socketsLeave = (room) => operator().socketsLeave(room);
  nsp.disconnectSockets = (close = false) => operator().disconnectSockets(close);
  nsp.serverSideEmit = () => {
    throw new Error('serverSideEmit is not supported by the in-memory realtime adapter');
  };
  Object.defineProperties(nsp, {
    volatile: { get: () => operator().volatile },
    local: { get: () => operator().local },
  });

  const doConnect = (socket, fn) => {
    nsp._preConnectSockets.delete(socket.id);
    nsp.sockets.set(socket.id, socket);
    socket._onconnect();
    fn(socket);
    emitLocally(nsp, 'namespace', 'connect', [socket]);
    emitLocally(nsp, 'namespace', 'connection', [socket]);
  };

  nsp._add = (client, auth, fn) => {
    const socket = createSocket(nsp, client, auth);
    nsp._preConnectSockets.set(socket.id, socket);
    runChain(fns.slice(), socket, (err) => {
      defer('namespace connect', () => {
        if (client.conn.readyState !== 'open') {
          socket._cleanup();
          fn();
          return;
        }
        if (err) {
          socket._cleanup();
          fn();
          socket._error({ message: err.message, data: err.data });
          return;
        }
        doConnect(socket, fn);
      });
    });
  };

  nsp._remove = (socket) => {
    if (!nsp.sockets.delete(socket.id)) nsp._preConnectSockets.delete(socket.id);
  };
  return nsp;
};

// --- per-connection client (one Engine.IO session, many namespaces) ---

const createClient = (server, conn, maxAttachmentBytes) => {
  const sockets = new Map();
  const nsps = new Map();
  const pendingNsps = new Set();
  const deferredPackets = new Map();
  const decoder = createSocketDecoder({
    maxAttachments: server.opts.maxAttachments ?? DEFAULT_MAX_ATTACHMENTS,
    maxAttachmentBytes,
  });
  let connectTimer = null;
  const client = { server, conn, id: conn.id, sockets, nsps };
  Object.defineProperty(client, 'request', { get: () => conn.request });

  client.writeToEngine = (encoded, opts = {}) => {
    if (opts.volatile && !conn.transport.writable) return;
    conn.writeMessages(encoded, opts);
  };

  client.packet = (pkt, opts = {}) => {
    if (conn.readyState !== 'open') return;
    client.writeToEngine(encodeSocketPacket(pkt), {
      ...opts,
      event: pkt.type === PacketType.EVENT ? pkt.data[0] : undefined,
    });
  };

  const destroy = () => {
    conn.removeListener('data', onData);
    conn.removeListener('error', onError);
    conn.removeListener('close', onClose);
    clearTimeout(connectTimer);
    connectTimer = null;
  };

  function onClose(reason, description) {
    destroy();
    for (const socket of sockets.values()) socket._onclose(reason, description);
    sockets.clear();
    pendingNsps.clear();
    decoder.destroy();
  }

  client.close = () => {
    if (conn.readyState === 'open') {
      conn.close();
      onClose('forced server close');
    }
  };

  function onError(err) {
    for (const socket of sockets.values()) socket._onerror(err);
    conn.close();
  }

  const connect = (name, auth = {}) => {
    const nsp = server._nsps.get(name);
    if (!nsp) {
      client.packet({ type: PacketType.CONNECT_ERROR, nsp: name, data: { message: 'Invalid namespace' } });
      return;
    }
    pendingNsps.add(name);
    nsp._add(client, auth, (socket) => {
      pendingNsps.delete(name);
      if (!socket) return;
      sockets.set(socket.id, socket);
      nsps.set(nsp.name, socket);
      clearTimeout(connectTimer);
      connectTimer = null;
    });
  };

  const onDecoded = (pkt) => {
    const name = pkt.nsp;
    const socket = nsps.get(name);
    const connectPacket = pkt.type === PacketType.CONNECT;
    const processConnect = () => {
      if (!nsps.has(name) && !pendingNsps.has(name)) connect(name, pkt.data);
    };
    const queued = deferredPackets.get(name) ?? 0;
    if (connectPacket && !queued) {
      processConnect();
    } else if (connectPacket || (socket && pkt.type !== PacketType.CONNECT_ERROR)) {
      // CONNECT must see the state left by earlier packets, especially DISCONNECT.
      deferredPackets.set(name, queued + 1);
      defer('packet', () => {
        const remaining = deferredPackets.get(name) - 1;
        if (remaining) deferredPackets.set(name, remaining);
        else deferredPackets.delete(name);
        if (conn.readyState !== 'open') return;
        if (connectPacket) processConnect();
        else if (socket.connected) socket._onpacket(pkt);
      });
    } else {
      client.close();
    }
  };

  function onData(data) {
    // Until admission completes, only CONNECT is valid. Events are never queued.
    if (nsps.size === 0 && (typeof data !== 'string' || data[0] !== String(PacketType.CONNECT))) {
      client.close();
      return;
    }
    let pkt;
    try {
      pkt = decoder.add(data);
    } catch (err) {
      onError(err);
      return;
    }
    if (pkt) onDecoded(pkt);
  }

  client.disconnectAll = () => {
    for (const socket of sockets.values()) socket.disconnect();
    sockets.clear();
    client.close();
  };

  client.remove = (socket) => {
    if (!sockets.has(socket.id)) return;
    sockets.delete(socket.id);
    nsps.delete(socket.nsp.name);
  };

  conn.on('data', onData);
  conn.on('error', onError);
  conn.on('close', onClose);
  connectTimer = setTimeout(() => callSafely('connect timeout', () => {
    if (nsps.size === 0) client.close();
  }, undefined, []), server._connectTimeout);
  return client;
};

// --- server ---

const UNSUPPORTED_OPTIONS = ['connectionStateRecovery', 'adapter', 'parser'];

export function Server(srv, options = {}) {
  let httpServer = srv;
  let opts = options;
  if (httpServer && typeof httpServer === 'object' && typeof httpServer.listen !== 'function') {
    opts = httpServer;
    httpServer = undefined;
  }
  for (const key of UNSUPPORTED_OPTIONS) {
    if (opts[key]) throw new Error(`realtime Server does not support the '${key}' option`);
  }
  const io = {
    opts,
    _nsps: new Map(),
    _path: (opts.path || '/socket.io').replace(/\/$/, ''),
    _connectTimeout: opts.connectTimeout || 45000,
    engine: null,
    httpServer: null,
  };

  io.path = (value) => {
    if (value === undefined) return io._path;
    io._path = value.replace(/\/$/, '');
    return io;
  };
  io.connectTimeout = (value) => {
    if (value === undefined) return io._connectTimeout;
    io._connectTimeout = value;
    return io;
  };
  io._serveClient = opts.serveClient !== false;
  io.serveClient = (value) => {
    if (value === undefined) return io._serveClient;
    io._serveClient = value;
    return io;
  };

  const CLIENT_FILES = new Set(['socket.io.js', 'socket.io.min.js']);
  const serveClientFile = (req, res) => {
    const { source, etag } = getClientBundle();
    const match = req.headers['if-none-match'];
    if (match === etag || match === `W/${etag}`) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Cache-Control': 'public, max-age=0',
      'Content-Type': 'application/javascript; charset=utf-8',
      ETag: etag,
    });
    res.end(source);
  };
  // Like socket.io's attachServe: client-file paths are answered before the
  // engine sees them; everything else goes to the existing request listeners.
  const attachServe = (server) => {
    const listeners = server.listeners('request').slice(0);
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      if (typeof req.url === 'string' && req.url.startsWith(io._path)) {
        const filename = req.url.substring(io._path.length + 1).split('?')[0];
        if (CLIENT_FILES.has(filename)) {
          serveClientFile(req, res);
          return;
        }
      }
      for (const listener of listeners) listener.call(server, req, res);
    });
  };

  io.of = (name, fn) => {
    if (typeof name === 'function' || name instanceof RegExp) {
      throw new Error('realtime Server does not support dynamic namespaces');
    }
    const nspName = String(name)[0] === '/' ? String(name) : `/${name}`;
    let nsp = io._nsps.get(nspName);
    if (!nsp) {
      nsp = createNamespace(io, nspName);
      io._nsps.set(nspName, nsp);
      if (nspName !== '/') emitLocally(io.sockets, 'namespace', 'new_namespace', [nsp]);
    }
    if (fn) nsp.on('connect', fn);
    return nsp;
  };

  io.sockets = io.of('/');

  const onConnection = (conn, maxAttachmentBytes) => {
    try {
      createClient(io, conn, maxAttachmentBytes);
    } catch (err) {
      console.error(`❌ realtime client setup failed: ${describe(err)}`);
      conn.close();
    }
  };

  io.attach = (server, attachOptions = {}) => {
    if (typeof server === 'function') {
      throw new Error('You are trying to attach socket.io to an express request handler function. Please pass a http.Server instance.');
    }
    const engineOptions = { ...attachOptions, ...opts };
    engineOptions.path = engineOptions.path || io._path;
    const engine = createEngine(engineOptions);
    engine.attach(server, engineOptions);
    if (io._serveClient) attachServe(server);
    engine.on('connection', (conn) => onConnection(conn, engine.opts.maxHttpBufferSize));
    io.engine = engine;
    io.httpServer = server;
    return io;
  };
  io.listen = io.attach;

  io.use = (fn) => {
    io.sockets.use(fn);
    return io;
  };
  io.to = (room) => io.sockets.to(room);
  io.in = (room) => io.sockets.in(room);
  io.except = (room) => io.sockets.except(room);
  io.compress = (compress) => io.sockets.compress(compress);
  io.timeout = (timeout) => io.sockets.timeout(timeout);
  io.allSockets = () => io.sockets.allSockets();
  io.fetchSockets = () => io.sockets.fetchSockets();
  io.socketsJoin = (room) => io.sockets.socketsJoin(room);
  io.socketsLeave = (room) => io.sockets.socketsLeave(room);
  io.disconnectSockets = (close = false) => io.sockets.disconnectSockets(close);
  io.serverSideEmit = (...args) => io.sockets.serverSideEmit(...args);
  Object.defineProperties(io, {
    volatile: { get: () => io.sockets.volatile },
    local: { get: () => io.sockets.local },
  });

  // socket.io proxies the EventEmitter API (on/once/off/emit/...) to the
  // default namespace; `io.emit` therefore broadcasts to '/'.
  for (const key of Object.getOwnPropertyNames(EventEmitter.prototype)) {
    if (key === 'constructor' || typeof EventEmitter.prototype[key] !== 'function') continue;
    io[key] = (...args) => io.sockets[key](...args);
  }

  io.close = async (fn) => {
    for (const nsp of io._nsps.values()) {
      for (const socket of [...nsp.sockets.values()]) socket._onclose('server shutting down');
    }
    io.engine?.close();
    if (!io.httpServer) {
      fn?.();
      return;
    }
    await new Promise((resolve) => {
      io.httpServer.close((err) => {
        fn?.(err);
        resolve();
      });
    });
  };

  if (httpServer || typeof httpServer === 'number') io.attach(httpServer);
  return io;
}
