# PortOS Testing & CI Strategy

This document defines PortOS's deliberate testing and CI trade-offs. Automated audits (including `test-quality-coverage` and `infrastructure-environment`) and contributors MUST treat these decisions as binding so demoted or retired checks do not creep back onto pull requests under the guise of improving test coverage.

## Core Principle: Fast PR Gate, Fix Forward on Rare Regressions

PortOS is a single-user local application developed at high merge velocity under GitHub Actions' 20-concurrent-job cap. Empirical CI audits show that saturating the runner pool with slow, low-signal PR jobs turns 3-minute PRs into 25–50 minute queues and creates merge-conflict churn across concurrent branches—costing far more than occasionally fixing a rare edge-case regression forward on `main`.

Accordingly, PortOS optimizes for:

- **Low job count per PR** (targeting 4–7 jobs on ordinary PRs so multiple PRs run concurrently without queueing).
- **High signal-to-cost ratio on the PR gate** (keep lint, build, guards, contracts, the PR's own tests, and every test around data, security, updates and actions in the owner's name; leave the other fast tests to `main`, and move heavy or near-zero-failure suites to scheduled/release verification).
- **Fix-forward tolerance** for visual/layout polish, social-card/PDF rendering, dormant features, and rare platform-specific regressions that are easy to notice and fix on `main`.

## CI Tiering

| Tier | Trigger | What Runs | Purpose |
| --- | --- | --- | --- |
| **PR Gate** | `pull_request` (ordinary branches) | `Plan test impact`, combined `Lint & build`, server smoke boot with a sign-in check, the guards and contracts, and the tests the pull request adds or changes. Every test that reaches a changed source runs **only** for sources whose damage a later fix cannot undo (`IRREVERSIBLE_RULES` and `DELETION_RE`), and `DB tests` **only** when direct DB-risk paths (`DB_RISK_RULES`, migrations, `init-db.sql`, `*DB.js`, `*.db.test.js`) change. Workflow, dependency and test-runner changes still run the full server and client suites, or only one of them when the whole change is inside `server/` or `client/`. | Fast merge feedback (~2–4 min) without saturating the 20-runner cap. |
| **Post-Merge (`main`)** | `push` to `main` | Full primary `Server tests` + `Client tests` + `Lint & build`, plus merged test-memo publication. | The first full run for most changes. Catch what the PR gate leaves out and cross-PR integration issues, and keep the trusted server/client test memos warm without launching 30-job browser/native storms on every merge. |
| **Scheduled & Release** | Twice-daily `schedule` (`09:17`/`21:17 UTC`), `workflow_dispatch`, release version-bump PRs, `release.yml` | Complete matrix: all server `browserSuites.js` Chromium+ffmpeg suites, client `*.browser.test.js` suites, serial Postgres `DB tests` + live `pg_dump` restore, Windows native contracts, macOS native supervision, Linux/Docker containment live, SuperCollider native (`amd64` + `arm64`), Node minimum compatibility, and strict guard/temp-leak budgets. | Full cross-platform, real-browser, database, and release verification off the PR critical path. |

## Explicit Decisions & Non-Goals (Do Not Re-Add)

1. **No real-Chromium browser suites on ordinary PRs.**
   - Both server-side real-Chrome+ffmpeg suites (`scripts/lib/browserSuites.js`) and client-side real-Chromium suites (`client/src/**/*.browser.test.js`) run on `schedule`, `workflow_dispatch`, and `release`—not on ordinary PRs.
   - Do **not** add new real-Chromium browser tests for UI controls, modals, tooltips, social-card/PDF previews, or layout polish when happy-dom or manual fix-forward suffices.
2. **No native/container platform jobs on ordinary PRs.**
   - Windows native contracts, macOS launchd supervision, Linux/Docker containment live, SuperCollider native (`amd64`/`arm64`), and Node minimum compatibility run on `schedule`, `workflow_dispatch`, and `release`.
   - Do **not** couple containment or live-runtime job selection to shared Vitest harness files (`server/vitest.setup.js`, `scripts/vitestCiPool.js`) that cause unrelated PRs to trigger container builds.
3. **Direct-path DB gating on PRs, not transitive closure.**
   - Ordinary PRs run `DB tests` only when direct DB-risk paths (`DB_RISK_RULES`, `dbLiveRestoreInputs`, or `*.db.test.js`) change—not because a shared server helper sits inside a 3,700-file transitive import graph. Full DB verification runs on `schedule` and `release`.
4. **Separate correctness/security guards from stylistic ratchets.**
   - Keep security, host-control, API-route, import-purity, and data-safety guards on PRs (`server/test/guards/runtime`, security/boundary checks in `modules` and `repo`).
   - Do **not** block PRs on stylistic/organizational ratchets (such as `flatDirectorySprawl` or class-string UI/a11y conventions) or on ephemeral CI `test temp leak guard` exits in throwaway containers; enforce those on `schedule` or via `npm run audit:health`.
5. **No re-escalation of ordinary feature PRs or client-only edits to full-repo CI.**
   - Colocated test files do not count toward `MAX_CHANGED_CODE_FILES`, and no application source runs every test, however many files import it. That includes `client/src/App.jsx`, `server/index.js` and `server/lib/schemaVersions.js`.
   - A file known only by name (Python under `scripts/` or `server/`, a `.sh`, `.ps1` or `.cmd` script, a `.githooks/` file, `.env.example`) runs the tests that name it, and the full suite only when none does. Gate-tooling suites do not count, because they name paths as planner fixtures. `docker/` and `scripts/ci-*.sh` are not covered by this rule.
   - A manifest, build, lint or test configuration change runs only its own workspace's suite when the whole pull request is inside that workspace. An edit in `server/lib/` still runs both suites, because the client imports those files.
   - Weekly Dependabot npm updates are grouped per workspace in `.github/dependabot.yml` to avoid repeated back-to-back lockfile cache and test-memo invalidations.
6. **Retire low-value / brittle tests rather than preserving test count.**
   - Deleted brittle browser/render suites (such as social-card preview renders and title-card pixel checks) and untested dormant or low-risk UI polish paths are intentional fix-forward areas. Do **not** file coverage gaps to recreate them or to chase line/file coverage counts.
7. **Where new tests DO belong.**
   - Write fast, public-boundary tests (HTTP routes, service entry points, schema/migration contracts, security/auth boundaries, and fast happy-dom component behavior) that fail on real behavioral or data-loss defects.
   - Keep `scripts/` CI/tooling meta-tests scoped strictly to `scripts/` and `.github/` changes rather than running them on application PRs.
8. **No tests that only reach a changed source on ordinary PRs.**
   - Replayed on 130 failed pull requests from December 2 to 23, 2026, this rule stops 6.1 pull requests a day; running every test that reaches a changed source stopped 9.4. Of the 13 real bugs, 7 still fail on the pull request, 3 need the complete matrix either way, and 3 now fail on `main`. None of those 3 could lose data.
   - The cost: a pull request that one of these tests stopped was green again in 9 minutes (median), and a red `main` takes about 30.
   - `main` runs them minutes after the merge, and no release ships without the complete matrix. Local `npm run pregate` still runs the sibling tests and the tests within two imports before each push.
   - The exceptions are in `scripts/lib/ciPlanRiskRules.js`. `DELETION_RE` searches each changed server source for code that deletes files, rows or git work. It is a heuristic: it misses a deletion behind a helper with another name, so widen it when `main` shows one. `IRREVERSIBLE_RULES` lists the rest: git worktrees, which can hold unmerged work; migrations, seeds and database schema; backup, restore and the shared file writers; the updater; sign-in, host control, secrets and the screening of public content; sync with other installs; and posts, messages, approvals and spending in the owner's name. Add a path only when a bug there leaves damage that a later commit cannot repair, not because its tests failed on `main`.

## How a Test Earns Its Place

A test is worth its upkeep when it fails on a bug that the author and the reviewer both missed. CI outcomes show which tests do that, so test maintenance starts from them and not from missing coverage.

### Label each CI failure

End the commit that fixes a CI failure with one line per cause. Name a failing test file by its repo-relative path, or the job when no test failed:

```text
CI-Failure: stale-test client/src/pages/Film.test.jsx
```

On `main`, add a line for each failing file, because other pull requests' commits land beside the fix. A failure that passes on a re-run of the same commit needs no line. The report lists it apart with its cause unknown, because a race in the code does that as well as a flaky test or the runner: of the 14 flaky tests `main` reported from December 2 to 23, 2026, one had found a real race (#23628).

| Label | What the failure was | What follows |
| --- | --- | --- |
| `bug-run` | A real bug that only running the code shows | Keep the test, in the cheapest stage that catches the bug |
| `bug-review` | A real bug a review step would have caught | Add the step to the review instructions |
| `bug-code` | A real bug a coding rule would have prevented | Add the rule or lint check |
| `stale-test` | The test followed an intended change | Check the outcome instead. The second time, delete the test |
| `bad-test` | The test was wrong or flaky | Fix it. The second time, delete it |
| `rule` | Upkeep of a guard, registry or style limit | Generate the list from the code, or take the rule off pull requests |
| `from-main` | The failure was already on `main` | Nothing on this branch |
| `runner` | The runner or network failed | Nothing |

`npm run audit:ci-outcomes -- --days 7` reads the failed runs, their fixes and these lines from GitHub and stores nothing. It counts each label by stage, lists the real bugs with the next step, and lists the tests that needed upkeep twice and caught nothing. Without a label it infers only what the fix settles, such as upkeep when only tests changed, and leaves every other failure unlabelled.

- A new review step or coding rule replaces a test only after a reviewer who cannot see the test catches the same bug three times out of three.
- Tests of published contracts, migrations, security and data safety stay, whatever their upkeep. Generate the lists and digests they pin.
- A test that never fails tells the report nothing. Break the behavior it protects on purpose: if the test stays green, rewrite or delete it.

### Write tests that outlive intended changes

Of 130 CI failures traced from December 2 to 23, 2026, 13 were real bugs and 99 were upkeep. The rest were inherited from `main`, broken rules that a guard caught, runner trouble or untraced. What the failing test pinned decided which:

| What the test pinned | Upkeep | Real bugs | Write it like this |
| --- | --- | --- | --- |
| Rules, registries and style limits | 22 | 0, plus 3 broken rules | Generate the list from the code. Run style limits on the schedule |
| Button text, roles and page steps | 17 | 3 | Check the result of the action, and reach it through one shared page helper |
| Clocks, waits and races | 14 | 0 | Fake the clock, and wait for the result a person would see |
| Digests, whole lists and whole objects | 11 | 4 | Keep them for published contracts, migrations and seeds. Elsewhere check only the entries that matter |
| The pull request's own new test | 11 | 0 | Run it under CI's conditions before pushing: shell, temp folders, media tools |
| Mocks missing something new | 9 | 0 | Build the mock from the real module, or use the real service |
| Behavior that changed on purpose | 8 | 0 | The right kind of test. This is its expected cost |
| Internal calls, file calls and source text | 7 | 0 | Check the outcome, or turn the rule into a guard |
| Rendered layout, database schema, build and lint | 0 | 6 | Keep |

## Re-evaluating These Decisions

Revisit an exclusion only if a specific regression class recurs on `main` and causes real user disruption or data loss that outweighs the measured PR queue cost. Move the tests that caught it back to pull requests when, for a week, `npm run audit:ci-outcomes` shows more than one real bug a day past the pull request stage or `main` red more than 10% of the time. Record any structural CI re-evaluation in [the audit ledger](internal/AUDIT_LEDGER.md).
