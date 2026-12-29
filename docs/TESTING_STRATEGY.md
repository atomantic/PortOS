# PortOS Testing & CI Strategy

This document defines PortOS's deliberate testing and CI trade-offs. Automated audits (including `test-quality-coverage` and `infrastructure-environment`) and contributors MUST treat these decisions as binding so demoted or retired checks do not creep back onto pull requests under the guise of improving test coverage.

## Core Principle: Fast PR Gate, Fix Forward on Rare Regressions

PortOS is a single-user local application developed at high merge velocity under GitHub Actions' 20-concurrent-job cap. Empirical CI audits show that saturating the runner pool with slow, low-signal PR jobs turns 3-minute PRs into 25–50 minute queues and creates merge-conflict churn across concurrent branches—costing far more than occasionally fixing a rare edge-case regression forward on `main`.

Accordingly, PortOS optimizes for:

- **Low job count per PR** (targeting 4–7 jobs on ordinary PRs so multiple PRs run concurrently without queueing).
- **A PR check of about two minutes** (lint, build, guards, contracts, the PR's own tests and the tests nearest to the change, on one runner per suite). `main` runs every fast test minutes later, and scheduled and release runs take the heavy or near-zero-failure suites.
- **Fix-forward tolerance** for visual/layout polish, social-card/PDF rendering, dormant features, and rare platform-specific regressions that are easy to notice and fix on `main`.

## CI Tiering

| Tier | Trigger | What Runs | Purpose |
| --- | --- | --- | --- |
| **PR Gate** | `pull_request` (ordinary branches) | `Plan test impact`, combined `Lint & build`, server smoke boot with a sign-in check, the guards and contracts, the tests the pull request adds or changes, and the tests nearest to its sources until each suite's one runner is full (125 server, 125 client and 30 database files). `DB tests` run **only** when direct DB-risk paths (`DB_RISK_RULES`, migrations, `init-db.sql`, `*DB.js`, `*.db.test.js`) change, and then include the schema and migration tests. A change to `ci.yml`, its actions, dependencies or test-runner configuration still runs the full server and client suites, or only one workspace's full suite—plus always-run guards and diff-matched structural tests on the other runner—when the whole change is inside `server/` or `client/`. | Merge feedback in about 2 min without saturating the 20-runner cap. |
| **Post-Merge (`main`)** | `push` to `main` | Every server and client test, the real-Chromium client suites included, + `Lint & build`, plus merged test-memo publication. | The first full run for most changes. Catch what the PR gate leaves out and cross-PR integration issues, and keep the trusted server/client test memos warm without launching 30-job browser/native storms on every merge. |
| **Scheduled & Release** | Twice-daily `schedule` (`05:43`/`17:43 UTC`, which GitHub starts hours late), `workflow_dispatch`, release version-bump PRs, `release.yml` | Complete matrix: both suites, all server `browserSuites.js` Chromium+ffmpeg suites, serial Postgres `DB tests` + live `pg_dump` restore, Windows native contracts, macOS native supervision, Linux/Docker containment live, SuperCollider native (`amd64` + `arm64`), Node minimum compatibility, and strict guard/temp-leak budgets. | Full cross-platform, real-browser, database, and release verification off the PR critical path. |

## Explicit Decisions & Non-Goals (Do Not Re-Add)

1. **No real-Chromium browser suites on ordinary PRs, except those of the page a PR changes.**
   - Server-side real-Chrome+ffmpeg suites (`scripts/lib/browserSuites.js`) run on `schedule`, `workflow_dispatch`, and `release`.
   - Client-side real-Chromium suites (`client/src/**/*.browser.test.js`) run on `main` after each merge. On December 24, 2026 the release was the first run of these suites in 11 hours, and two broken ones held it up. The test memo leaves a median of 3 of the 48 to run after a merge. An edit to widely used client code repeats most of them, which is why the client tests on `main` have three runners. On two, such a run took 4 to 5 minutes longer.
   - A PR runs the client suites it edits, and up to 5 that are named after a client file it changes, belong to a page that uses one, or mount a changed page or page-owned module via `/src/` imports. No other test shows a layout fault. From December 24 to 26, 2026 these suites caught four real ones on `main`, and this rule stops two of the four on the PR. One PR in nine gets such a suite, and its check takes about a minute longer.
   - Do **not** add new real-Chromium browser tests for UI controls, modals, tooltips, social-card/PDF previews, or layout polish when happy-dom or manual fix-forward suffices.
2. **No native/container platform jobs on ordinary PRs.**
   - Windows native contracts, macOS launchd supervision, Linux/Docker containment live, SuperCollider native (`amd64`/`arm64`), and Node minimum compatibility run on `schedule`, `workflow_dispatch`, and `release`.
   - Do **not** select one of these jobs from a diff. A plan starts all of them or none (`native` in `scripts/ci-test-plan.js`).
3. **Direct-path DB gating on PRs, not transitive closure.**
   - Ordinary PRs run `DB tests` only when direct DB-risk paths (`DB_RISK_RULES` or `*.db.test.js`) change—not because a shared server helper sits inside a 3,700-file transitive import graph. They run the schema and migration tests (`DB_SCHEMA_TEST_RE`) and the nearest database tests, at most 30 files, because that suite runs one file at a time. A push to `main` with such a path runs the whole database suite, and `schedule` and `release` always do.
4. **Separate correctness/security guards from stylistic ratchets.**
   - Keep security, host-control, API-route, import-purity, and data-safety guards on PRs (`server/test/guards/runtime`, security/boundary checks in `modules` and `repo`).
   - A guard that `main` enforces runs on the PRs that can break it, so the author fixes it before it turns `main` red. The client a11y and UI guards take 15 s. In their first eight hours off the PR gate they turned `main` red three times, and one of those failed four other pull requests.
   - Do **not** block PRs on organizational ratchets (such as `flatDirectorySprawl`) or on ephemeral CI `test temp leak guard` exits in throwaway containers; enforce those on `schedule` or via `npm run audit:health`.
5. **No re-escalation of ordinary feature PRs or client-only edits to full-repo CI.**
   - No application source runs every test, however many files import it. That includes `client/src/App.jsx`, `server/index.js` and `server/lib/schemaVersions.js`.
   - An unknown, deleted or widely imported file, a wide change and a CI script do not widen it either: they run the tests nearest to them. A file without imports (Python, a shell script, a hook, a template) runs the tests that name it.
   - A manifest, build, lint or test configuration change runs only its own workspace's full suite when the whole pull request is inside that workspace, while still running always-run guards and diff-matched structural tests on the other runner. An edit in `server/lib/` still runs both suites, because the client imports those files.
   - Weekly Dependabot npm updates are grouped per workspace in `.github/dependabot.yml` to avoid repeated back-to-back lockfile cache and test-memo invalidations.
6. **Retire low-value / brittle tests rather than preserving test count.**
   - Deleted brittle browser/render suites (such as social-card preview renders and title-card pixel checks) and untested dormant or low-risk UI polish paths are intentional fix-forward areas. Do **not** file coverage gaps to recreate them or to chase line/file coverage counts.
7. **Where new tests DO belong.**
   - Write fast, public-boundary tests (HTTP routes, service entry points, schema/migration contracts, security/auth boundaries, and fast happy-dom component behavior) that fail on real behavioral or data-loss defects.
   - Keep `scripts/` CI/tooling meta-tests scoped strictly to `scripts/` and `.github/` changes rather than running them on application PRs.
8. **The nearest tests on ordinary PRs, and every other test on `main`.**
   - `scripts/lib/nearestTests.js` ranks them: tests named after a changed source, then the tests that state wording the change removes, then the tests of the pages it belongs to, then those whose mock lacks a name that the change starts to import, then the other tests that import or mock a changed source, then the tests of what imports it. A suite that takes 5 seconds or more joins when it is edited, named after a changed source, or a test of the only page that uses one. Up to 5 more join on each runner because the change is next to them: they import or mock a changed source, or are named after a module that imports one.
   - Until December 26, 2026 the slow suites next to a change waited for `main`. In the two days before, `main` was red 7% of the time, and seven of the failures there were slow suites. This rule stops six of the seven on the pull request that caused them. With the browser suites above, the check of 203 replayed pull requests takes 132 s instead of 126 s (median), and 191 s instead of 170 s for the slowest tenth.
   - Removed wording (`scripts/lib/removedWording.js`) is a message, a label or a reason code that no changed module holds any more. A test can state it from any import distance, and authors no longer run the affected tests before a push. Of the first 262 merges under the light gate, five broke `main` in a way the nearest tests alone let through. Three had removed wording, and one had changed a part of a single page, whose slow tests did not run. The check stops these four now, and takes about 3 s longer (replayed on the same merges). Most pull requests get no further test.
   - No source is exempt, not even one that deletes data. `main` runs both full suites minutes after the merge, automatic updates install only a commit that passed there (`server/services/ciPassedCommit.js`), and no release ships without the complete matrix. Do not add a list of files that get a wider run.
   - The owner's reason (December 2026): a bug that appears on `main` and is fixed quickly costs less than every pull request waiting, because waiting pull requests conflict with each other and keep their agents busy.
   - Replayed on 146 pull requests from December 23, 2026: each fits one runner per suite, where 53 needed four, and the server tests take 25 s instead of 51 s (median). Replayed on 130 failed pull requests from December 2 to 23, the check stops 2.8 a day. The one before it stopped 6.1, and running every test that reaches a changed source stopped 9.4. Of the 13 real bugs, 5 still fail on the pull request, 5 on `main`, and 3 need the complete matrix.

9. **A pull request answers only for its own failures.**
   - A server or client test that also fails on the base commit with the same message does not count against the pull request (`scripts/lib/ownFailures.js`). A red `main` therefore blocks nobody, and only the agent repairing `main` spends time on it.
   - In the first eight hours of the light gate, about 26 of 58 failed pull request runs failed on something `main` had broken, and three agents each wrote a fix for the same broken rule.
   - A test that fails and then passes in a second run in the same job does not count either, on a pull request or on `main`. On `main` it is filed as `Flaky on main: <file>`. A test file that the pull request changes has to pass the first time.
   - A red `main` is reported at its first red run and claimed before every other issue. Fix it, or revert the merge that broke it when the cause is not clear after a few minutes.

## How a Test Earns Its Place

A test is worth its upkeep when it fails on a bug that the author and the reviewer both missed. CI outcomes show which tests do that, so test maintenance starts from them and not from missing coverage.

### Label each CI failure

End the commit that fixes a CI failure with one line per cause. Name a failing test file by its repo-relative path, or the job when no test failed:

```text
CI-Failure: stale-test client/src/pages/Film.test.jsx
```

A failed test job ends its log with this request, because not every agent that fixes a failure opens these docs. From December 24 to 26, 2026, PortOS's own agents labelled 33 of 36 fixes, and two outside agents none of 29.

On `main`, add a line for each failing file, because other pull requests' commits land beside the fix. A failure that passes when the same commit runs it again needs no line. CI files it on `main` as `Flaky on main: <file>`, and the report lists a run that a re-run turned green apart, with its cause unknown. A race in the code does that as well as a flaky test or the runner: of the 14 flaky tests `main` reported from December 2 to 23, 2026, one had found a real race (#23628).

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

A red `main` is expected now and then. Shorten it first: report it sooner, and fix or revert it faster. Move a test back to pull requests only when `npm run audit:ci-outcomes` shows it catching the same class of real bug on `main` more than once in a week, and only while the check still fits one runner per suite. Record any structural CI re-evaluation in [the audit ledger](internal/AUDIT_LEDGER.md).
