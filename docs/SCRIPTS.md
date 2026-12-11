# Scripts reference

Top-level scripts, ML runners, operator tools, and fixtures or experiments need a caller or a live documentation entry. The guard in `server/test/guards/repo/scriptReferences.test.js` checks these references. Vitest collects `*.test.js` files directly.

Python ML runners and probes live under `scripts/ml/`. Their input and lock files live under `scripts/ml/requirements/`. Manual maintenance and demo scripts live under `scripts/ops/`. npm entry points and setup wrappers run from `scripts/`.

## npm scripts

| Command | Purpose |
|---------|---------|
| `npm run api -- <cmd> …` | Call this machine's PortOS API from a terminal agent without the instance password. See [AGENT_API_KEY.md](./AGENT_API_KEY.md). |
| `npm run portos-acp -- [--mode ask\|mind\|--check]` | `scripts/portos-acp.js`, the Agent Client Protocol stdio adapter an ACP editor launches to reach Ask Yourself or the Persistent Mind. See [ACP.md](./ACP.md). |
| `npm run audit:health` | Read-only local health report for oversized sources, directory sprawl, static server boot, relative import coverage, built client assets, and documentation/catalog drift. |
| `npm run quality:complexity` | Reports cyclomatic complexity. Repeat `--dir <prefix>` to scope to repository-relative directories, use `--exclude <glob>` to omit paths, and set `--limit <n>` to cap each shortlist. Use `--json` for structured output. |
| `npm run lint` | Biome over client, server, scripts, lib, autofixer and browser, the same command pregate and CI run (`scripts/run-ci-lint.js`). Exits non-zero on any diagnostic. Use it as the local lint step, e.g. `npm run lint && npm test`. |
| `npm run eval:agent-context` | Evaluate the agent instruction context (`server/services/agent/agentContextEval.js`). Accepts `--fixture <path>` or `--fixture=<path>` and `--failure-threshold <n>`. Use `--help` for usage. |
| `npm run prompt-surface:render` | Re-render the deterministic model-facing prompt/tool snapshot into `server/test/fixtures/prompt-surface/`; run after an intended prompt or tool-schema change. `node scripts/prompt-surface.js diff <baseDir> <headDir>` prints a Markdown token-delta table. Guarded by `promptSurfaceSnapshot.test.js`. |
| `npm run setup` | The first-run install pipeline, `scripts/setup.js`; `install:all` is an alias and `setup.sh` / `setup.ps1` call the same file, so all three run the same ordered steps: version checks, git submodules, client and server dependency installs (cwd-based `npm install --no-save`, no `--prefix`, via the installer in `scripts/ensure-deps.js`) with the trusted native rebuilds, then data, database, local LLM, managed browser and certificate setup, then ffmpeg, slash-do and the setup walkthrough. It imports only Node builtins so it runs on a fresh clone. ffmpeg and slash-do are fail-soft. `PORTOS_DEFER_SETUP_GUIDE=1` holds the walkthrough back for the caller to print. |
| `node scripts/ensure-ffmpeg.js [--non-interactive]` | The one ffmpeg installer (Homebrew, apt-get, dnf or pacman; a manual hint on Windows). Called by `scripts/setup.js`, `update.sh` and `update.ps1`; `--non-interactive` limits Linux to passwordless `sudo -n`. Always exits 0. |
| `node scripts/install-slashdo.js` | The one slash-do installer: runs the git-pinned `lib/slashdo/bin/cli.js` submodule CLI with the current Node binary (no registry fetch); skips with a `git submodule update --init --recursive` hint when the submodule is absent. Called by `scripts/setup.js` and `scripts/update.mjs`. Always exits 0. |
| `npm run setup:data` | `scripts/setup-data.js`. Seeds `data/` from `data.reference/` (copies missing files, merges missing keys into structured JSON, expands `__PORTOS_ROOT__` in `apps.json`) and tidies legacy migration-ledger layout. Idempotent; `setup` runs it. Run it by hand after pulling changes that add seed files. |
| `npm run setup:db` | `scripts/setup-db.js`. Ensures PostgreSQL is available in the mode from `.env` (`PGMODE=native` or `docker`) and provisions the role and database. `PGMODE=file` is an unsupported escape hatch and only prints guidance. `setup`, `update`, `start` and `dev` call it; run it by hand to repair a database that will not connect. See [STORAGE.md](./STORAGE.md). |
| `npm run smoke` | `scripts/smoke-boot.js`. Boots `server/start.js` hermetically (disposable data root, allowlisted environment, no schedulers or agent spawning), waits for readiness, requires it to stay alive for `SMOKE_WINDOW_MS` (default 4000), then a clean shutdown. Run it after changing server startup code; unit tests miss top-level initialization failures. It never touches your real `data/`. |
| `npm run update` | `scripts/deferred-update.mjs`, the detached updater entry point shared with `update.sh` / `update.ps1` (all three enter the detached launcher before running `scripts/update.mjs` for dependency, data and database steps). Without a flag it stops when running work needs acknowledgement; `--interrupt` acknowledges interrupting that work and `--automatic` waits for idle. See [SELF_UPDATE.md](./SELF_UPDATE.md). |
| `npm run setup:spotlight` | macOS only. Writes `.metadata_never_index` into churny `data/` subdirectories (worktrees, archives, profiles); user media stays indexed. Current macOS ignores that marker on regular folders, so use System Resources → Storage → Spotlight indexing to see what is indexed (code checkouts and every coding harness's session folders) and which folder to add to System Settings → Spotlight → Search Privacy. Also runs from `setup-data.js`. Set `PORTOS_SKIP_SPOTLIGHT_EXCLUDE=1` to opt out. |
| `npm run setup:ghostty` | Installs the PortOS Ghostty themes and adds a source line to `~/.zshrc`. Run once on a machine that uses Ghostty. |
| `npm run reset:password -- <newPassword>` | Recovery when the instance password is lost. Writes `secrets.auth` directly; `--disable` turns the gate off. Stop PortOS first, since the running server caches `settings.json`. |
| `npm run scan:hidden-content` | Fails a diff that hides content from its reviewer; the script header lists the shapes it flags. Use `--base <ref>`, `--worktree`, or `--stdin`. Runs before any model reviews a diff. |

## Operator and maintenance scripts

| Script | When to run it |
|--------|----------------|
| `scripts/ops/backfill-antigravity-usage.js` | Dry run by default; `--apply` repairs Antigravity usage rows in `data/usage.json`. Stop PortOS first. While it runs, use Reconcile now on the Usage page instead. |
| `scripts/ops/backfill-codex-image-usage.js --data-dir <dir> --report <file>` | Builds a Codex image usage recovery report. A separate run with `--apply <file> --journal <file>` applies a reviewed report. |
| `scripts/ops/backfill-grok-usage.js` | Same contract as the Antigravity backfill, for Grok usage. Accepts `--home` and `--data` overrides. Cache rates are not rewritten. |
| `scripts/ops/repair-orphaned-issues.js --series=<seriesId> [--apply]` | Repairs pipeline issues stranded behind a defunct `seasonId` after an arc regeneration. Dry run by default. |
| `scripts/ops/show-deletions.mjs [--table= --action= --since= --id= --limit=]` | Reads the `record_audit` deletion log to answer what was deleted, when and by what. Connects with the standard `PG*` variables through `psql`. |
| `scripts/ops/gc-tombstones-now.js [--apply]` | Prunes deleted-record tombstones immediately (no 24h grace). Dry run by default, which reports peers still holding deletions. Stop PortOS first for `--apply`. |
| `scripts/ops/recover-synced-test-fixtures.mjs` | Identifies previously synced test fixture records. Dry run by default. |
| `scripts/ops/jira-create-ticket.js --app <app> --summary "…"` | Creates a JIRA ticket through the PortOS JIRA service, using the app's config in `apps.json`. |
| `scripts/ops/jira-update-ticket.js --app <app> --ticket <KEY> [--transitions\|--transition\|--comment\|…]` | Updates, comments on, transitions or deletes a JIRA ticket. |
| `scripts/ops/seed-readme-demo-data.mjs --root <empty-dir>` | Builds a synthetic data root for README screenshots from `data.reference/`. It never reads the install's `data/`. Give it an empty directory. |
| `scripts/ml/ltx25_guard_probe.py` | Opt-in check that runs PortOS's built LTX-2.5 render options through the pinned upstream `ltx-2-mlx` pipeline guards against a placeholder weight pack, stopping at the first weight read. Its test runs only with a clean venv at `LTX25_EXPECTED_REVISION`; CI skips it. |
| `scripts/ml/align_lyrics_ctc_accuracy.py --model-dir <dir>` | Opt-in accuracy check of the lyric aligner against the real MMS_FA checkpoint (about 1.2 GB, downloaded on first use). CI never runs it. Run it with the `lyric-align` venv's interpreter. |
| `node scripts/decision-wording-eval.js --engine jev\|laya-mlx [--json] [--screened]` | Scores the labelled wording fixtures in `server/test/fixtures/decision-wording-eval.json` on an installed decision-classifier engine and prints, per decision, winner accuracy and the decided and abstained counts at the shipped floors. `--screened` first passes the fixtures production screens through the installed abuse guard and counts the blocked ones as screened out. Manual, read-only, runs with the feature off. See [JEV_SETUP.md](./JEV_SETUP.md#wording-evaluation). |
| `scripts/prune-model-comparison-seed.js [--check]` | Prunes `data.reference/model-comparison.json` to models in provider scope and public benchmark observations. Run with `--check` in CI or after modifying `providers.json`. |

The scheduled-task rename migrations share `scripts/lib/renameScheduledTaskType.js`.
It preserves schedules, managed-app overrides, run history and ordering when
a task type changes names during an upgrade.

## Repository discovery

Run `node scripts/lib-catalog.js <term>` to search module paths, exports, and
header comments. Use `--dir <directory>` to narrow the module search or
`--services` to include service directories.

| Command | Output |
| --- | --- |
| `node scripts/lib-catalog.js --routes auth` | Mounted HTTP methods and paths with their owning route files. |
| `node scripts/lib-catalog.js --nav "Review Hub"` | Navigation command IDs, paths, sections, and labels. |
| `node scripts/lib-catalog.js --area post` | Feature area ID, label, and code ownership globs. |
| `node scripts/lib-catalog.js --area client/src/pages/Post.jsx` | Each feature area matching a repository-relative file path and its code ownership globs. |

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
Transformers.

## Offline greybox sequences

Use `node scripts/greybox-sequence.js --input docs/examples/greybox-sequence.json
--output <new-directory> --plan-only` to check a sequence plan. Omit
`--plan-only` to capture the reference with installed Chrome and FFmpeg
with libx264. The output directory must be new. The script operates on
the explicit input file and leaves catalog records and project shots alone.
For interactive work, use the **Greybox** tab on a catalog environment to
start a layout, frame and save shots, and capture references. In a Music
Video shot, open **Frames → Motion guide** or **Clip → Open motion guide**.
Choose a linked primitive Place and saved start and end cameras. An optional
figure moves from its saved anchor to the entered end pose. Scrub the output
frames before exporting a silent guide. The clip appears in the shot's takes
and Video History, with first and last PNGs available from the take card. Use
**Refine from guide** to explicitly choose it as the source for a video edit.
GLB layouts require a primitive replacement to use motion guides.

## Compare cooled runtime pins

The opt-in [cooled runtime probe](../scripts/ml/cooled_runtime_probe.py)
compares the declared baseline and candidate Python dependencies in
isolated environments with the same fixtures. Use it as supporting
evidence for selective lock refreshes.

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
