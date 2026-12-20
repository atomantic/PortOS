# client/src/lib/ — shared client helpers

Pure / side-effect-free helpers used by pages, components, and hooks.
**Before adding a new helper here, search the catalog first** — if a similar module exists,
extend it. There is no barrel: import the module directly.

Hooks (state + lifecycle) live in `client/src/hooks/`. HTTP/socket clients live in
`client/src/services/`. Provider helpers live in `client/src/lib/providers/`.

**One pure module, one definition.** Import shared domain logic from its
`server/lib/` leaf and shared infrastructure from its [root `lib/`](../../../lib/README.md)
leaf. Every dependency reached by those imports must be browser-safe. Keep Node
built-ins and package imports out of those shared leaves. If a server module needs
Node APIs, extract the pure part into a leaf. For example, browser code mints IDs
through `client/src/lib/uuid.js`, which uses global WebCrypto.
The server cannot import from `client/` because its dependencies are installed separately.
`server/test/guards/modules/client-server-import-purity.test.js` and `server/test/guards/modules/server-imports-no-client.test.js`
enforce both halves.

## Discovery rule

```
node scripts/lib-catalog.js <term> --dir client/src/lib
```

Each module opens with a one-sentence summary comment (at most 200 characters) that the catalog
prints. The module summary tests in `client/src/lib/` and `client/src/lib/providers/` enforce it.


For Music Video stages, search for `musicVideoStageProgress`, `musicVideoChecklists`,
`musicVideoPreviewSources`, or `musicVideoEstimates`. The `musicVideoStages.js` entry
point preserves the existing imports.
