# Development scripts

Top-level scripts, ML runners, operator tools, and fixtures or experiments need a caller or a live documentation entry. The guard in `server/test/guards/repo/scriptReferences.test.js` checks these references. Vitest collects `*.test.js` files directly.

Python ML runners and probes live under `scripts/ml/`. Their input and lock files live under `scripts/ml/requirements/`. Manual maintenance and demo scripts live under `scripts/ops/`. npm entry points and setup wrappers run from `scripts/`.

## Development commands

| Command | Purpose |
| --- | --- |
| `npm run audit:health` | Read-only local health report for oversized sources, directory sprawl, static server boot, relative import coverage, built client assets, and documentation/catalog drift. |
| `npm run audit:pages` | Read-only walk of every static nav page on the running install (`--width`, `--only <regex>`, `--json`, `--with-endpoints` to also run the endpoint audit from the same walk); prints pages over a threshold and lists skipped host-session pages, blocked writes and never-reached pages. Exits 0 on findings. |
| `npm run audit:endpoints` | Reads the GET endpoints seen by a page walk, or `/api/...` arguments, `--runs` (default four) times each, one URL per route label; reports times, size and the largest field names and sizes, never values. Exits 0 on findings. |
| `npm run quality:complexity` | Reports cyclomatic complexity. Repeat `--dir <prefix>` to scope to repository-relative directories, use `--exclude <glob>` to omit paths, and set `--limit <n>` to cap each shortlist. Use `--json` for structured output. |
| `npm run lint` | Biome over client, server, scripts, lib, autofixer and browser, plus the UI copy check (`scripts/check-ui-copy.js`) against `client/src/**/*.{js,jsx}`, the same command pregate and CI run (`scripts/run-ci-lint.js`). Exits non-zero on any diagnostic. Use it as the local lint step, e.g. `npm run lint && npm test`. |
| `node scripts/move-module.js <from> <to> [--dry-run]` (or `--map moves.json`) | Moves a JavaScript module with its colocated tests, snapshots and fixtures and rewrites every specifier that names it (`import`, `export … from`, `import()`, `require()`, `vi.mock`/`doMock`/`unmock`/`importActual`/`importMock`, `new URL(…, import.meta.url)`) plus its repo path in rule tables, docs, skills and comments, and a quoted string equal to its path relative to `server/`, `client/` or `browser/` (`'lib/a.test.js'` in a CI list) in JS and JSON files, unless that string also names a file in another workspace. It then resolves every relative specifier in every touched file and exits non-zero on a dangling one; surviving mentions of the old repo or workspace-relative path (ambiguous strings and unquoted comments included) and globs the move outgrew are listed for review. It refuses an existing destination or unstaged changes in a file it would rewrite. `--dry-run` prints the summary and a diff stat and writes nothing. `--map` takes `{ "from": "to" }` or an array of `{ from, to }`; a `to` ending in `/` keeps the file name. |
| `npm run ci:why -- <run id \| PR number \| URL>` | Explains a failed CI run in under about 3 KB: each failing test file with its first assertion line and local command, whether other branches or `main` failed it in the last 24 hours, the failed step's last lines for lint, build and other non-test failures, and the open `main is red` issue. Read-only; uses the `gh` login and `origin` remote. Exits non-zero when a GitHub read fails. |
| `npm run eval:agent-context` | Evaluate the agent instruction context (`server/services/agent/agentContextEval.js`). Accepts `--fixture <path>` or `--fixture=<path>` and `--failure-threshold <n>`. Use `--help` for usage. |
| `npm run prompt-surface:render` | Re-render the deterministic model-facing prompt/tool snapshot into `server/test/fixtures/prompt-surface/`; run after an intended prompt or tool-schema change. `node scripts/prompt-surface.js diff <baseDir> <headDir>` prints a Markdown token-delta table. Guarded by `promptSurfaceSnapshot.test.js`. |
| `npm run smoke` | `scripts/smoke-boot.js`. Boots `server/start.js` hermetically (disposable data root, allowlisted environment, no schedulers or agent spawning), waits for readiness, sets a password and checks what callers with and without it may do, requires the server to stay alive for `SMOKE_WINDOW_MS` (default 4000), then a clean shutdown. Run it after changing server startup code; unit tests miss top-level initialization failures. It never touches your real `data/`. |
| `npm run scan:hidden-content` | Fails a diff that hides content from its reviewer; the script header lists the shapes it flags. Use `--base <ref>`, `--worktree`, or `--stdin`. Runs before any model reviews a diff. |

## Setup entry point

The first-run install pipeline, `scripts/setup.js`; `install:all` is an alias and `setup.sh` / `setup.ps1` call the same file, so all three run the same ordered steps: version checks, git submodules, client and server dependency installs (cwd-based `npm install --no-save`, no `--prefix`, via the installer in `scripts/ensure-deps.js`) with the trusted native rebuilds, then data, database, local LLM, managed browser and certificate setup, then ffmpeg, slash-do and the setup walkthrough. It imports only Node builtins so it runs on a fresh clone. ffmpeg and slash-do are fail-soft. `PORTOS_DEFER_SETUP_GUIDE=1` holds the walkthrough back for the caller to print.

## Maintainer checks and fixtures

| Script | When to run it |
| --- | --- |
| `scripts/ops/seed-readme-demo-data.mjs --root <empty-dir>` | Builds a synthetic data root for README screenshots from `data.reference/`. It never reads the install's `data/`. Give it an empty directory. |
| `scripts/ml/ltx25_guard_probe.py` | Opt-in check that runs PortOS's built LTX-2.5 render options through the pinned upstream `ltx-2-mlx` pipeline guards against a placeholder weight pack, stopping at the first weight read. Its test runs only with a clean venv at `LTX25_EXPECTED_REVISION`; CI skips it. |
| `scripts/ml/align_lyrics_ctc_accuracy.py --model-dir <dir>` | Opt-in accuracy check of the lyric aligner against the real MMS_FA checkpoint (about 1.2 GB, downloaded on first use). CI never runs it. Run it with the `lyric-align` venv's interpreter. |
| `node scripts/decision-wording-eval.js --engine jev\|laya-mlx [--json] [--screened]` | Scores the labelled wording fixtures in `server/test/fixtures/decision-wording-eval.json` on an installed decision-classifier engine and prints, per decision, winner accuracy and the decided and abstained counts at the shipped floors. `--screened` first passes the fixtures production screens through the installed abuse guard and counts the blocked ones as screened out. Manual, read-only, runs with the feature off. See [JEV_SETUP.md](../JEV_SETUP.md#wording-evaluation). |
| `scripts/prune-model-comparison-seed.js [--check]` | Prunes `data.reference/model-comparison.json` to models in provider scope and public benchmark observations. Run with `--check` in CI or after modifying `providers.json`. |

## Agent prompt measurement

A scheduled task's prompt is assembled in layers: the shipped default, the pre-step block substitutions, then the operating contract `buildAgentPrompt` adds (worktree, completion workflow, issue-filing labels). Render one end to end and rank its sections by size:

```bash
npm run measure:agent-prompt -- claim-issue tui        # light path: split user/system prompt
npm run measure:agent-prompt -- claim-issue api        # full path: instruction files, memory, tools
npm run measure:agent-prompt -- plan-task cli --out <dir>   # also dump the rendered text
```

It uses placeholder app/reviewer values and no database, so the numbers are the prompt's own cost. Set `REPO=<checkout>` to point the api path's instruction-file walk at a real tree. On a Claude Code host the root `AGENTS.md` is loaded natively on top of this, so its size is part of every run's budget too.

## Repository discovery

Run `node scripts/lib-catalog.js <term>` to search module paths, exports, and
header comments. Use `--dir <directory>` to narrow the module search and
`--all` to show every match. To find the file a screen part lives in, search for
its name (`take bin`, `film shot effects panel`): the `feature files (by name):`
group lists it.

| Command | Output |
| --- | --- |
| `node scripts/lib-catalog.js --routes auth` | Mounted HTTP methods and paths with their owning route files. |
| `node scripts/lib-catalog.js --nav "Review Hub"` | Navigation command IDs, paths, sections, labels, and feature area ids. |
| `node scripts/lib-catalog.js --scripts prompt hashes` | Top-level `scripts/` and `scripts/ops/` files with their header summary and any `npm run` name. |
| `node scripts/lib-catalog.js --area "Usage"` | The feature area of a nav label or path (`/devtools/usage`); several matches are listed. |
| `node scripts/lib-catalog.js --area post` | Feature area ID, label, pages, routes, code ownership globs, used folders and docs. |
| `node scripts/lib-catalog.js --area client/src/pages/Post.jsx` | The same for each area matching a repository-relative file path, then the file's nearest tests. |

A label also matches a page's nav alias. When no area carries it, the `--nav`
rows holding all its words are listed.

Each area prints these headings in this order, with two-space indented entries
and `(none)` for an empty list: `Nav:`, `Routes:`, `Code globs:`, `Also uses:`,
`Docs:`.

- `Also uses:` is `<folder> — <n> modules, <n> importers`: up to 12 folders
  whose files the area's modules import without owning them, most importers
  first. It is not shared ownership. The UI kit, icons, router, HTTP, schema and
  the loose files of the flat `lib`, `hooks`, `services` and `components`
  folders are left out.
- `Docs:` is up to 4 feature docs, internal docs, skills or source READMEs that
  name at least 5 of the area's files.
- A file query ends with `Tests:`, up to 10 of the nearest unit tests, followed
  by one `npm test` command per workspace, to run from the repository root.

Omit terms to list all routes or navigation commands. Multiple terms must all
match the same row, ignoring case. Discovery reads the checked-in registries
and runs without a PortOS server. No matches returns exit status 1.

## Test fixtures

Run `scripts/fixtures/minimax_h3_history.py --runtime-dir <cached-mlx-checkout>`
with the MiniMax H3 MLX environment's Python interpreter. It exercises the
pinned runtime's history packing and scheduler with deterministic test tensors
and small model stubs.

Run `node scripts/eidoverse-frame-acceptance.mjs` with the Worlds and Video
checkouts, Bun, Playwright and Chrome available. It checks the real renderer's
frame handshake, navigation and interaction against a disposable world.

[`scripts/world-builder-room-acceptance.js`](../../scripts/world-builder-room-acceptance.js)
checks the Blender side against a real Blender in Trusted local mode. Pass
`--executable` and `--out` (a new directory). Fixture models stand in for the
agents' work. A reader walks to a bookcase, carries a book to the desk, reads it
and puts it down, and the scene renders as laid out, directed, and outdoors on a
hill. It writes an `evidence.json` verdict that checks the book in the hand
across every cut, in sequence and with the next shot rendered on its own, and
that everyone stands on the ground.

Run `python3 -B -m unittest discover -s scripts/ml/avatarforcing` for the
AvatarForcing motion, audio encoder, checkpoint and audio I/O regressions in
`scripts/ml/avatarforcing/test_motion.py`,
`scripts/ml/avatarforcing/test_wav2vec2.py`,
`scripts/ml/avatarforcing/test_weights.py` and
`scripts/ml/avatarforcing/test_audio_io.py`. The motion and audio encoder tests
use PyTorch. `test_wav2vec2.py` also checks parity with the Transformers
`Wav2Vec2Model` that the owned encoder replaced, but only in an environment where
`transformers` is installed. Set `AVATARFORCING_AUDIO_DIR` to a verified
`weights/audio` directory to run that check on the pinned checkpoint as well.
The audio I/O tests compare the owned WAV reader and resampler with SciPy when
SciPy is installed. The AvatarForcing runtime itself ships neither SciPy nor
Transformers. CI runs the same discovery through
`scripts/ml/avatarforcing/avatarforcing.test.js` with a numpy interpreter, so the
torch-dependent files skip there.

The scheduled-task rename migrations share `scripts/lib/renameScheduledTaskType.js`.
It preserves schedules, managed-app overrides, run history and ordering when
a task type changes names during an upgrade.

## Repository health audit

Run `npm run audit:health` for a Markdown summary. For clean JSON on stdout, use
`npm run --silent audit:health -- --json` or `node scripts/repo-health-audit.js --json`.
Use `--section <name>` to select `oversized`, `sprawl`, `boot`, `hygiene`, `bundle`, or `docs`.
The command reads the current checkout and requires no installed dependencies.

- **Oversized** counts physical source lines, including tests, and shows up to ten files per workspace.
- **Sprawl** counts immediate files and groups source names by their first word, keeping the hook domain in names such as `useVoiceQueue`.
- **Boot** follows static relative imports, including re-exports. Drag counts represent each direct dependency's reachable files, so counts can overlap. A partial result lists the sources with unresolved edges.
- **Hygiene** reports modules with no observed production relative importers in server routes, services and lib, plus client pages, services, hooks, lib and components. The counts are review leads. Unreadable or unparseable modules make the scan partial. Runtime entry points, aliases, filesystem discovery and computed imports can have callers outside this analysis.
- **Bundle** totals on-disk JS and CSS referenced by the built HTML's scripts, stylesheets and preload links. It reports missing or partial builds explicitly.
- **Docs** compares feature links in `docs/README.md`, server README subdirectory references and the module-summary memo exemptions for catalog directories.
