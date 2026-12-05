# Shared infrastructure

Root `lib/` holds infrastructure used across workspaces, including authentication, sidecar TLS, port constants, path containment, keyed queues and source-scanning utilities. Production modules in this directory may import each other and Node built-ins. Workspaces depend on this layer, so its modules cannot import from `server/`, `client/`, `scripts/`, `autofixer/` or `browser/`.

Keep product logic shared by the browser and server in browser-safe `server/lib/` leaves. Keep script-only helpers in `scripts/lib/`. If browser code imports a root `lib/` module, every module it reaches must also be browser-safe.

The [layering guard](../server/test/guards/modules/libLayering.test.js) checks dependency direction. The [browser purity guard](../server/test/guards/modules/client-server-import-purity.test.js) walks shared imports from the client. The `slashdo/` git submodule has its own repository and conventions.
