# GitHub Actions

Run [local pregate](PREGATE.md) before pushing. On GitHub, the required check for
`main` is **CI Gate** on the current head. It passes when every
selected job succeeds. Skipped jobs are allowed and failed or cancelled jobs
block the gate. A cancelled run does not run the gate: the check concludes
`cancelled` without waiting for a runner, so a newer push starts at once. See
the impact job summary for selection and reasons.

| Event | Coverage |
| --- | --- |
| PR into `main` (`pr` tier) | Light PR gate: combined `Lint & build`, server smoke boot with a sign-in check, guards, contracts, the tests the PR edits and those nearest to its sources, on one runner per suite, and `DB tests` only on direct DB-risk paths. Browser, native, containment and Node-minimum jobs are deferred to `schedule` and `release` (see [testing strategy](../TESTING_STRATEGY.md)). |
| Push to `main` (`push` tier) | Every server test (4 shards) and client test, the real-Chromium ones included (3 shards), combined `Lint & build`, direct-path `DB tests`, and merged server/client test-memo seeding. Browser and native/container jobs run on `schedule` and `release`. |
| PR into `main` with a root version bump (`full` tier) | Full primary, native, DB and browser coverage |
| Push to `main` with a root version bump | Release workflow reuses a full gate for the same tree or runs full CI before publishing |
| Schedule or manual dispatch (`full` tier) | Full CI including all server/client browser suites, DB + live restore, Windows, macOS, containment, SuperCollider, Node minimum and strict guard/temp-leak budgets (scheduled at 05:43 and 17:43 UTC; in the 30 days before December 24, 2026 GitHub started them 6 hours late in the median and up to 12) |

## Seeded checkout

The impact, server, client and DB jobs restore a cached `.git` holding a recent
`main` before `actions/checkout`, which then fetches only what changed since
(#25504, #26282). The lint job writes it, at most once a day, on default-branch
non-PR runs: a depth-1 checkout with `persist-credentials: false`, about 65 MB,
under `git-seed-v1-<os>-<UTC date>`. A run that skips the lint job writes nothing
and those jobs restore the newest earlier entry. A dispatch on another branch
does not restore: the entry's stale `origin/main` would become the
hidden-content scan's base.

`actions/checkout` keeps a `.git` whose origin matches. It deletes and
re-creates one it cannot clean, reset or read, so a miss or a corrupt entry is
an ordinary checkout. Keep the entry depth-1: the reset then reads every object
in it. Keep a ref on the saved commit: the fetch offers ref tips only.

Measured on `ubuntu-latest` (median, 2026-12-23): checkout 12.2 s unseeded,
3.6 s with a current entry and 5.3 s with one 696 commits old, plus 1.4 to 1.9 s
to restore. The lint, browser, Windows, macOS and native jobs check out unseeded.

## Test selection

`scripts/ci-test-plan.js` and `scripts/lib/ciPlan*.js` own the plan of a run.
`ci.yml` names the tier (`CI_EVENT_TIER`), and the planner has one function for each:
`pullRequestPlan`, `pushPlan` and `completePlan`.

A pull request's plan comes from its merge-base diff. It selects the changed tests, the
contracts and the guards, then adds the nearest tests from
`scripts/lib/nearestTests.js` until a suite's one runner is full
(`MAX_TARGETED_TEST_FILES`, and `PR_DB_TEST_FILES` for the serial database suite).
It reads no module graph: `git grep` narrows the files that can name a changed one,
and quoted relative paths decide. `scripts/lib/removedWording.js` compares each
changed module with the base commit and adds the tests that state a message, a label
or a reason code none of them holds any more, at any import distance.
`scripts/lib/staleMocks.js` finds the names a changed module starts to import, and puts
the tests whose mock lacks one of them ahead of the other importers. A client module
that only one page uses counts as part of that page, so all of the page's suites run.
Up to five other suites that take 5 seconds or more join on each runner when the change is
next to them (`SLOW_SUITE_CAP`): they name a changed module, or they are named after a module
that does. Up to five real-Chromium client suites run for the pages the change reaches.
An unknown, deleted or widely imported file does not widen the plan. `ci.yml`, its
composite actions, dependency manifests and test, lint or build configuration still
run both whole suites, without the browser and native jobs. A manifest or
configuration change needs only its own workspace's suite when the whole diff is
inside `client/`, or inside `server/` but not `server/lib/`. DB adapter, schema,
migration and restore paths also select the live restore probe against `portos_test`.

The push to `main` runs every server and client test.

When tests fail, the job runs those files a second time (`scripts/lib/ownFailures.js`).
A failure that does not come back is flaky and does not count. The job then passes
with a warning and a step named `Some tests passed only when run again`. A test file
that the PR changes gets no second run.

On a PR, the server and client jobs also run what still fails on the PR's base
commit, in a temporary worktree. A test that fails there with the same message does
not count. The job ends by naming the failures the PR caused, or passes with a
warning when there are none. Every failure counts when a run crashed, when the PR
changes the failing test file or a dependency manifest (every release does), and in
the DB, browser and Windows jobs.

The impact job emits a JSON plan, shard matrices and the DB image. Jobs read
selection from that plan. `scripts/run-ci-tests.js` resolves exact workspace paths
and passes a selection file via `PORTOS_CI_TEST_SELECTION` to avoid shell quoting
and command-line limits. [Test memo](TEST_MEMO.md) can reuse a matching complete
verdict inside the selected set.

Server and client `node_modules` trees are cached separately through
`.github/actions/`. Server cache reuse requires a matching trusted-rebuild stamp.
The setup actions restore the npm download cache only when the workspace needs
`npm ci`. Every event can restore them. Only the job that passes
`save-cache: 'true'` saves them, on default-branch non-PR runs, so parallel jobs
never race the same key and pull requests or feature-branch dispatches never
write throwaway caches. All cache saves across workflows and composite actions
are restricted to default-branch non-PR runs. Cache saves are
`continue-on-error`. Jobs still verify their inputs on a `node_modules` cache
hit.

If a selected suite needs the bundled slashdo renderer, the plan enables
shallow initialization of `lib/slashdo`. With `CI_EXPECT_SLASHDO_SUBMODULE`,
the contract suites fail if the submodule is missing. A gitlink change also
selects those contracts.

### ffmpeg-backed suites

A test file that probes for ffmpeg (`scripts/lib/ffmpegSuites.js` matches
`findFfmpeg`, `findFfprobe` and hand-written `ffmpeg` probes) skips those cases
on a host without it. In hosted CI each server shard asks
`run-ci-tests.js server --check-tools` whether its selection reaches such a
file, and only then installs the tools through `db-tools` without PostgreSQL.
The server and DB test steps set `CI_EXPECT_FFMPEG=true`: the launcher fails
before Vitest when a file left to run needs ffmpeg and no matching
`ffmpeg`/`ffprobe` pair runs. Local runs without ffmpeg still skip. The memo
keys these files on the ffmpeg version, so a shard installs before it can tell
that the memo covers them. Name a new probe through one of the matched forms.

### Python media suites

The same check sets `numpy` when a shard should get a venv of hashed NumPy and
Pillow pins (lyric-align and Wan 2.2 CUDA Linux locks). The CTC and
AvatarForcing suites ask for it on any run that reaches them. The H3 history and
Wan 2.2 CUDA suites ask only on a full run, so a scoped pull request does not
build the venv for them. All four are co-located on one full-run shard
(`scripts/lib/serverShardRebalance.js`), so one job builds and saves the venv.
With `CI_EXPECT_NUMPY_PYTHON=true` these four suites
fail rather than skip; all are `test-memo: never`. Only default-branch non-PR
runs save the venv cache, so after either lock changes, other runs install it
until one of those saves it.

### Full-suite sharding

`FULL_SUITE_SHARDS` in `scripts/lib/ciPlanOutput.js` sets four server and six
client jobs on `full` runs. PR and `push` runs cap client sharding at
`PR_CLIENT_SHARDS` (three runners). A PR that runs the whole client suite leaves
out its 48 real-Chromium suites (`PORTOS_CI_SKIP_CLIENT_BROWSER=1`). `main`
restores the test memo of the run before it, so a median of 3 of them run again.
An edit to widely used client code or to the test setup repeats most of them.
On two runners that took the slower one 4 to 5 minutes longer.
`CI_SHARD=<index>/<count>` partitions test files in `scripts/run-ci-tests.js`,
including pins for heavy suites and Chromium setup costs. The slices are disjoint
and cover the selected suite. An empty slice passes. Server smoke boot runs on shard 1 in a disposable,
seeded install with background integrations disabled. It sets a password there and
checks the answer to the owner, an agent key, another machine and a socket without a
session. Route suites mount the gates on their own apps, so nothing else fails when
`server/index.js` stops mounting one. Client lint and production
build run together in the combined `Lint & build` (`lint`) job.

A pull request plan has one job per selected workspace, unless the tests it edits
exceed one runner (125 server or 400 client files). A matrix uses `fail-fast: false`,
so sibling shards finish and their results remain visible when one fails.

### Browser tests

The browser job owns the server suites in `scripts/lib/browserSuites.js`.
Register a suite that calls `resolveTestChrome()` and use `browserSuiteCanRun()`
so missing required prerequisites fail the browser job. Primary unit runs set
`PORTOS_CI_BROWSER_OWNER=unit` to exclude those suites. The seven Chrome shards
(`FULL_BROWSER_SHARD_COUNT` in `scripts/lib/browserSuites.js`) own disjoint files.
Hosted CI runs every case except the explicitly tagged `[local-performance]` one,
which local fidelity runs cover. Local pregate uses the smoke profile, which also
leaves out the cases tagged `[fidelity]`. Render settings, tolerances and cleanup
assertions apply in both profiles.

## Native jobs

The schedule, a manual dispatch and a release start every job below. A pull request
and a push to `main` start none (`native` in the plan).

Windows runs the curated `WINDOWS_CONTRACT_TESTS` on one runner. They cover
CLI/TUI launch and exact prompt submission, cmd and PowerShell quoting, process
settlement and native path semantics. The real ConPTY regression uses local
stand-ins. Broad functional coverage stays on the primary jobs.

macOS runs `MACOS_NATIVE_TESTS` on `macos-15-intel` and first probes a real
launchd job with `darwinAgentSupervisor.py --probe`. Switching from
`macos-latest` (macOS 26 arm64) avoids recurring hosted arm64 runner-acquisition
cancellations while preserving Darwin OS, launchd, and supervisor contract
coverage. **Tradeoff**: hosted CI no longer collects Apple Silicon (`arm64`)
macOS evidence for this job; arm64-specific macOS behavior relies on local Apple
Silicon runs (`npm run pregate -- --tests` runs the same live probe and test
file when a supervision source changed) until hosted macOS arm64 capacity
stabilizes or before `macos-15-intel` retires on November 29, 2027.
Linux containment uses real bubblewrap. Docker containment and SuperCollider
use native Docker engines, with SuperCollider on amd64 and arm64. Node minimum
coverage installs the workspaces on the oldest supported Node.

## A push to `main`

A push runs the database suite when a database source or test changed since the
newest green push or scheduled `main` run (`CI_GATED_BASE_SHA` from
`scripts/ci-base-sha.js`). If the lookup, the fetch or the diff fails, it runs too.
A push produces no `Full CI Gate`. On `main`, the in-flight push run finishes while
only the newest pending push waits. Scheduled runs have their own concurrency group.

### CI for generated snapshot pushes

A push changing only generated-data paths currently defined in
`GENERATED_DATA_RULES` (`.quality.json`) can run only impact and `CI Gate` when
the newest green run is its first parent. The planner checks the complete
two-tree diff with renames disabled. An empty or unreadable diff, another
changed path or an unverifiable first-parent result keeps both suites.
A generated-only PR also skips test jobs. These runs publish no
`Full CI Gate` and cannot close a main-health alert.

## Hidden-content gate

The impact job runs `scripts/scan-diff-hidden-content.js` before planning.
It checks added diff lines and filenames for hidden controls, suspicious
encoding, unsafe new symlinks or gitlinks, non-media binary patches and
scriptable markup. The local gate also scans committed, staged, unstaged
and untracked changes. An unreadable diff fails the check. See the scanner
for exemptions. A deliberate local exception uses the visible
`portos-allow-hidden-content` marker on the matching line. External PR
content checked by the model abuse guard cannot grant this exception.

## Guard selection and registration

A new repository-wide scan belongs in the corresponding guard runner:
`server/test/guards/{runtime,modules,repo}.guard.test.js` or
`client/src/test/guards/{a11y,ui}.guard.test.js`. Put the check in the
runner's same-named subdirectory. The runner shares one source corpus and
selecting a changed check selects its runner. Standalone guards use
`*.guard.test.js` and document their reason in the `SCANNERS_WITHOUT_SUFFIX`-style
allowlists (`getGuardTests()` in `scripts/lib/ciPlanRules.js` lists the guard set).
Server guards and explicitly registered cross-install checks and doc-parity
tests run even on ordinary documentation-only PRs. Client guards ride
client JS/JSX changes. The repo-scan guard detects common unregistered
tree scanners. A pull request runs a gate-tooling test only for a change to its
owner paths or relevant source closure. A push to `main` runs all of them.

The scheduled Linux server job enforces a 4-second per-guard budget.
Dispatch the hosted enforcement pass with
`gh workflow run ci.yml --ref <branch> -f enforce_guard_budget=true`.

## Diagnosing a run

1. Check the head SHA and the impact summary. A completed impact step only
   establishes that command finished. Its job result also depends on runner
   cleanup and handoff.
2. Open the failed job's summary and test diagnostics. The launcher records
   the invocation, Vitest exit evidence and process-settlement status.
   It enforces a single deadline across passes and the existing worker-crash
   retry, then prints diagnostics and the output tail. On Windows, bounded
   Application Error event 1000 candidates before and after a worker-crash
   retry can narrow the native module involved. Treat missing events,
   incomplete exit evidence, and a green rerun as inconclusive for cause.
3. Rerun failed jobs for a diagnosed transient failure. For complete validation
   use workflow dispatch on the intended ref. `[skip ci]` applies to pushes.
   PR checks still run.

`main-health.yml` reads every finished run on `main`. A red run opens or updates the
`main is red` issue at once, with the failed jobs and tests, a run link, a
`Required recovery tier: full|push` marker, and the merge range since the nearest
recorded green run of the matching tier. The test jobs have already run their
failed tests twice, so the report does not wait for a rerun. It used to, and a newer
push cancelled the rerun: 33 of the 73 red runs from December 19 to 24, 2026 had no
issue for that reason. Agents claim this issue before all others, whatever its age
(`isMainRedIssue` in `server/lib/cos/githubActionsIssueAuthor.js`). It asks for the
smallest change that turns `main` green, and for other faults in a second pull request.

- **Coverage tiers and sticky recovery**: `scripts/ci-nightly-report.js` classifies
  `main` runs into `full` (`Full CI Gate` passed, or `schedule` runs), `push`
  (`Server tests (...)` passed on `push`), or `scoped` (neither passed, such as
  generated-snapshot pushes). A red `schedule` run marks `main is red` with
  `Required recovery tier: full`; a red `push` run marks it `push`, unless an open
  issue already requires `full` (or has no tier marker), in which case `full` stays
  sticky and the original full-tier failure and bisect range are preserved with the
  latest push failure recorded underneath.
- **Tier-matched bisect base and superseding**: Both bisect base selection and
  newer-green superseding verify actual job coverage (`readRunCoverageTier`),
  skipping `scoped` pushes and failing closed if a candidate run's jobs cannot be
  read. A red `schedule` run compares against the latest earlier green `schedule` run
  with a passing `Full CI Gate` job (skipping intervening green `push` runs), while a
  red `push` run compares against the latest earlier green `push` or `schedule` run
  with passing `Server tests (...)` or `Full CI Gate`. A newer `push` run never
  supersedes an older red `schedule` run, and a newer green `scoped` push never
  supersedes a red `push` run.
- **Tier-matched closure proof**: Closing a `full`-tier (or legacy unmarked) alert
  requires a passing `Full CI Gate` job across the closing run's attempts; closing a
  `push`-tier alert requires a passing `Server tests (...)` (or `Full CI Gate`) job.
  `server/services/mainHealthClosure.js` enforces the same tier-matched job proof via
  the GitHub Actions jobs API before settling a claim as `ci-recovered`, failing
  closed when job proof or tier markers are missing or unreadable.
- A run that fails outside the tests, like an install, gets one failed-job rerun
  first, unless the run before it was red too. A green rerun with no open alert names
  the first-attempt failures in its summary.
- A red run that was queued before a fix merged files nothing, because a newer run
  has the fix.
- A conclusive green run that satisfies the open issue's required tier closes the
  alert. Cancellation leaves it unchanged.
- Tests that passed only in the second run are filed as `Flaky on main: <file>`.

When the only blocking jobs were cancelled before GitHub assigned a runner,
CI Gate names those jobs and remains red. `main-health.yml` dispatches
`ci-capacity-retry.yml` on attempts 1 and 2 without changing the alert or
blocking subsequent `main-health` reports; `scripts/ci-capacity-retry.js` waits
a bounded backoff window (10 minutes after attempt 1, 20 minutes after attempt
2), verifies no newer covering `main` run superseded the failed run, and then
requests `rerun-failed-jobs` (restricted to `refs/heads/main`). If the delayed
retry workflow itself fails, times out, or is cancelled (including failing to
acquire a runner or an API rejection), `main-health.yml` receives its
`workflow_run` completion inside the same single-writer `main-health`
concurrency group and opens or updates `main is red` when the original CI run
remains red and unsuperseded. On attempt 3 `main-health.yml` opens or updates
the alert with the runner-capacity reason. When a run has
both genuine failed jobs and unacquired runner cancellations, `main-health.yml`
still opens or updates `main is red` immediately for the genuine failures,
lists the unacquired runner cancellations separately in both the job summary
and the issue body, and requests a failed-job rerun on attempts 1 and 2 (when
no newer run supersedes it) so unacquired jobs can run before attempt 3.

### Release Dependabot CI after review

Dependabot PRs run admission (`scripts/ci-dependabot-admission.js`) before
dependency installation or test planning. By default the script is fail-closed
(**hold-all**): every Dependabot PR stays held on attempt 1 until a repository
writer triggers a rerun. Workflows that want attempt-1 safe npm auto-admission
must explicitly pass `--allow-auto-admit` (unknown CLI flags or unexpected
positional arguments fail closed with a non-zero exit code).

`.github/workflows/ci.yml` opts in with `--allow-auto-admit`, so same-repository
`dependabot[bot]` updates that pass every static safety check on the exact PR
merge diff (`HEAD^1..HEAD`) auto-admit on attempt 1:

- only modified `package.json` / `package-lock.json` files (mode `100644`) in
  npm directories listed in base `.github/dependabot.yml` whose base `.npmrc`
  enforces `ignore-scripts=true`;
- `package.json` changes only existing `dependencies`/`devDependencies`
  versions upward within the same major version (patch-only on `0.x`, no
  prereleases, no `scripts`/`overrides`/`engines` edits);
- no changes to `TRUSTED_REBUILDS` native packages (`node-pty`, `sharp`) or
  their transitive lockfile dependencies (`dependencies`,
  `optionalDependencies`, `peerDependencies`, `bundledDependencies`, including
  nested `node_modules` entries);
- every added or modified lockfile entry resolves from
  `https://registry.npmjs.org/` with an integrity hash, is not a `link`, and
  introduces no new `hasInstallScript: true` (and lockfile-only updates stay
  within the same major version).

`.github/dependabot.yml` also enforces release cooldowns on version updates
(security updates still open immediately). Any PR outside this safe allowlist —
including major bumps, `0.x` minors, trusted-rebuild packages or their
transitive lockfile dependencies, workflow/action or Docker image updates — and
any workflow that omits `--allow-auto-admit` (including
`runtime-image-security.yml`) stays held on attempt 1 with the reason printed in
the log. Review the diff, then choose **Re-run all jobs** on the current SHA or use `gh run rerun RUN_ID`. Repository writers can release a held
run this way. A GitHub rerun preserves the original SHA and ref. A new commit
requires fresh review and release of its own run. Bot reruns, labels, PR review
state and rerunning only the gate do not release a held update. Tests must pass
before merging.

## Reviewer request workflow (`auto-reviewer.yml`)

This separate workflow requests a reviewer on PRs opened by the design bot from
a branch in this repository. After a review that requests changes, each push
requests that reviewer again. Other PRs show a skipped job. It runs on
`pull_request`, never checks out PR code and grants `pull-requests: write` to
that one job. No workflow may use `pull_request_target`: GitHub restricts it on
public repositories and the run ends in `startup_failure`.

## Runtime image security (`runtime-image-security.yml`)

This separate workflow inventories pinned pgvector and SuperCollider images
on amd64 and arm64, the Umbrel pilot image (`docker/umbrel/Dockerfile`, both
`FROM` stages pinned to one `node:26-trixie-slim@sha256` digest and APT
packages pinned to a verified `snapshot.debian.org` timestamp via
`ARG DEBIAN_SNAPSHOT`, `docker/umbrel/debian-inrelease.sha256`, and
`docker/umbrel/verify-snapshot.sh`) on amd64,
and the Eidoverse Rapier npm pin. It publishes SBOMs, vulnerability reports,
findings and provenance (`runtime-image-security-<target>-<arch>`, recording
`recipe.debianSnapshot` for both SuperCollider and Umbrel). Inspect
the architecture, digest, recipe and identified package before changing a
pin.

Scheduled runs, manual dispatches and fail-safe unknown diffs scan all six
targets. Pull requests skip the heavy SuperCollider and Umbrel image builds
unless the diff touches their respective recipe or runtime inputs
(`docker/supercollider/**` or `server/lib/superColliderRuntime.js` for
SuperCollider; `docker/umbrel/**`, `package.json`, `client/package.json`,
`client/package-lock.json`, `client/.npmrc`, `server/package.json`,
`server/package-lock.json`, `server/.npmrc`, or `scripts/trusted-rebuilds.js`
for Umbrel) or the scanner script/workflow
(`scripts/runtime-image-security.js`,
`.github/workflows/runtime-image-security.yml`). Normal source-only PRs do
not start the workflow. The Umbrel `recipeHash` and the `Restore Umbrel build
layers` BuildKit cache key both hash those same Dockerfile, Debian snapshot pin
(`docker/umbrel/debian-inrelease.sha256`, `docker/umbrel/verify-snapshot.sh`),
manifest, lockfile, `.npmrc`, `trusted-rebuilds.js`, and entrypoint inputs so
snapshot or dependency changes invalidate both cached BuildKit layers and older
security evidence. BuildKit layer
caches for both built targets are saved only on default-branch non-PR runs
with `continue-on-error: true`.

Scanner errors and invalid or incomplete SBOMs fail the workflow (including
OS distro metadata and both `deb` and `npm` package coverage for `umbrel`).
On scheduled or dispatched runs (`--strict`), actionable High or Critical
findings fail the workflow across `pgvector`, `supercollider`, and `umbrel`
when a fixed advisory is proven absent from a newer digest of the pinned tag or
base image (`pgvector/pgvector:pg17`, `debian:trixie-slim`, or
`node:26-trixie-slim`, verified against packages actually present in that newer
base image SBOM for built targets); unfixed advisories, advisories still
present in the newest digest, and layered `DEBIAN_SNAPSHOT` or `npm` packages
(which lack candidate-build proof in a bare base-image scan) stay report-only.
PRs report these findings without `--strict` while CI Gate remains separate.
Native SuperCollider tests exercise the render boundary.

Every `docker/*/Dockerfile` must be registered as either a scanned target or
an explicit entry in `UNAVAILABLE_TARGETS`, and repository-owned base images
must carry `@sha256` digest pins (enforced in
`scripts/runtime-image-security.test.js`). The independent Eidoverse parent
image and lock are a reported coverage gap. The dependency-update task
checks the latest default-branch evidence. Missing, scanner-failed,
unavailable or stale evidence is a gap, including a recipe mismatch or an
artifact older than 14 days.

## Release workflow

Follow [the version-bump PR procedure](../VERSIONING.md#creating-a-release).
Release runs on pushes to `main` that change `package.json`, and also supports
manual `workflow_dispatch` recovery when no push run exists or a previous run
has expired. On `push`, it compares the version with the first parent and
finishes immediately when the version is unchanged. On `workflow_dispatch`,
the `version` job fails closed before checkout if `github.ref` is not
`refs/heads/main`, then reads and validates `HEAD:package.json` directly
without requiring a diff against `HEAD^1`. Both triggers share the same
duplicate-release check, CI verification, and tag verification: a rerun or
manual dispatch on an already published version skips publication only when
the existing tag points to the exact commit being run; dispatching an
already published version after unrelated commits have landed on `main` fails
closed in `scripts/verify-release-tag.js`.
`Full CI Gate` mirrors `CI Gate` only when the plan includes full primary
suites, native contracts and hosted full browser coverage.
`scripts/verify-ci-status.js` reuses a successful full check on the pushed
commit or a direct parent whose Git tree equals the pushed tree. Missing,
scoped, failed or unverifiable results trigger complete CI again (including on
`workflow_dispatch` runs for `[skip ci]` commits, since `ci.yml` only skips
`[skip ci]` on `push` events).

The publisher checks the version and 100 KB limit of `.changelog/RELEASE.md`
and uses its first heading for the release title. A missing file falls back
to commit-derived notes. The tag targets the verified commit SHA.
`scripts/verify-release-tag.js` peels an existing annotated tag and requires
it to point to the exact release commit. An invalid target or incomplete
lookup fails publication. The script checks the tag again after publication
and never moves or deletes it.
