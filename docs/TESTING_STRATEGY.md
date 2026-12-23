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
| **PR Gate** | `pull_request` (ordinary branches) | `Plan test impact`, combined `Lint & build`, server smoke boot, the guards and contracts, and the tests the pull request adds or changes. Every test that reaches a changed source runs **only** for sources whose damage a later fix cannot undo (`IRREVERSIBLE_RULES`), and `DB tests` **only** when direct DB-risk paths (`DB_RISK_RULES`, migrations, `init-db.sql`, `*DB.js`, `*.db.test.js`) change. Workflow, dependency and test-runner changes still run the full server and client suites. | Fast merge feedback (~2–4 min) without saturating the 20-runner cap. |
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
   - Colocated test files do not count toward `MAX_CHANGED_CODE_FILES`, and `client/src/App.jsx` or client-only manifest changes scope to the client workspace rather than triggering server/DB/browser/native jobs.
   - Weekly Dependabot npm updates are grouped per workspace in `.github/dependabot.yml` to avoid repeated back-to-back lockfile cache and test-memo invalidations.
6. **Retire low-value / brittle tests rather than preserving test count.**
   - Deleted brittle browser/render suites (such as social-card preview renders and title-card pixel checks) and untested dormant or low-risk UI polish paths are intentional fix-forward areas. Do **not** file coverage gaps to recreate them or to chase line/file coverage counts.
7. **Where new tests DO belong.**
   - Write fast, public-boundary tests (HTTP routes, service entry points, schema/migration contracts, security/auth boundaries, and fast happy-dom component behavior) that fail on real behavioral or data-loss defects.
   - Keep `scripts/` CI/tooling meta-tests scoped strictly to `scripts/` and `.github/` changes rather than running them on application PRs.
8. **No tests that only reach a changed source on ordinary PRs.**
   - Replayed on 130 failed pull requests from December 2 to 23, 2026, this rule stops 6.0 pull requests a day; running every test that reaches a changed source stopped 9.4. Of the 13 real bugs, 7 still fail on the pull request, 3 need the complete matrix either way, and 3 now fail on `main`. None of those 3 could lose data.
   - `main` runs them minutes after the merge, and no release ships without the complete matrix. Local `npm run pregate` still runs the sibling tests and the tests within two imports before each push.
   - `IRREVERSIBLE_RULES` in `scripts/lib/ciPlanRiskRules.js` lists the exceptions: migrations, seeds and database schema; backup, restore, deletion and the shared file writers; the updater; sign-in, host control, secrets and the screening of public content; sync with other installs; and posts, messages, approvals and spending in the owner's name. Add a path only when a bug there leaves damage that a later commit cannot repair, not because its tests failed on `main`.

## Re-evaluating These Decisions

Revisit an exclusion only if a specific regression class recurs on `main` and causes real user disruption or data loss that outweighs the measured PR queue cost. Record any structural CI re-evaluation in [the audit ledger](internal/AUDIT_LEDGER.md).
