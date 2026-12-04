/**
 * Subscriber registry for topic-scoped Socket.IO broadcasts.
 *
 * Every named subscriber set is owned by one registry instance, so adding a
 * new namespace never requires maintaining a parallel cleanup list: disconnect
 * removes the socket from every set in the registry automatically.
 */

/**
 * Create a subscriber registry. `initialSets` lets callers register an existing
 * shared `Set` (such as `commandSubscribers` from `socketIo.js`) so its members
 * participate in the same disconnect cleanup and broadcast helpers.
 */
export function createSubscriberRegistry(initialSets = {}) {
  const sets = new Map();
  const trackedSockets = new WeakSet();

  const ensureSet = (name, existing) => {
    if (sets.has(name)) return sets.get(name);
    const set = existing ?? new Set();
    sets.set(name, set);
    return set;
  };

  for (const [name, set] of Object.entries(initialSets)) {
    ensureSet(name, set);
  }

  const remove = (socket) => {
    for (const set of sets.values()) set.delete(socket);
  };

  const trackDisconnect = (socket) => {
    if (!socket || trackedSockets.has(socket)) return;
    trackedSockets.add(socket);
    if (typeof socket.on === 'function') {
      socket.on('disconnect', () => remove(socket));
    }
  };

  const add = (name, socket) => {
    trackDisconnect(socket);
    ensureSet(name).add(socket);
  };

  const deleteFrom = (name, socket) => {
    sets.get(name)?.delete(socket);
  };

  const broadcast = (name, event, data) => {
    const set = sets.get(name);
    if (!set) return;
    const disconnected = [];
    for (const socket of set) {
      if (!socket.connected) {
        disconnected.push(socket);
        continue;
      }
      socket.emit(event, data);
    }
    for (const socket of disconnected) set.delete(socket);
  };

  const broadcastEach = (name, emitFn) => {
    const set = sets.get(name);
    if (!set) return;
    const disconnected = [];
    for (const socket of set) {
      if (!socket.connected) {
        disconnected.push(socket);
        continue;
      }
      emitFn(socket);
    }
    for (const socket of disconnected) set.delete(socket);
  };

  const size = (name) => sets.get(name)?.size ?? 0;

  return {
    get: (name) => ensureSet(name),
    add,
    delete: deleteFrom,
    remove,
    trackDisconnect,
    broadcast,
    broadcastEach,
    size,
  };
}

function bindSubscriber(socket, namespace, registry, targetName, onSubscribe) {
  socket.on(`${namespace}:subscribe`, (options) => {
    onSubscribe?.(socket, options);
    const setName = typeof targetName === 'function' ? targetName(socket) : targetName;
    registry.add(setName, socket);
    socket.emit(`${namespace}:subscribed`);
  });
  socket.on(`${namespace}:unsubscribe`, () => {
    const setName = typeof targetName === 'function' ? targetName(socket) : targetName;
    registry.delete(setName, socket);
    socket.emit(`${namespace}:unsubscribed`);
  });
}

/**
 * Attach all topic subscribe/unsubscribe handlers for a connected socket and
 * wire its automatic disconnect cleanup once before lifecycle handlers run.
 */
export function registerDefaultSubscribers(socket, registry, isPeerSocket) {
  registry.trackDisconnect(socket);
  // Peer sockets that send `cos:subscribe` stay apart from the operator set so
  // a paired peer receives only the agent stream peerSocketRelay consumes.
  bindSubscriber(socket, 'cos', registry, (s) => (isPeerSocket(s) ? 'peerCos' : 'cos'), (s, options) => {
    if (['invalidate', 'full'].includes(options?.taskLists)) s.cosTaskLists = options.taskLists;
  });
  bindSubscriber(socket, 'errors', registry, 'errors');
  bindSubscriber(socket, 'notifications', registry, 'notifications');
  bindSubscriber(socket, 'agents', registry, 'agents');
  bindSubscriber(socket, 'instances', registry, 'instances');
  bindSubscriber(socket, 'loops', registry, 'loops');
  bindSubscriber(socket, 'code-animation', registry, 'code-animation');
  // Beeper realtime subscribers (#33): invalidation frames and transport
  // liveness ONLY — never a global emit.
  bindSubscriber(socket, 'beeper', registry, 'beeper');
  bindSubscriber(socket, 'fableloom', registry, 'fableloom');
  bindSubscriber(socket, 'command', registry, 'command');
  bindSubscriber(socket, 'media-jobs', registry, 'media-jobs');
}
