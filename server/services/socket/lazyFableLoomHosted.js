/**
 * Mount the `/fableloom-hosted` namespace now and load its handlers on the first guest handshake.
 *
 * The namespace must exist from boot or Socket.IO refuses the connection, but its validation and
 * session service graph is only needed once a guest connects. The handshake gate is attached
 * eagerly and awaits the load before authenticating, so no connection is admitted ungated, and the
 * connection handler only runs after that gate has populated the handlers.
 */

const NAMESPACE = '/fableloom-hosted';

export function registerLazyFableLoomHostedNamespace(io) {
  if (!io || typeof io.of !== 'function') return null;
  const ns = io.of(NAMESPACE);
  let handlers = null;
  let loading = null;

  const loadHandlers = () => {
    loading ??= import('../../sockets/fableLoomHosted.js').then((module) => {
      handlers = module.createFableLoomHostedHandlers(io, ns);
      return handlers;
    }, (error) => {
      loading = null;
      throw error;
    });
    return loading;
  };

  ns.use((socket, next) => {
    loadHandlers().then(
      (loaded) => loaded.authenticate(socket, next),
      (error) => {
        console.error(`❌ FableLoom hosted handlers could not load: ${error?.message ?? error}`);
        next(new Error('HOSTED_SESSION_UNAVAILABLE'));
      },
    );
  });
  ns.on('connection', (socket) => handlers.onConnection(socket));
  return ns;
}
