---
name: portos-add-module
description: Where new PortOS code lives and how to add a public module — the one-sentence summary header and the derived module catalog. Invoke before creating a new file in server/lib, client/src/lib, client/src/hooks or a new client/src/services api module.
---

# Adding PortOS code and public modules

## Where new code lives

- Pure helpers → `server/lib/` or `client/src/lib/`
- React hooks → `client/src/hooks/` (`use…`) only when two or more modules import them. A hook with a single importer lives next to that owner (`components/<feature>/useX.js` beside the component, or the page's component directory, never `pages/`) with its test, so the catalog lists only reusable hooks; move it into `hooks/` when a second importer appears. A hook whose only importer is another co-located hook moves with that hook's owner.
- HTTP / socket / browser clients → `client/src/services/` (API wrappers `api*`)
- HTTP route handlers use `server/lib/http/` and live in `server/routes/`. Validate requests with `validateRequest` and the route family's `server/lib/<domain>Validation.js` schemas.
- Domain orchestration → `server/services/`. When a domain reaches `>= 5` cohesive modules in `server/services/` or `server/lib/` (a shared prefix like `meatspace*`, `cos*`), create a named domain subdirectory (`services/meatspace/`, `services/cos/`) and import its modules directly, with no barrel.
- Persisted data → decide Postgres vs a `data/` file using `## The four storage classes` in `docs/STORAGE.md` *before* adding a `data/*.json`; app-native relational records are `db-primary`, and durable writes must stay atomic with overlapping writers serialized. Record the chosen class, federation stance and reason as a ``Storage: `<class>` …`` paragraph in the store module's header (after the summary sentence), never as a new section in `docs/STORAGE.md`. For file-backed storage, choose the class under `docs/STORAGE.md` first, then use `fileUtils.js` / `collectionStore.js`; a growing collection is not a reason to bypass the database policy.

One concern per file; tests sit next to their source as `<name>.test.js`; names are camelCase with a domain prefix (`brainValidation.js`).

Use the shared boundaries: the clipboard helpers (insecure-origin support), `useSseProgress` for SSE, and the shared formatters for user-facing numbers and amounts (`client/src/AGENTS.md`).

## Adding a public module

Search first with `node scripts/lib-catalog.js <term> [--dir <dir>] [--all]`. Results match every query word (filler words are ignored and a few synonyms also match; when few modules match every word, labelled partial matches follow) and show the module path, summary, and exports. Search covers `lib/`, `server/lib/`, `scripts/lib/`, `client/src/lib/`, `client/src/hooks/`, and `client/src/services/`, followed by `server/services/`. It also searches the immediate files in `client/src/components/` and `client/src/components/ui/`, with their importer counts. Search skips tests, fixtures, and vendored code. Without `--dir`, a `feature files (by name):` group then names up to 8 files in feature component folders, pages, routes and sockets whose file name holds every word (a phrase that no file name holds also tries folder and declared component names), so a screen part such as "take bin" is found without knowing its folder; `--json` returns it as `featureFiles`. `--dir client/src/components/musicVideo` searches one feature folder by header and exports. Use `--all` to show every shared match (25 by default, 5 above a feature group for a phrase).

A new module in a registered summary directory opens with a comment whose first paragraph is a one-sentence summary, followed by any longer rationale in the same comment. The structural guard `server/test/guards/modules/moduleSummaries.test.js` fails on a missing summary in every discovered directory, so a new directory needs no registration. Import modules directly. The same summary rule covers top-level `scripts/` and `scripts/ops/`; search those with `node scripts/lib-catalog.js --scripts <term>`.

## Moving a module

Move or regroup modules with `node scripts/move-module.js <from> <to> [--dry-run]` (or `--map moves.json` for a family). It `git mv`s the file with its colocated tests, snapshots and fixtures, rewrites every import, `import()`, `require()`, `vi.mock`-family and `new URL(…, import.meta.url)` specifier, the repo path in rule tables, docs and skills, and quoted workspace-relative paths (`'lib/a.test.js'`) in CI lists, then fails on any specifier that no longer resolves. Review the leftovers it lists. Never hand-edit a move: a missed `vi.mock` path silently stops applying.
