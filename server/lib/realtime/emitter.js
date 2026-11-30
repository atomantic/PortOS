// Browser-safe event emitter with @socket.io/component-emitter's API (on/once/off/emit/listeners/hasListeners).
//
// The owned realtime client exposes these exact semantics because PortOS
// client code calls them on sockets: `off(event, fn)` also removes a `once`
// wrapper, `off(event)` drops every listener of one event and `off()` all of
// them, and `emit` iterates a snapshot so a listener can unsubscribe itself.
// `emitReserved` is the internal alias for events the peer may not send.

export const mixinEmitter = (target) => {
  let callbacks = Object.create(null);

  const on = (event, fn) => {
    (callbacks[event] ??= []).push(fn);
    return target;
  };
  const off = (...args) => {
    if (args.length === 0) {
      callbacks = Object.create(null);
      return target;
    }
    const [event, fn] = args;
    const list = callbacks[event];
    if (!list) return target;
    if (args.length === 1) {
      delete callbacks[event];
      return target;
    }
    const index = list.findIndex((cb) => cb === fn || cb.fn === fn);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) delete callbacks[event];
    return target;
  };
  const once = (event, fn) => {
    function wrapper(...args) {
      off(event, wrapper);
      fn.apply(target, args);
    }
    wrapper.fn = fn;
    return on(event, wrapper);
  };
  const emit = (event, ...args) => {
    const list = callbacks[event];
    if (list) {
      for (const cb of list.slice()) cb.apply(target, args);
    }
    return target;
  };
  const listeners = (event) => callbacks[event] || [];

  return Object.assign(target, {
    on,
    addEventListener: on,
    once,
    off,
    removeListener: off,
    removeAllListeners: off,
    removeEventListener: off,
    emit,
    emitReserved: emit,
    listeners,
    hasListeners: (event) => listeners(event).length > 0,
  });
};
