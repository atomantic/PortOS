# Local pregate

Every push needs pregate, also after a rebase. It scans the change for hidden
content, checks relative import case and lints the changed files, which takes
seconds however many worktrees share the machine. Where `git config core.hooksPath` prints `.githooks`, the push
runs it. Run `npm run pregate` in a checkout without that hook. Use
`node scripts/pregate.js` directly from a Windows shell if cmd cannot locate the
repository's `exec.cmd` shim.

Hosted checks remain required, and they run the structural guards and the tests.
Run the tests you wrote or changed while you work, then push and open the pull
request. Do not run suites here to get a pull request ready: with many worktrees
on one machine, those runs queue behind each other.
See [GitHub Actions](GITHUB_ACTIONS.md).

## Automatic pre-push hook

`npm run setup` (and `npm run setup:hooks` for existing clones) configures
`core.hooksPath` to `.githooks` and ensures `.githooks/pre-push` is executable
on POSIX hosts. On `git push`, `.githooks/pre-push` resolves the active
checkout or linked worktree root with `git rev-parse --show-toplevel` and runs
`node scripts/pregate.js` directly. Pregate reads the checkout, so the hook runs
it only when a pushed ref is the checked-out commit. A push of only other
branches or tags names them and passes unchecked, and a delete-only push passes.
After a pass, the hook names pushed refs it did not check and says when
uncommitted changes were part of the check. Use `git push --no-verify` for the
standard Git bypass, and `git config --unset core.hooksPath` to remove the hook.

The hook comes from the branch that is checked out, so rebase a linked worktree
made before #25839 before you push from it. If Git answers `this operation must
be run in a work tree` after such a push, the old hook marked the shared
repository bare: run `git config --file <repo>/.git/config core.bare false`, then
`git reset` in that worktree to unstage the deletions it recorded.

## Quick, focused and full runs

| Command | Runs |
| --- | --- |
| `npm run pregate` | Hidden-content scan, relative import case check and lint (Biome, UI copy check on `client/src/**/*.{js,jsx}`, actionlint, shellcheck, ruff) of the committed, staged, unstaged and untracked diff |
| `npm run pregate -- --tests` | The same, plus repository hygiene, structural guards and focused unit tests |
| `node scripts/pregate.js --guards-only` | Early structural checks |
| `node scripts/pregate.js --plan-only` | Show the plan without validating dependencies or executing checks; add `--tests` or `--full` to see theirs |
| `npm run pregate -- --full` | Early checks, then every suite of a scheduled CI run that this machine can run: server, client, smoke, build, browser and database |
| `node scripts/check-import-case.js` | Standalone relative import case check (pass `--base <ref>` and/or `--worktree` to scope to local changes) |
| `node scripts/repo-health-audit.js --section hygiene --fail-on unreferenced` | Standalone repository hygiene check (unreferenced modules, unreadable source and stale declared loads); hosted CI enforces the same check in `Lint & build` |
| `node scripts/run-actionlint.js` | Standalone pinned actionlint pass over `.github/workflows/*.yml` (pass file paths as positional arguments to target specific files) |
| `node scripts/check-ui-copy.js` | Standalone UI copy check over `client/src/**/*.{js,jsx}` (pass file paths as positional arguments to target specific files) |
| `node scripts/run-shellcheck.js` | Standalone shellcheck pass over all tracked POSIX `sh` and `bash` scripts and composite action `run:` blocks (`.github/actions/*/action.yml`) |
| `node scripts/run-ruff.js` | Standalone pinned ruff (`E9`, `F`) pass over all tracked Python scripts |

The repository hygiene stage fails on unreferenced modules, unreadable source and stale declared loads. Hosted CI enforces the same check in `Lint & build` on every `push` to `main`, every scheduled or release run, and every PR whose diff affects scanned workspaces. A focused run skips it when every changed file is outside `server/`, `client/`, `scripts/`, `autofixer/`, `browser/` and `lib/` (or is a generated snapshot); `--full` always runs it. On macOS it takes the shared slot described below.

The focused plan (`--tests`) selects changed suites, sibling tests, suites that state
wording the change removes, bounded selectors within two static, dynamic or mock import
hops, and suites that name changed non-module inputs. Changes to sources listed in the schema parity fixture, the
schema implementation directory, or the parity fixture directory select the
schema parity suite outside the related-suite caps. Changed files known only by
name (Python under `scripts/` or `server/`, shell, PowerShell and cmd scripts
outside `docker/` and `scripts/ci-*.sh`, `.githooks/` and `.env.example`) use
the hosted basename lookup against tracked and newly added local tests. One that
no test names selects none. Pregate reports remaining coverage for hosted CI. On
macOS, a change to the native supervision sources also runs the real launchd probe
and all native supervision tests without memo reuse; elsewhere pregate reports that a
Mac is required. When a related-suite cap drops suites, the
ones kept are ranked by likelihood of breaking: first suites that factory-mock a
module the changed source imports, then suites in its directory, then the rest.
The skipped line names the `vitest related --run` command that runs the
dropped suites. When the caps would leave 30 or fewer suites unrun in total,
they all run instead of being reported. A client module that reaches six or
fewer pages (directly or through other modules) also selects those pages' own
`<Page>.*test.*` suites; one more widely shared than that selects none. One that
only a single page uses also selects that page's slow suites. Up to five other slow
suites of each workspace run when they name a changed module, or are named after a
module that does.

Client real-Chromium suites (`client/**/*.browser.test.js`) are reported apart
from the cross-workspace browser suites. An edited one runs in its own stage, or
is reported with the reason when Chrome is missing or `--skip-browser` is set.
One that shares a changed source's stem, or belongs to a reached page, is listed
as not run with the `vitest run` command for it; the pull request check runs up to
five of these. `--plan-only` prints the suites
each test stage selects under that stage. Exercise the changed behavior at its public
boundary when the selector has no matching test. The [test memo](TEST_MEMO.md)
can reuse verified file passes.

Full mode selects every suite, whatever the diff. It uses CI's job environment and
runs the unit shards one after another.
The browser stage uses the smoke profile and requires its local prerequisites.
The DB stage runs last and alone against `portos_test`. CI-only native checks,
missing prerequisites and explicit `--skip-db`, `--skip-browser`,
`--skip-build` and `--skip-smoke` are reported as skipped.

### shellcheck version drift

Hosted CI and a local install can run different shellcheck releases, so a
finding may appear in only one of them. `SHELLCHECK_HOSTED_VERSION` in
`scripts/lib/shellcheck.js` declares the version hosted CI last used. When the
version that runs differs, or cannot be read, `scripts/run-shellcheck.js` prints
one `Note:` line naming both. The note never changes the exit code or hides a
finding.

The note in a hosted CI log means the runner image moved: set the constant to the
version it names. PortOS reports drift instead of pinning a downloaded release
because a pin would add a download to CI and still leave local installs different.

### Pinned ruff for Python checks

CI and pregate share the pinned `RUFF_VERSION` in `scripts/lib/ruff.js` and the
`E9` (syntax) + `F` (Pyflakes) ruleset in `ruff.toml`. Install the exact pinned
release on `PATH` (for example `pipx install ruff==<version>`) or point
`RUFF_BIN` at it so local pregate runs `node scripts/run-ruff.js` with full CI
parity. When the pinned binary is absent locally, pregate lists `ruff` in
uncovered suites and hosted CI still enforces it. `run-ruff.js` passes
`--no-cache` so no `.ruff_cache` directory is written to the working tree.

### Pinned actionlint for workflow checks

CI and pregate share the pinned `ACTIONLINT_VERSION` in
`scripts/lib/actionlint.js`. Install the exact pinned `rhysd/actionlint` release
on `PATH` or point `ACTIONLINT_BIN` at it, and ensure `shellcheck` is on `PATH`
(actionlint runs its shell checks through `shellcheck` and silently skips them
without it), so local pregate runs `node scripts/run-actionlint.js` with full CI
parity. When the pinned binary or `shellcheck` is absent locally, pregate lists
`actionlint` in uncovered suites and hosted CI still enforces it.

## Dependencies and working-tree stability

Pregate checks both installed workspaces, `client` and `server`, against their
lockfiles before lint and tests. A linked worktree can continue with a warning
for version-only drift when its branch and working tree leave manifests and lockfiles untouched.
Dependency edits with drift, drift in an owned install, and missing or unreadable
evidence stop `--tests`, `--guards-only` and `--full`. The default run then only
scans and leaves lint to hosted CI, so a push never waits for an install. Pregate can link a missing worktree dependency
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

The default `npm run pregate`, which the push hook runs, never takes the shared
slot and never waits for it. With `--tests`, `--full` or `--guards-only`, linked
worktrees sharing a Git repository queue the filesystem-heavy repository and
runtime aggregate guards for one shared test slot. With `--tests` and `--full`,
the repository hygiene scan takes the same slot. One stage runs whichever of the two guards the plan selected, each once;
a plan that selects neither adds no stage. Each gate runs the rest of its
selected tests after that stage, using the existing per-workspace worker cap,
so ordinary suites from different gates can still overlap. The digest search
uses four Git threads while its guard owns the slot. Planning, scans and other test stages
can run in parallel. A standalone server test run uses its own worker cap and
can still run alongside the gate. Pregate prints time spent waiting for the
slot. Queued gates can be interrupted independently of the running gate. The
empty lock file in Git's common directory remains in place so all waiters use
the same inode. The operating system releases the lock when its owners exit.

Waiting gates get the slot in the order they arrived. A gate that cannot take it
at once creates a ticket beside the lock file and holds a lock on it; only the
oldest live ticket tries the slot, and a gate that arrives while others are
queued joins behind them even if the slot is momentarily free. A waiting gate
prints its place in the queue at the start, and again when it changes, at most
once a minute. A ticket left by a killed gate is unlocked and the next waiter
removes it. A suspended gate (for example Ctrl-Z) keeps its place, so resume or
kill it. No time limit skips the queue. A checkout from before the queue has no
tickets and can still take the slot ahead of it.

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
`--changed`, `-t`, `--project`, or an unsharded runner `files` plan), watch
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
