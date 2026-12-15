# Port allocation implementation

See the [port allocation guide](../PORTS.md) for listeners, managed app ranges and operator instructions.

## Port definitions

Define ports in the top-level `PORTS` object in `ecosystem.config.cjs`.
Keep its ESM mirror in `lib/ports.js` in sync. The
`server/lib/ports.test.js` contract covers both definitions.
The config resolves `POSTGRES` from `PGMODE` at load time. The mirror exports
`resolvePostgresPort(pgMode)` over `POSTGRES_NATIVE` and `POSTGRES_DOCKER`
without reading configuration from disk or the environment at import time.
Client code uses the re-export in `client/src/lib/ports.js`. The server
resolves `PORTOS_UI_URL` and `PORTOS_API_URL` in `server/lib/portosUrls.js`.

The PM2 process label map lives in `server/services/apps.js`.
`scripts/setup-db.js` provisions PostgreSQL, which runs outside that map.
`server/lib/browserUnsafePorts.js` supplies the blocked ports every
managed-app allocator skips.

## Defining Ports in ecosystem.config.cjs

Define all ports in a top-level `PORTS` object as the single source of truth:

```javascript
// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const path = require('path');

const PORTS = {
  API: 5570,        // REST API server
  UI: 5571,         // Web UI
  CDP: 5572         // Chrome DevTools Protocol
};

module.exports = {
  PORTS, // Export for other configs to reference

  apps: [
    {
      name: 'my-api',
      script: 'server.js',
      env: {
        PORT: PORTS.API
      }
    },
    {
      name: 'my-ui',
      script: path.join(__dirname, 'client', 'node_modules', 'vite', 'bin', 'vite.js'),
      cwd: path.join(__dirname, 'client'),
      args: `--port ${PORTS.UI}`,
      env: {
        VITE_PORT: PORTS.UI
      }
    }
  ]
};
```

### Benefits

- **Single Source of Truth**: Each port defined once
- **Importable**: Other configs can `require('./ecosystem.config.cjs').PORTS`
- **Clear Comments**: Document what each port is for
- **DRY**: No duplication between `ports` object and `env` vars

### Port Detection

PortOS automatically detects ports from env vars:
- A process's `ports: { ui: N }` object wins when present. The PM2 Standardizer writes one for every process, labeling HTML-serving processes `ui` so the app gets an Open button
- `PORT` → labeled as `api` (or `ui` for `-ui`/`-client` processes, `health` for `-browser` processes with CDP) when the process has no `ports` object
- `CDP_PORT` → labeled as `cdp`
- `VITE_PORT` → labeled as `ui`
- `--port` in args → labeled as `ui`
