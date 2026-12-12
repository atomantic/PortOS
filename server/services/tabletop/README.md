# Tabletop

The Tabletop studio (Create → Board Game, `/tabletop`) designs physical board games: the pitch and table facts, every component (board, cards, pieces, tokens, dice, box faces, other bits) with its printed text and artwork, and the rulebook. Each component and rulebook section is curated from draft to approved, and the print view lays everything out at physical size for print-to-PDF. A structured rules spec makes the game playable on the computer: the Play tab runs hot-seat and bot matches, and the Simulate tab runs seeded bot-vs-bot matches for balance stats.

| File | Purpose |
|---|---|
| `store.js` | PostgreSQL/collectionStore dispatcher plus per-game write serialization. |
| `db.js` | PostgreSQL leaf I/O for `tabletop_games` JSONB records. |
| `records.js` | Sanitizer, game CRUD, component and rulebook-section curation, the rules spec, render bookkeeping. |
| `render.js` | Queues one `tabletopComponent`-tagged image job per component through the shared media queue (`RENDER_TARGET.TABLETOP`). |
| `renderHook.js` | Files finished renders back onto their components; records failed/canceled jobs. |
| `writer.js` | User-triggered AI drafts of components, rulebook sections or a rules spec (translated from the rulebook), returned as proposals with the exact sent prompt. |

Pure helpers (kinds, physical trims, render canvas, prompt composition, completion) live in `server/lib/tabletop/tabletopTemplates.js`, re-exported to the client by `client/src/lib/tabletop.js`. Route schemas, including the rules spec's shape, live in `server/lib/tabletop/tabletopValidation.js`.

The engine is pure and runs in the browser: `tabletopRules.js` (grammar, reference checker, starter spec), `tabletopEngine.js` (seeded deterministic matches), `tabletopBots.js` (random and one-move greedy bots) and `tabletopSimulate.js` (sliced batch runs and balance flags), all in `server/lib/tabletop/`. The server only stores the spec; matches and simulations are not persisted.
