# Server routes

Find a mounted HTTP method, path, and source from the repository root with
`node scripts/lib-catalog.js --routes <term>`. The catalog follows the mounts
in [server/index.js](../index.js) and nested router registrations.

- Create routers with `Router()` from [the HTTP module](../lib/http/index.js).
  Use literal paths for route declarations and mounts so the route graph can
  follow them. A nested router declares paths relative to its parent mount.
- Export a router as the default for
  [`createLazyRouter`](../lib/lazyRouter.js). In `server/index.js`, pass an
  import callback for the route module, then mount the wrapper with `app.use`.
- When a router needs injected dependencies, export a named route factory
  that accepts them and returns the router. Call it at the mount site, as
  `createPortOSProviderRoutes` does in `server/index.js`.
- Let handlers throw or reject. The HTTP router forwards errors to the
  central [error middleware](../lib/errorHandler.js) registered after the
  routes. Apply request validation at the route boundary and delegate
  orchestration to the owning service.
