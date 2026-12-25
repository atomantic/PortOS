# Scripts reference

Run these commands from your PortOS checkout.

## npm scripts

| Command | Purpose |
|---------|---------|
| `npm run api -- <cmd> …` | Call this machine's PortOS API from a terminal agent without the instance password. See [AGENT_API_KEY.md](./AGENT_API_KEY.md). |
| `npm run portos-acp -- [--mode ask\|mind\|--check]` | Run the Agent Client Protocol adapter for an editor to reach Ask Yourself or the Persistent Mind. See [ACP.md](./ACP.md). |
| `npm run setup` | Install dependencies and prepare PostgreSQL, the managed browser and private network access. The setup wrappers use the same installer. See the [setup guide](SETUP.md). |
| `node scripts/ensure-ffmpeg.js [--non-interactive]` | The one ffmpeg installer (Homebrew, apt-get, dnf, pacman, or winget on Windows). Called by `scripts/setup.js`, `scripts/update.mjs` and Settings → Software; `--non-interactive` limits Linux to passwordless `sudo -n`. Always exits 0. |
| `node scripts/install-slashdo.js` | The one slash-do installer: runs the git-pinned `lib/slashdo/bin/cli.js` submodule CLI with the current Node binary (no registry fetch); skips with a `git submodule update --init --recursive` hint when the submodule is absent. Called by `scripts/setup.js` and `scripts/update.mjs`. Always exits 0. |
| `npm run setup:data` | Seeds `data/` from `data.reference/` (copies missing files, merges missing keys into structured JSON, expands `__PORTOS_ROOT__` in `apps.json`) and tidies legacy migration-ledger layout. Idempotent; `setup` runs it. Run it by hand after pulling changes that add seed files. |
| `npm run setup:db` | Ensures PostgreSQL is available in the mode from `.env` (`PGMODE=native` or `docker`) and provisions the role and database. `PGMODE=file` is an unsupported escape hatch and only prints guidance. `setup`, `update`, `start` and `dev` call it; run it by hand to repair a database that will not connect. See [STORAGE.md](./STORAGE.md). |
| `npm run update` | `scripts/deferred-update.mjs`, the detached updater entry point shared with `update.sh` / `update.ps1` (all three enter the detached launcher before running `scripts/update.mjs` for dependency, data and database steps). Without a flag it stops when running work needs acknowledgement; `--interrupt` acknowledges interrupting that work and `--automatic` waits for idle. See [SELF_UPDATE.md](./SELF_UPDATE.md). |
| `npm run setup:spotlight` | macOS only. Writes `.metadata_never_index` into churny `data/` subdirectories (worktrees, archives, profiles); user media stays indexed. Current macOS ignores that marker on regular folders, so use System Resources → Storage → Spotlight indexing to see what is indexed (code checkouts and every coding harness's session folders) and which folder to add to System Settings → Spotlight → Search Privacy. Also runs from `setup-data.js`. Set `PORTOS_SKIP_SPOTLIGHT_EXCLUDE=1` to opt out. |
| `npm run setup:ghostty` | Installs the PortOS Ghostty themes and adds a source line to `~/.zshrc`. Run once on a machine that uses Ghostty. |
| `npm run setup:hooks` | Configures `core.hooksPath` to `.githooks` and makes `.githooks/pre-push` executable on POSIX hosts so `git push` runs `node scripts/pregate.js` automatically. Runs during `npm run setup`; idempotent and safe in linked worktrees and non-Git directories. |
| `npm run reset:password -- <newPassword>` | Recovery when the instance password is lost. Writes `secrets.auth` directly; `--disable` turns the gate off. Stop PortOS first, since the running server caches `settings.json`. |

## Operator and maintenance scripts

| Script | When to run it |
|--------|----------------|
| `scripts/ops/backfill-antigravity-usage.js` | Dry run by default; `--apply` repairs Antigravity rows in the active install’s PostgreSQL usage ledger. Stop PortOS first. While it runs, use Reconcile now on the Usage page instead. |
| `scripts/ops/backfill-codex-image-usage.js --data-dir <dir> --report <file>` | Builds a Codex image usage recovery report. A separate run with `--apply <file> --journal <file>` applies a reviewed report. |
| `scripts/ops/backfill-grok-usage.js` | Same contract as the Antigravity backfill, for Grok usage. Both scripts accept `--home` and `--data` overrides. Only dry runs can use a data directory outside the active install. Cache rates are not rewritten. |
| `scripts/ops/repair-orphaned-issues.js --series=<seriesId> [--apply]` | Repairs pipeline issues stranded behind a defunct `seasonId` after an arc regeneration. Dry run by default. |
| `scripts/ops/show-deletions.mjs [--table= --action= --since= --id= --limit=]` | Reads the `record_audit` deletion log to answer what was deleted, when and by what. Connects with the standard `PG*` variables through `psql`. |
| `scripts/ops/gc-tombstones-now.js [--apply]` | Prunes deleted-record tombstones immediately (no 24h grace). Dry run by default, which reports peers still holding deletions. Stop PortOS first for `--apply`. |
| `scripts/ops/recover-synced-test-fixtures.mjs` | Identifies previously synced test fixture records. Dry run by default. |
| `scripts/ops/jira-create-ticket.js --app <app> --summary "…"` | Creates a JIRA ticket through the PortOS JIRA service, using the app's config in `apps.json`. |
| `scripts/ops/jira-update-ticket.js --app <app> --ticket <KEY> [--transitions\|--transition\|--comment\|…]` | Updates, comments on, transitions or deletes a JIRA ticket. |

[Development scripts](internal/DEVELOPMENT_SCRIPTS.md) covers the repo audits, contributor checks and test fixtures.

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

### Optional Messages SDK smoke

Run `node scripts/smoke-message-bridge-sdks.mjs` to verify both independently locked
SDKs in a disposable install. It downloads registry packages with lifecycle scripts
disabled and constructs the clients without linking or sending messages.

### Read Persistent Mind wake evidence for a CoS audit

Run `node scripts/mind-wake-audit.js '<previous-audit-cursor>' --max-wakes 60`
or `node scripts/mind-wake-audit.js --job <jobId> --max-wakes 60` from the
PortOS checkout. Passing `--job <jobId>` reads the `wake-cursor` entry directly
from that job's notepad (`GET /api/cos/jobs/<jobId>/notepad/wake-cursor`)
without modifying it, and exits non-zero if the key is missing or malformed
instead of falling back to the trajectory tail. The optional count defaults to
60 (covering a full day
at the default 30-minute Persistent Mind wake cadence with headroom) and selects
the oldest unreviewed wakes first. The result includes the last reviewed wake ID and end
time; the checkpoint never crosses an unreviewed wake, so backlog carries over.
Use an authenticated local PortOS agent connection. The cursor is the exact
`sequence:eventId` of the last reviewed trajectory event. To bootstrap, read the retained tail with
`node scripts/portos-api.js get '/api/cos/mind?limit=500'`, verify the wake
ending at your intended start point, and construct the cursor from its
`sequence` and `eventId`. After a retention gap, record what is unavailable
before deliberately selecting a reviewed retained boundary the same way.
Do not copy the response cursor before reviewing its coverage. The command reads
the Mind ledger without waking it and summarizes completed wakes, call counts
and tool outcomes separately from the Mind's narrative. Keep the cursor in
the scheduling job's notepad. Save the proposed checkpoint only after the
audit has durably recorded the reviewed results. A missing cursor must be
re-established explicitly; never advance across a retention gap. Incomplete
wakes are reread from their start on the next invocation. Audit output stays
local and may contain a short, untrusted excerpt of a wake report. It does not
grant authority to change settings, capabilities, runtimes or accounts.
