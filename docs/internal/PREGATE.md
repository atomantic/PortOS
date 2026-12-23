# Local pregate

Run `npm run pregate` before every push and again after rebasing. Use
`node scripts/pregate.js` directly from a Windows shell if cmd cannot locate
the repository's `exec.cmd` shim. Hosted checks remain required.
See [GitHub Actions](GITHUB_ACTIONS.md).

## Automatic pre-push hook

`npm run setup` (and `npm run setup:hooks` for existing clones) configures
`core.hooksPath` to `.githooks` and ensures `.githooks/pre-push` is executable
on POSIX hosts. On `git push`, `.githooks/pre-push` resolves the active
checkout or linked worktree root with `git rev-parse --show-toplevel` and runs
`node scripts/pregate.js` directly. Delete-only pushes (all-zero local object
names) skip pregate and exit 0. Use `git push --no-verify` for the standard
Git bypass.

## Focused and full runs

| Command | Runs |
| --- | --- |
| `npm run pregate` | Hidden-content scan, repository hygiene, structural guards, lint (Biome, actionlint, shellcheck) and focused unit tests from the committed, staged, unstaged and untracked diff |
| `node scripts/pregate.js --guards-only` | Early structural checks |
| `node scripts/pregate.js --plan-only` | Show the plan without validating dependencies or executing checks |
| `npm run pregate -- --full` | Early checks and CI's planned server, client, smoke, build, browser and database stages locally |
| `node scripts/run-shellcheck.js` | Standalone shellcheck pass over all tracked POSIX `sh` and `bash` scripts |

### shellcheck version drift

The version hosted CI last used is declared once, as `SHELLCHECK_HOSTED_VERSION`
in `scripts/lib/shellcheck.js` (currently `0.11.0`, the runner image's
shellcheck). When the local shellcheck (Homebrew tracks new releases, the
runner does not) differs, `scripts/run-shellcheck.js` prints one `Note:` line
on stdout naming both versions. The same note appears in hosted CI if the
runner image moves. An absent or unparseable version is reported as unknown,
never as a match. The note never changes the exit code, suppresses a finding
or excludes anything: a finding may appear in only one of the two versions.
Pregate passes the version it already probed to the launcher, so the note
appears on the pregate path too without a second probe.

To update after the runner image moves, change the constant to the new version
and re-run `node scripts/run-shellcheck.js` on the tree. Option 1 (state the
version and report drift) was chosen over pinning a downloaded shellcheck
release because it adds no download, checksum or cache step to CI, keeps every
check on both sides, and still makes the mismatch visible where it appears.

The repository hygiene stage fails on unreferenced modules, unreadable source and stale declared loads. A focused run skips it when every changed file is outside `server/`, `client/src/`, `scripts/`, `autofixer/`, `browser/` and `lib/` or is a test that still exists; `--full` always runs it. On macOS it takes the shared slot described below.

The focused plan selects changed suites, sibling tests, bounded selectors
within two static, dynamic or mock import hops, and suites that name changed
non-module inputs. Changes to sources listed in the schema parity fixture, the
schema implementation directory, or the parity fixture directory select the
schema parity suite outside the related-suite caps. Changed Python scripts use
the hosted basename lookup against tracked and newly added local tests. Scripts
without a runnable contract keep the conservative plan. Pregate reports
remaining coverage for hosted CI. On macOS, when the native supervision diff
is selected, pregate also runs the real launchd probe and all native supervision
tests without memo reuse; elsewhere it reports that a Mac is required. When a related-suite cap drops suites, the
ones kept are ranked by likelihood of breaking: first suites that factory-mock a
module the changed source imports, then suites in its directory, then the rest.
The skipped line names the `vitest related --run` command that runs the
dropped suites. When the caps would leave 30 or fewer suites unrun in total,
they all run instead of being reported. A client change that reaches six or
fewer pages (directly or through other modules) also selects those pages' own
`<Page>.*test.*` suites; a module more widely shared than that selects none.

Client real-Chromium suites (`client/**/*.browser.test.js`) are reported apart
from the cross-workspace browser suites. An edited one runs in its own stage, or
is reported with the reason when Chrome is missing or `--skip-browser` is set.
One that shares a changed source's stem, or belongs to a reached page, is listed
as not run with the `vitest run` command for it. `--plan-only` prints the suites
each test stage selects under that stage. Exercise the changed behavior at its public
boundary when the selector has no matching test. The [test memo](TEST_MEMO.md)
can reuse verified file passes.

Full mode uses CI's job environment and unit shard partition sequentially.
The browser stage uses the smoke profile and requires its local prerequisites.
The DB stage runs last and alone against `portos_test`. CI-only native checks,
missing prerequisites and explicit `--skip-db`, `--skip-browser`,
`--skip-build` and `--skip-smoke` are reported as skipped.

## Dependencies and working-tree stability

Pregate checks all three installed workspaces against their lockfiles before
lint and tests. A linked worktree can continue with a warning for version-only
drift when its branch and working tree leave manifests and lockfiles untouched.
Dependency edits with drift, drift in an owned install, and missing or unreadable
evidence stop validation. Pregate can link a missing worktree dependency
tree from the primary checkout. Install development dependencies in the
owning workspace or in a separate clone. Never run npm install or npm ci
through a linked dependency tree.

Pregate prints the base and HEAD, the tree being validated, the stages and
any skipped coverage. It fails validation if the working-tree snapshots before
and after the run differ. When both snapshots are available, pregate lists up
to 20 changed repository-relative paths with Git status letters and counts
any remaining paths. The scheduled Linux server job
enforces the [4-second per-guard budget](GITHUB_ACTIONS.md#guard-selection-and-registration).
Dispatch that job with
`gh workflow run ci.yml --ref <branch> -f enforce_guard_budget=true`.

## Concurrent pregates on macOS

In ordinary local pregate, linked worktrees sharing a Git repository queue
the filesystem-heavy repository and runtime aggregate guards for one shared
test slot, and the repository hygiene scan takes the same slot. One stage runs whichever of the two guards the plan selected, each once;
a plan that selects neither adds no stage. Each gate runs the rest of its
selected tests after that stage, using the existing per-workspace worker cap,
so ordinary suites from different gates can still overlap. The digest search
uses four Git threads while its guard owns the slot. Planning, scans and other test stages
can run in parallel. A standalone server test run uses its own worker cap and
can still run alongside the gate. Pregate prints time spent waiting for the
slot. Queued gates can be interrupted independently of the running gate. The
empty lock file in Git's common directory remains in place so all waiters use
the same inode. The operating system releases the lock when its owners exit.

## Shared local test slots

Every unfiltered local Vitest run (including a standalone `npm test` or a
full-suite runner invocation) first takes one of `max(1, floor(cpus / 4))`
admission slots, `portos-test-slot-<i>.lock` in `/tmp/portos-test-slots-<uid>`, so
every checkout and worktree on the machine shares them (a fixed path, because
the setup file's import closure may read no run-time-built path). It is acquired in
`scripts/vitestTempRootSetup.js` through `scripts/lib/localTestAdmission.js`
with macOS `lockf` on an inherited descriptor: the kernel frees the slot when
its holder exits or is killed, so a crashed run never holds one. A waiting run
prints how long it waited. The wait is bounded (45 minutes, override with
`PORTOS_TEST_SLOT_WAIT_MS`); afterwards the run proceeds unqueued with a
warning. Hosted CI (`CI` set), focused runs (file filters, `related`,
`--changed`, `-t`, `--project`, or unsharded runner `files` and `related` modes), watch
mode, nested runs started by any local run (it marks its descendants whether or not it took a slot) and hosts without `lockf` never queue.
Full-suite and sharded runner passes still queue when the launcher narrows the
file list. File-scoped structural guard stages use the repository guard slot
described above when their selection calls for it.
Pregate runs its stages one after another, so a gate holds at most one test slot
at a time and cannot deadlock on its own stages.

## Interrupting pregate

On POSIX, Ctrl-C or SIGTERM reaches the active stage's process group.
Pregate gives it five seconds, then terminates and verifies the remaining
children before reporting the interruption and exiting with the signal status.
It also checks for children after each completed stage. In Windows shells with
`NoDefaultCurrentDirectoryInExePath=1`, use the direct Node command above.

The test launcher separately verifies settlement of its owned workers.
An unknown settlement fails the run and retains its temporary root for
later cleanup. In hosted CI, bounded process categories can be recorded
in `processes.json` via `PORTOS_TEST_PROCESS_DIAGNOSTICS_PATH`.
