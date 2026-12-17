/**
 * Defer a heavy per-connection socket registrar until its first event.
 *
 * Boot imported every domain registrar for the sake of events most sockets never send. The wrapper
 * attaches a stub for each manifest event, loads the module once per process on the first one, and
 * then registers the real handlers and replays every event that arrived while the import ran, in
 * arrival order and with its ack callback. Once the module is loaded, new connections register
 * eagerly. A socket that disconnects before loading never imports the module.
 *
 * The manifest must list every event the registrar's `register` function binds (except
 * `disconnect`, which the real registrar attaches after loading); the parity test in
 * `lazySocketRegistrars.test.js` runs each real registrar against a recording socket.
 */

const isSocketClosed = (socket) => Boolean(socket.disconnected || socket.connected === false);

const describeError = (error) => error?.message ?? String(error);

// Mirrors the realtime server's listener isolation: one bad handler must not stop the replay.
const invokeSafely = (name, event, listener, socket, args) => {
  try {
    const result = listener.apply(socket, args);
    if (typeof result?.then === 'function') {
      result.then(undefined, (error) => console.error(`❌ Socket handler error [${event}] (${name}): ${describeError(error)}`));
    }
  } catch (error) {
    console.error(`❌ Socket handler error [${event}] (${name}): ${describeError(error)}`);
  }
};

export function createLazySocketRegistrar({ name, load, register, events }) {
  let loaded = null;
  let loading = null;

  const loadOnce = () => {
    loading ??= load().then((module) => (loaded = module), (error) => {
      loading = null;
      throw error;
    });
    return loading;
  };

  const registerSocket = (socket, io) => {
    if (loaded) {
      loaded[register](socket, io);
      return;
    }
    const queue = [];
    let started = false;
    const stubs = events.map((event) => {
      const stub = (...args) => {
        queue.push({ event, args });
        if (started) return;
        started = true;
        loadOnce().then((module) => {
          for (const [stubEvent, stubListener] of stubs) socket.off(stubEvent, stubListener);
          if (isSocketClosed(socket)) return;
          module[register](socket, io);
          for (const { event: queued, args: queuedArgs } of queue.splice(0)) {
            for (const listener of socket.listeners(queued)) invokeSafely(name, queued, listener, socket, queuedArgs);
          }
        }).catch((error) => {
          queue.length = 0;
          started = false;
          console.error(`❌ Socket handlers could not load [${name}]: ${describeError(error)}`);
        });
      };
      socket.on(event, stub);
      return [event, stub];
    });
  };

  return {
    name,
    events,
    register: registerSocket,
    /** Load the module now (shared with first-event loads); resolves once registrations can be eager. */
    preload: loadOnce,
    /** The loaded module, or null while no socket has used it (teardown must not import just to clean up). */
    loadedModule: () => loaded,
    /** Test-only: forget the loaded module so a suite can start from a cold process. */
    __reset: () => {
      loaded = null;
      loading = null;
    },
  };
}
