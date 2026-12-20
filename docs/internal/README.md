# Internal documentation

Engineering workflows for PortOS contributors and agents. See the [documentation index](../README.md) for user and operator guides.

- [Hosted CI](GITHUB_ACTIONS.md), [local pregate](PREGATE.md), and [test memo](TEST_MEMO.md) cover test selection, verification, and result reuse.
- [CoS GitHub CI wait](COS_GITHUB_CI_WAIT.md) covers hosted checks for claimed issues.
- [Local review lifecycle](LOCAL_REVIEW_LIFECYCLE.md) and [CLI review outcomes](CLI_REVIEW_OUTCOMES.md) cover review continuity and orchestration.
- [Repo-study mapping](product-surfaces-repo-study.md) maps external repositories onto PortOS features.
- [Development scripts](DEVELOPMENT_SCRIPTS.md) covers repository discovery and test fixtures.

## Implementation contracts

- [Music Video implementation](music-video-implementation.md) covers autonomous runs, review payloads, composition playback, Blender authoring and delivery.
- [Film implementation](film-implementation.md) maps where a film's state, saves, change events and cut handoff live.
- [Code Animation packages](CODE_ANIMATION_PACKAGES.md) defines the package envelope, execution adapters and film workflow.
- [Sprite export contract](sprite-export-contract.md) defines atlas geometry, publication and consumer compatibility.
- [Local catalog consolidation](CATALOG_LOCAL_MERGE.md) defines preview, apply and owner-local compatibility.
- [Runtime locks](RUNTIME_LOCKS.md) covers pinned dependencies, regeneration and readiness checks.
- [Port allocation implementation](PORT_ALLOCATION.md) covers the configuration mirror, PM2 and port detection.
- [Catalog primitives HTTP contract](CATALOG_PRIMITIVES_CONTRACT.md) covers ownership, locks, forks and casting design rounds.
- [Media operation contract](MEDIA_OPERATION_CONTRACT.md) covers status, cancellation and GPU quiet-hour endpoints.
- [Autonomous job reliability](AUTONOMOUS_JOB_RELIABILITY.md) and [audit lanes](AUDIT_LANES.md) map scheduled-job and audit modules.

## Auditing the repo

- [Audit method](../../.agents/skills/portos-audit/SKILL.md) gives the order for a whole-repo audit, the recurring defect classes and the false-positive traps.
- [Audit ledger](AUDIT_LEDGER.md) records structural proposals that were measured and declined, with what would re-open each.
- `npm run audit:health` checks repository structure, including large files, module sprawl, boot paths, hygiene, bundles, and docs.
- `npm run audit:areas` prints one line per top-level directory with its count of unowned source files (not matched by `server/lib/featureAreas.js` or declared shared) and the first few names.
- `npm run audit:exports` prints one line per named export with no importer outside its own test, classified as `dead` (no own-file use), `own test only (dead in source)`, `own test only` or `internal only` (used in its own file, merely over-exported), skipping exports changed in the last 7 days. `--dead-only` keeps the two dead classes (and drops `_*TestHooks` / `__*ForTests` unless `--include-test-hooks`), `--area <feature-area id>` and `--path <prefix>` scope it, and `--dates` adds last-changed dates to every finding (one unbounded `git log` pass). It is a local report, not a CI gate.
- `npm run audit:docs-paths` reports repo-relative paths and `npm run <script>` references in `docs/**/*.md`, `.agents/skills/**/SKILL.md`, and `AGENTS.md` files that do not exist, with basename "did you mean" suggestions.
- `npm run audit:fixes -- --days 10` uses the current checkout’s Git history to rank fix-heavy areas and files and find recurring file pairs. It folds tests with a matching source file into that file and counts feature commits that changed a Registry, Manifest, or Catalog file.
- `npm run audit:runs -- --days 7` summarizes completed CoS runs in `data/cos/agents` by task type and outcome. Prompt sizes are in UTF-8 bytes. The repetition share measures bytes on nonblank lines whose trimmed text occurs at least three times in the largest prompt of each type.
- `npm run audit:logs -- --days 3` summarizes timestamped stderr entries in `$PM2_HOME/logs` (default `~/.pm2/logs`). The attributed table shows the longest matching static source head and its candidate `file:line` locations from this checkout. The unattributed table uses redacted diagnostic shapes. Both show entry counts, first and last seen in UTC, and how many entries included a stack. Stack frames and untimestamped continuations fold into the preceding timestamped entry in the same file. The PM2 process table groups active and rotated files by process stem and shows entries in the window and untimestamped lines skipped before a timestamped entry. Process names outside the checked-in ecosystem use numbered placeholders.

- `npm run audit:pages -- [--width 390] [--only <regex>] [--with-endpoints [--runs N]]` opens every static `NAV_COMMANDS` page on the running install in a headless browser and prints ranked tables grouped by finding kind (capped at 20 rows each, most severe first): slow first reads, large DOM, duplicate GETs grouped by endpoint with page count, unnamed controls, console and HTTP errors, and pages that write on load, plus oversized images (natural area at least 4x the drawn area and over 200 KiB transferred: count, total bytes and the five largest with natural size, drawn size, bytes and a locator made of class names only, never a `src`, `alt`, text or id). Requests and page bytes are flagged above 1.5x the run median once at least 20 pages are measured; smaller runs (such as narrow `--only` selections) fall back to the absolute thresholds and note it in the header. The header also prints median request counts and bytes split by kind (`script`, `stylesheet`, `font`, `image`, `media`, `api`, `other`), and `--json` includes that split and `blockedWrites` on every page record. Transport-blocked writes stay out of `failed-requests` and never flag a page by themselves; they remain in the `Blocked requests` summary line and the `Pages that write on load` table. Shell, Browser and paid-generation pages are skipped and listed. Pages the browser never reached (for example during an install restart) are listed apart from measured pages. `--with-endpoints` also reads the GET endpoints that same walk saw and appends the endpoint audit (`endpointAudit` in `--json`) from one browser walk; concrete URLs and record IDs stay in memory.
- `npm run audit:endpoints -- [/api/path ...] [--runs 1..10]` reads the GET endpoints a page walk saw (one URL per redacted route label; the discovery walk skips DOM, ARIA and image probes and keeps the browser cache) or the paths given (never deduplicated), `--runs` times each (default four), and prints a "Large responses" table (every endpoint over 512 KiB with its largest fields) above the timing table of times, size and the largest fields by name and size, never values.

- `npm run audit:ci -- [--runs 30]` summarizes the last N completed `ci.yml` runs through `gh`: wall time p50/p90 by event, job-seconds share by job family, queue wait p50/p90, per-shard `"Run server tests"` and `"Run client tests"` times with max/min shard ratios, and the slowest ten server test files from the `server-test-timings-*` artifacts. Accepts `--json`, exits 0 on report, and exits 2 when `gh` is unavailable or unauthenticated. Use its shard ratio to decide when to regenerate `scripts/lib/serverShardOwners.generated.json` with `node scripts/rebalance-server-shards.js`, and the client ratio to regenerate `scripts/lib/clientShardOwners.generated.json` with `node scripts/rebalance-server-shards.js --scope client`. Full runs on `main` upload `server-test-timings-*` and `client-test-timings-*` artifacts; pass `--run <id> --from-logs` to bootstrap from job logs.

The first seven accept `--json` and run locally without model or network calls. `audit:pages` and `audit:endpoints` target the running install over loopback through the write-blocking transport in `scripts/perf/liveTraffic.js` (writes are refused and listed), accept `--json`, report findings with exit 0, and exit 2 with the existing next-step message when no agent key or browser is usable. They need Chrome (or `LIVE_AUDIT_BROWSER`).

## Local experiments

The [Eidoverse Video acceptance harness](EIDOVERSE_VIDEO_ACCEPTANCE.md) covers opt-in verification of the production renderer.

Run `node scripts/voice-over-qc-shadow.js --native-port <port> --whisper-port <port> --model <model>` to compare the pipeline’s speech-to-text check with a local native-audio model on synthetic voice-over clips. Both endpoints must be on loopback. The script prints a JSON report.
