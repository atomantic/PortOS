/**
 * Validate the host-injected `Router` a toolkit route factory builds on, so the toolkit imports no HTTP framework itself.
 *
 * The toolkit stays self-contained (`AGENTS.md`): like `asyncHandler` and
 * `ServerError`, the router constructor is the host's. PortOS passes its HTTP
 * framework's `Router`; a standalone embedder passes any Express-compatible one.
 * Factories keep the literal `const router = Router();` declaration, which
 * `server/lib/apiRouteGraph.js` reads to find the toolkit's routes.
 */

/** `options.Router`, or a TypeError naming the factory when the host passed none. */
export function hostRouterFactory(options, factoryName) {
  const Router = options?.Router;
  if (typeof Router !== 'function') {
    throw new TypeError(`${factoryName} needs the host's Router: pass { Router } (an Express-compatible router factory)`);
  }
  return Router;
}
