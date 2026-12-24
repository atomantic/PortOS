# Tabletop

The Tabletop studio (Create → Board & Card Games, `/tabletop`) designs physical board and card games: the format, pitch and table facts, every component (board or play mat, cards and card backs, pieces, tokens, dice, box faces, other bits) with its printed text and artwork, and the rulebook. A card game has no board; it can start from a standard 52 + 2 jokers or tarot roster, or from a deck designed in Decks (one style guide, per-card review), art and approvals included. Each component and rulebook section is curated from draft to approved, and the Print tab builds a print-ready PDF: cards N-up with crop marks and their group's back on duplex pages, boards and play mats tiled across sheets or on one oversize page, then the rulebook. The starter game scores after ten complete rounds so every seat gets the same number of turns, without requiring a new rules format. A structured rules spec makes the game playable on the computer: the Play tab runs hot-seat and bot matches, and the Simulate tab runs seeded bot-vs-bot matches for balance stats.

| File | Purpose |
|---|---|
| `store.js` | PostgreSQL/collectionStore dispatcher plus per-game write serialization. |
| `db.js` | PostgreSQL leaf I/O for `tabletop_games` JSONB records. |
| `records.js` | Sanitizer, summary card projection (`GET /api/tabletop`), game CRUD (`GET /api/tabletop/:id` returns the full record including components, rulebook, rules, and writer history), component and rulebook-section curation, the rules spec, render bookkeeping. |
| `render.js` | Queues one `tabletopComponent`-tagged image job per component through the shared media queue (`RENDER_TARGET.TABLETOP`). |
| `renderHook.js` | Files finished renders back onto their components; records failed/canceled jobs. |
| `deckImport.js` | Seeds cards from a Decks record (art, approvals, back) or a standard roster; re-importing refreshes the cards it added. |
| `print.js` | Builds the print-ready PDF from the game's print description through the shared print-sheet builder. |
| `writer.js` | User-triggered AI drafts of components, rulebook sections or a rules spec (translated from the rulebook), returned as proposals with the exact sent prompt. |

Pure helpers (kinds, formats, card backs, physical trims, render canvas, prompt composition, completion) live in `server/lib/tabletop/tabletopTemplates.js`, and the print description (sections by kind and trim, copies, backs, rulebook) in `server/lib/tabletop/tabletopPrint.js`; both are re-exported to the client by `client/src/lib/tabletop.js`, so the print preview and the PDF agree. Paper sizes, imposition, tiling and the PDF builder are shared with Decks in `server/lib/print/`. Route schemas, including the rules spec's shape, live in `server/lib/tabletop/tabletopValidation.js`.

The engine is pure and runs in the browser: `tabletopRules.js` (grammar, reference checker, starter spec), `tabletopEngine.js` (seeded deterministic matches), `tabletopBots.js` (random and one-move greedy bots) and `tabletopSimulate.js` (sliced batch runs and balance flags), all in `server/lib/tabletop/`. The server only stores the spec; matches and simulations are not persisted.
