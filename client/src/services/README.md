# client/src/services/ — HTTP and socket clients

Thin wrappers over the server API and the Socket.IO connection. Components and hooks import
from here; they do not call `fetch` or `socket.io-client` directly.

**Before adding a client, search the catalog first.** A domain usually already has an `api<Domain>.js`
facade to extend.

```
node scripts/lib-catalog.js <term> --dir client/src/services
```

## Naming

| Pattern | Holds |
| --- | --- |
| `api<Domain>.js` | One server domain's endpoints (`apiAlbums.js` wraps `/albums`). Exports call `request()` from `apiCore.js` or re-export it. |
| `voice*.js` | Voice client, turn-taking, playback and realtime helpers. |
| `socket*.js` | The Socket.IO connection and its write-origin helper. |
| `*.test.js` | Colocated Vitest specs for the module beside them. |

## Core primitives

| Module | Role |
| --- | --- |
| `apiCore.js` | `request()` and `uploadBody()`: JSON and multipart calls, auto-toast, and the stable PortOS-app id. |
| `socket.js` | Singleton Socket.IO client over a relative path. Hooks subscribe through `useSocketEvent` rather than importing it. |
| `actionFeedback.js` | Marks the control whose click started a `request()` as `data-pending` until it settles. |

Realtime rules live in `client/src/AGENTS.md` and the [realtime contract](../../../docs/UX_DESIGN_GUIDE.md#realtime-updates-not-polling).
Shared logic that is not a client call belongs in `client/src/lib/`.
