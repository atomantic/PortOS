---
name: portos-audit
description: How to run a whole-repository audit in PortOS - read the ledger and open work first, run the audit:* probes, group recent fixes by root cause, trace each area from component to storage and back, verify every claim on main before filing, and check the recurring defect classes and false-positive traps. Invoke when auditing the repo, sweeping for a defect class, or deciding whether a finding is real.
---

# Auditing the repo

Run the steps in order. Each one narrows the work for the next.

1. **Read first.** Read the [audit ledger](../../../docs/internal/AUDIT_LEDGER.md) so declined proposals are not measured again. List open work with `gh issue list --state open` and `gh pr list --state open`. Skip anything already claimed, assigned or in an open PR.
2. **Run the probes.** The first seven run locally with no model or network calls and accept `--json`:
   - `npm run audit:health` checks structure, large files, boot paths, hygiene, bundles and docs.
   - `npm run audit:areas` reports unowned source files per top-level directory against `server/lib/featureAreas.js`.
   - `npm run audit:exports` reports named exports with no importer outside their own test (skipping exports in files changed in the last 7 days; the footer counts what was skipped). For an area under active work pass `--area <id> --skip-days 0`, or most of its files are hidden.
   - `npm run audit:docs-paths` reports missing repo-relative paths and `npm run <script>` references in `docs/**/*.md`, `.agents/skills/**/SKILL.md`, and `AGENTS.md` files.
   - `npm run audit:fixes -- --days 10` ranks fix-heavy areas and recurring file pairs from Git history (a fix is `(unowned)` only when none of its files has an owner).
   - `npm run audit:runs -- --days 7` summarizes completed CoS runs by task type and outcome.
   - `npm run audit:logs -- --days 3` summarizes stderr entries in the PM2 logs of the PortOS processes (`--all-processes` adds other apps) and attributes them to source; `--area <id>` keeps entries attributed to that area's files.
   - `npm run audit:pages -- --with-endpoints` (one browser walk for both reports; plain `npm run audit:pages` and `npm run audit:endpoints` walk twice if run separately) walks the running install's pages and GET endpoints (`--area <id>` walks only that feature area's pages). `audit:pages` groups findings by kind (slow first reads, large DOM, duplicate GETs by endpoint, unnamed controls, console/HTTP errors, and pages that write on load), excludes transport-blocked writes from failures, reports the per-kind request split, and flags requests/page bytes at 1.5x the run median (falling back to absolute limits when fewer than 20 pages are measured). They need a live install and Chrome; see [docs/internal/README.md](../../../docs/internal/README.md).
   - `npm run audit:ci -- [--runs 30] [--since <ISO date or SHA>]` reports recent CI wall time, job-seconds share, queue wait, per-shard server test times and ratio, and the slowest ten server test files from `gh`, headed by the oldest and newest run measured (time and short SHA) (exits 2 without `gh` auth).
   - `npm run audit:ci-outcomes -- --days 7` reports what CI failures turned out to be, the real bugs and the rule or review step each one calls for, and the tests that only needed upkeep ([labels](../../../docs/TESTING_STRATEGY.md#label-each-ci-failure)). It reads GitHub through `gh`.
   - Run the two live audits before starting code-reading lanes and give each lane the flagged pages, oversized-image locators and large responses as starting points.
3. **Group recent fixes by root cause.** Three or more fixes with one cause suggest a structural problem. Check the ledger before proposing a structural change.
4. **Trace each chosen area** from the component to its route, service and storage, then back through the change event that should refresh the view. Most defects sit at one of those seams.
5. **Verify, then file.** Reproduce the claim, or re-read the code on freshly fetched `main`, before filing. File each confirmed finding as you go with [portos-file-issue](../portos-file-issue/SKILL.md). Record each measured-and-declined proposal as a ledger row.

## Recurring defect classes

- Unsaved input with no guard before navigation or replacement.
- A change event that the bridge or page ignores, so the view goes stale.
- A failed attempt that replaces good output.
- Model input cut without a label. Additions must be labeled and the exact sent prompt must be shown ([AI Provider Usage Policy](../../../AGENTS.md#ai-provider-usage-policy)).
- Lists that send whole records where an id or a summary is enough.

## False-positive traps

- Unnamed controls judged by their text content. Read the accessible name in the markup.
- Redacted URLs read as duplicates. Compare the real route or value.
- "Never called" routes added recently. Check the caller allowlist in `server/lib/apiRouteCallerAllowlist.js` and the client wrappers first.
- A timeout seen only under local load. Re-run the test alone before filing, as [portos-file-issue](../portos-file-issue/SKILL.md) describes.
- A slow read seen only during the page walk. `audit:pages` re-reads it alone; it counts only when that solo read is slow too (`slow in walk, fast alone` rows are not defects).

## Before publishing

- Browser findings need reproduction on macOS, the primary target, or shared-code, server, security or data impact ([AGENTS.md](../../../AGENTS.md)).
- Security findings are assessed against the Security Model in [AGENTS.md](../../../AGENTS.md) and [the risk assessment](../../../docs/SECURITY_RISK_ASSESSMENT.md).
- Keep live data, machine identifiers and home paths out of issue bodies and ledger rows. Cite issues, SHAs and repo-relative paths.
- Live records a lane reads stay on the live install, read-only. Keep counts only, and delete any scratch copy of a live record before reporting.
