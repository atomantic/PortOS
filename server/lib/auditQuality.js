/**
 * Audit quality helpers: category discovery strategies, slice assessment prompt, v1/v2 report
 * parsing, the severity-derived score, and newest-qualifying-run aggregation.
 */

import { z } from './schema/index.js';
import { createHash } from 'node:crypto';
import { CONSOLIDATED_AUDIT_DOMAINS, MAX_AUDIT_SLICE_CHARS, POLISH_AUDIT_KEY, QUALITY_CLEAN_SCORE, QUALITY_HEALTHY_THRESHOLD, QUALITY_SCORE_BANDS, auditDomainFor, isPriorityExemptAuditType, scoreForWorstSeverity } from './auditDomains.js';
import { AUDIT_DEFINITIONS, isAuditTaskType, normalizeAuditTaskType } from './auditCatalog.js';
import { safeJSONParse } from './jsonIo.js';

const REPORT_PREFIX = 'QUALITY_AUDIT_JSON: ';
const SLICE_PREFIX = 'AUDIT_SLICE: ';
export const MAX_SLICE_CHARS = MAX_AUDIT_SLICE_CHARS;
const BROAD_COVERAGE_MIN_RATIO = 0.95;
const broadCoverageMinPercent = BROAD_COVERAGE_MIN_RATIO * 100;

// Each lens must explain how to find candidates before choosing a slice.
const profileDiscovery = Object.freeze({
  security: 'Inventory trust boundaries, credential handling, process execution and input-to-sink paths; rank reachable exploit impact under the documented trust model.',
  'code-quality': 'Inventory source directories and convention violations; search brittle conditions, duplicated policy and magic values, ranking demonstrated defects and recurring maintenance cost.',
  'test-coverage': 'Read any repository testing strategy doc first (docs/TESTING_STRATEGY.md, TESTING_STRATEGY.md, CONTRIBUTING.md, AGENTS.md) to respect deliberate fix-forward exclusions and CI tiering; when the repository reports CI outcomes (for example npm run audit:ci-outcomes), rank its repeat-upkeep tests and the rules its caught bugs call for first; then map in-scope public routes, workflows and destructive actions to integration tests; rank untested high-impact outcomes, not uncovered line counts.',
  performance: 'Inventory hot routes, loops, queries and large payloads; use existing profiling or bounded measurements to rank latency, memory and repeated work.',
  accessibility: 'Inventory shared controls and screens; scan semantic roles, labels, focus and contrast, then verify the most reused controls and critical keyboard journeys.',
  documentation: 'Compare setup, upgrade and public API documentation against scripts and implementations; rank instructions that break installation or cause data loss first.',
  'app-bugs': 'Inventory server routes, background and scheduled jobs, imports and syncs; trace each against what its callers, docs and tests promise, ranking wrong results and silent no-ops on primary workflows and races a user or job of this app can trigger first.',
  'ui-bugs': 'Inventory routes and shared components; trace primary actions, loading/error/empty states and navigation, then reproduce the highest-reach broken workflows.',
  'mobile-responsive': 'Scan all layouts for fixed widths, grids, overflow and touch targets; test the most reused layouts and primary journeys at narrow widths.',
  'error-handling': 'Inventory external I/O and failure boundaries; search swallowed rejections and missing recovery, ranking data loss and stranded user operations first.',
  typing: 'Inventory unsafe casts, any, nullable values and external schemas; rank mismatches at public and persistence boundaries by reachable failure.',
  'console-errors': 'Inventory startup and critical routes, inspect available browser/server diagnostics, then reproduce recurring errors with the widest user impact.',
  design: 'Inventory rendered screens, shared media and controls, polished states and authored theme standards; rank observed composition defects, then rotate a bounded screenshot sample using recent audit slices.',
  ux: 'Inventory primary user goals and route flows; rank blocked task completion, onboarding friction, navigation dead ends and missing recovery, then walk the worst journeys.',
  'data-safety': 'Inventory destructive writes, migrations, backup/restore and cross-version payloads; rank irreversible data loss and incompatible upgrades first.',
  simplify: 'Scan source exports, callers and repeated blocks across the repository; rank proven dead subsystems and duplicated behavior by maintenance cost and drift.',
  'over-engineering': 'Inventory validation, recovery, archive, ledger, retry and verification layers, CI stages and local gates, and the docs that mandate them; for each, name the failure it demonstrably prevented (history, tests, incidents) and measure its time or maintenance cost. Rank by cost with no demonstrated harm.',
  'module-hygiene': 'Inventory module sizes, imports, responsibilities and catalogs across source roots; inspect the largest responsibility tangles and most reused missing abstractions.',
  'api-contract': 'Inventory all routes, schemas and clients; compare request/response and version contracts, prioritizing destructive writes and widely consumed APIs.',
  'ui-lifecycle': 'Identify the UI runtime, then scan resource lifetimes, subscriptions, async state updates and shared state across views; rank resource leaks, stale writes and corrupted user state.',
  observability: 'Inventory critical workflows and their failure/status signals; rank invisible data loss, silent failures and operations that cannot be diagnosed.',
  copy: 'Inventory shared messages, destructive confirmations, setup and empty/error screens; rank wording that causes wrong actions or prevents task completion.',
  'better-complexity': 'If the target repository has server/scripts/complexity-report.js, run npm run quality:complexity from its root and use its bounded source and test shortlists for investigation. Report its classic cyclomatic complexity counts as measured, including optional chains and default arguments; record scan failures and separately analyze first-party languages the report does not cover. If the command is absent or fails, use another language-aware complexity analyzer or repository-wide branching searches to shortlist functions and count decision points manually. Include the top measured functions and counts in the run narrative, not QUALITY_AUDIT_JSON; file length is only a discovery hint. A high count alone is not a finding.',
  'better-cognitive-load': 'Scan deeply nested control flow, boolean flags, mixed abstraction levels and misleading names across source roots; rank reader cost in critical, widely used workflows.',
  'better-structural-drift': 'Inventory generators, duplicated registries and derived artifacts; inspect independently edited sources of truth and position-keyed records, ranking demonstrated drift and merge churn.',
  'better-runtime-safety': 'Scan asynchronous callbacks, resource cleanup, nullable access and process lifecycles across source roots; rank reachable crashes, corrupted state and leaked resources.',
  'better-dependency-freedom': 'Inventory manifests and actual imports across packages; rank dependency cost, advisory exposure and removable surface against the complexity of a concrete replacement.',
  'better-test-quality': 'Respect any documented repository testing strategy before proposing new tests or stricter gates; inventory suites and public boundaries; search assertion-free tests, overmocking, tautologies and redundant or slow low-signal cases, prioritizing suites that falsely protect critical behavior.',
  'better-dev-environment': 'Diff host state around one bounded run of the dev commands (see the mission), then inventory the fixture, spawn, watcher and cache sites behind each change; rank by what accumulates per run times how often the loop runs.',
  infrastructure: 'Inventory infrastructure-as-code, container, orchestration, deployment and CI files; scan exposure, identity grants, secrets, pinning, resource limits and probes, rank deployment risk alongside measured CI waste. Trace CI planners/runners; measure run frequency, job duration and critical path, then inspect trigger/path selection, duplicate work, dependencies, cache/artifact reuse, cancellation/concurrency and risk-based PR/MR versus merge/nightly/release placement. Coordinate test-value evidence with Test Quality; preserve essential correctness/security coverage.',
  'data-integrity': 'Inventory every durable user-record write path, ingestion entry point, consumer, batch/backfill job and stored data format (excluding ephemeral runtime state, git worktrees and caches); trace retry and redelivery behavior and multi-step writes, ranking silent duplication, loss and wrong results first.',
  reliability: 'Inventory process entry points, signal handling, health endpoints, queues, workers and scheduled jobs; trace startup, restart and overload behavior under the deployment model in the reachability check (for a single install, excluding multi-instance leases and shutdown job checkpointing for idempotent/regenerable work), ranking primary data corruption and outage amplification first.',
  privacy: 'Inventory personal and sensitive fields in schemas and payloads, then trace them to logs, errors, analytics, caches, exports, third-party calls and deletion paths; rank exposure already happening over missing governance.',
  'feature-completeness': 'Scan for not-implemented/501/placeholder returns, permanently disabled or "coming soon" controls, settings written but never read, endpoints and jobs with no caller, server events with no listener, and to-do references to missing or closed tracker items; trace each to the control or document that offers it, ranking what users are offered today over internal gaps.',
  'workflow-recovery': 'Inventory persisted server-side in-progress states for long-running, multi-minute or paid user generation workflows (excluding short request-bound operations, git worktree cleanup and in-memory re-entrancy guards) and the client chains that drive them; trace each state to the page that must show it and its resume/cancel/reattach exit, ranking user records left blocked with no visible exit first.',
  'upgrade-rehearsal': 'Inventory migrations, seeds, the migration runner and its ledger, and the backup/restore path; build scratch installs from the fixture shapes the migration tests carry and execute upgrade, restore and boot against them, ranking a migration or restore that fails or silently no-ops on a real older shape first.',
  'cost-efficiency': 'Inventory metered dependencies (paid APIs, model providers, cloud storage/query/compute, egress) and their call sites, schedules and retry paths; rank spend by frequency times unit cost and growth with usage.',
});

export const AUDIT_DISCOVERY = Object.freeze({
  ...Object.fromEntries(Object.entries(profileDiscovery).filter(([id]) => auditDomainFor(id) === id)),
  ...Object.fromEntries(Object.entries(CONSOLIDATED_AUDIT_DOMAINS).map(([id, { members }]) =>
    [id, members.map(member => profileDiscovery[member]).join(' ')])),
});

// Historical series keep the label they used when measured.
const HISTORICAL_SERIES_LABELS = {
  'code-quality': 'Code quality',
  'better-structural-drift': 'Structural drift & sources of truth',
  'module-hygiene': 'Module hygiene',
  'typing': 'Typing',
  'simplify': 'Dead code & duplication',
  'over-engineering': 'Over-engineering',
  'better-complexity': 'Cyclomatic complexity',
  'better-cognitive-load': 'Cognitive load & readability',
  'app-bugs': 'App bugs',
  'ui-bugs': 'UI bugs',
  'console-errors': 'Console errors',
  'ui-lifecycle': 'UI lifecycle & state',
  'error-handling': 'Error handling',
  'better-runtime-safety': 'Runtime safety & async correctness',
  'reliability': 'Reliability & operability',
  'workflow-recovery': 'Workflow recovery',
  'observability': 'Logging & observability',
  'data-safety': 'Data & upgrade safety',
  'data-integrity': 'Data integrity & pipelines',
  'upgrade-rehearsal': 'Upgrade & restore rehearsal',
  'test-coverage': 'Test coverage',
  'better-test-quality': 'Test quality',
  'performance': 'Performance',
  'cost-efficiency': 'Cost & resource efficiency',
  'infrastructure': 'Infrastructure & deployment',
  'better-dev-environment': 'Development environment',
  'design': 'Design',
  'ux': 'UX',
  'mobile-responsive': 'Mobile & responsive',
  'documentation': 'Documentation',
  'copy': 'Copy & text clarity',
};

const MAX_DEPLOYMENT_MODEL_CHARS = 2000;

/**
 * The deployment model every audit weighs reachability against: the owner's
 * own words from the app record when set, else the repository's documentation.
 */
function deploymentModelSource(app) {
  const stated = typeof app?.deploymentModel === 'string' ? app.deploymentModel.trim().slice(0, MAX_DEPLOYMENT_MODEL_CHARS) : '';
  return stated
    ? `The app's owner states its deployment model, and it is binding:\n\n> ${stated.replace(/\r?\n/g, '\n> ')}\n\nWhere the repository's requirements, PRD, spec or AGENTS.md are more specific, they refine it.`
    : "Take the deployment model from the app's own requirements: its PRD, spec, PLAN or design docs, AGENTS.md, README and deployment config (who uses it, whether several people share one install or record, which processes, schedulers and syncs run beside the user). If none says, infer it from the code and name the assumption in your report.";
}

/**
 * Shared calibration for every audit: hunt the concurrency and edge cases a
 * real deployment can produce, and drop the ones it cannot.
 */
function reachabilityCheck(app) {
  return `## Reachability check: likely bugs, not imaginable ones

${deploymentModelSource(app)}

Weigh every candidate by how likely it is to happen under that model, and rank by likelihood times impact. Drop a finding that needs a condition the model rules out, and do not add machinery against it; keep every condition the model allows. For example, a single-user install rules out two different people editing the same record, while a multi-user app keeps those races, permission boundaries and tenant isolation in scope. Even one person produces concurrency, so these stay in scope for every model: the same action fired twice (double click, retry after a timeout), two tabs or devices on one record, background or scheduled jobs running while the user works, parallel jobs sharing a file, record or external resource, sync with the user's other machines, and a restart in the middle of an operation. A race finding names both actors and how they come to overlap in real use; if you cannot name a realistic pair, it is not a finding.`;
}

const scopeAreas = areas => (Array.isArray(areas) ? areas : [])
  .filter(entry => typeof entry?.label === 'string' && Array.isArray(entry.globs) && entry.globs.length > 0);
const scopeAreaLines = areas => areas.map(({ label, globs }) => `  - ${label}: ${globs.map(glob => `\`${glob}\``).join(', ')}`).join('\n');

const scopeAreaIds = ids => (Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id !== '');

const DORMANT_STAYS_IN = 'P3 areas stay fully in scope for this lane and nothing is removed from the inventory: a vulnerability or migration bug in a dormant feature still shares the server, database, credentials and host privileges.';
const dormantStaysOut = `never choose one as the slice or name it in AUDIT_SLICE. totalFiles and scannedFiles count only the inventory that remains, so coverage "broad" requires scanning at least ${broadCoverageMinPercent}% of that inventory. A verified defect in P3 code met while tracing something else is still filed.`;
const P2_RULE = 'P2: file or fix verified functional or reliability defects only. No polish, micro-optimization, refactor, copy or speculative test work.';
const P0_RULE = 'P0: the first tie-break after severity and user impact, ahead of churn and fan-in, and preferred when rotating slices.';
const usesComplexity = category => AUDIT_DISCOVERY[auditDomainFor(category)].includes('quality:complexity');

// PortOS: area ids plus one command that maps files to tiers, so no pattern is printed or matched by hand.
function catalogScopeRules(category, exempt, priorityScope) {
  const [p0, p2, p3] = ['p0', 'p2', 'p3'].map(tier => scopeAreaIds(priorityScope[tier]));
  if (exempt ? !p3.length : !(p0.length || p2.length || p3.length)) return [];
  const flags = [['p0', exempt ? [] : p0], ['p2', exempt ? [] : p2], ['p3', p3]]
    .map(([tier, ids]) => (ids.length ? ` --${tier}=${ids.join(',')}` : '')).join('');
  // -s keeps npm's banner out of the one-line-per-file output.
  const command = `\`npm run -s audit:areas -- --inventory${exempt ? ' --keep-p3' : ''}${flags}\``;
  if (exempt) return [`- ${DORMANT_STAYS_IN} Do not skip or down-rank them because the feature is unused. To see which files they are: ${command}`];
  return [
    `- Do not match paths to areas by hand. Run ${command}. It prints one \`tier path\` line per tracked file (P1: in no listed area); redirect or filter it to your domain.`,
    p3.length ? `- P3 is out of scope for this lane and the command leaves its files out. Build the step 1 inventory from its output and ${dormantStaysOut}` : '',
    p3.length && usesComplexity(category) ? `- Complexity shortlist without P3: npm run quality:complexity -- --exclude-area=${p3.join(',')}` : '',
    p2.length ? `- ${P2_RULE}` : '',
    p0.length ? `- ${P0_RULE}` : '',
  ].filter(Boolean);
}

// Managed apps have no inventory command, so P2 and P3 keep their patterns. P0 is only a tie-break: labels suffice.
function patternScopeRules(category, exempt, priorityScope) {
  const [p0, p2, p3] = ['p0', 'p2', 'p3'].map(tier => scopeAreas(priorityScope?.[tier]));
  if (exempt ? !p3.length : !(p0.length || p2.length || p3.length)) return [];
  const patternNote = '- The patterns are Node path.matchesGlob globs over repository-relative paths (brace lists and !(...) negations included), not git pathspecs.';
  if (exempt) return [patternNote, `- ${DORMANT_STAYS_IN} Do not skip or down-rank these paths because the feature is unused.\n${scopeAreaLines(p3)}`];
  return [
    p2.length || p3.length ? patternNote : '',
    p3.length ? `- P3, out of scope for this lane: remove every path matching these globs from the step 1 inventory before the signal scan, and ${dormantStaysOut}\n${scopeAreaLines(p3)}` : '',
    p3.length && usesComplexity(category) ? `- Complexity shortlist without the P3 paths (only where the repository has the quality:complexity script): npm run quality:complexity -- ${p3.flatMap(({ globs }) => globs).map(glob => `--exclude '${glob}'`).join(' ')}` : '',
    p2.length ? `- ${P2_RULE}\n${scopeAreaLines(p2)}` : '',
    p0.length ? `- ${P0_RULE}\n${p0.map(({ label }) => `  - ${label}`).join('\n')}` : '',
    '- A path matching no P2 or P3 pattern above is not narrowed: it belongs to a P0 or normally used (P1) area, or is shared code.',
  ].filter(Boolean);
}

/**
 * The install's feature tiers as audit scope (#18524). Reads area ids (PortOS) or labels and globs (managed apps)
 * only, so a usage count, date or tier source can never reach a prompt, and returns '' when there is nothing to say
 * so the prompt stays byte-identical to the unscoped one. An exempt lane (security, privacy, data integrity) keeps
 * dormant areas in scope; every other lane drops them from the inventory its coverage counts are measured against.
 */
function featurePriorityScope(category, priorityScope) {
  const exempt = isPriorityExemptAuditType(category);
  const rules = (priorityScope?.catalog ? catalogScopeRules : patternScopeRules)(category, exempt, priorityScope);
  if (!rules.length) return '';
  return `## Feature priority scope

This install ranks its feature areas by tier, from P0 (heavy daily use) to P3 (dormant). The tiers describe this install only: do not restate tiers, these lists or this section in issues, pull requests or commit messages.
${rules.join('\n')}

`;
}

/**
 * `priorityScope` is `{ p0, p2, p3 }` (see `resolveAuditPriorityScope`): area ids when `catalog` is true, else
 * `{ label, globs }` entries. The caller resolves it so this module stays pure. Absent, null or empty leaves the
 * prompt unchanged.
 */
export function auditQualityInstructions(taskType, app, { priorityScope = null } = {}) {
  const category = normalizeAuditTaskType(taskType);
  if (!isAuditTaskType(category)) return '';
  return `## Repository-wide discovery, remediation verification, and quality assessment

This contract overrides narrower slice-selection or ranking advice in the mission, including customized prompts. Preserve the selected file-issues/fix mode and documented non-issues. Read the lane-health block: do not re-file a finding it lists as reverted or not-planned without new evidence.
1. Use git ls-files or rg --files to build the eligible first-party inventory for this audit domain across the repository. Exclude vendored/generated/build/dependency output and paths outside the domain or assigned scope. Do a cheap repository-wide signal scan across that inventory BEFORE choosing where to investigate. Do not deep-read the entire repository.
2. Category search: ${AUDIT_DISCOVERY[auditDomainFor(category)]}
3. Check \`audit-slice-history\` FIRST for any slice that scored below ${QUALITY_HEALTHY_THRESHOLD} whose filed issues or fix PRs have landed in the checkout (skip slices already re-verified since those fixes). When there is one, this run re-checks the newest such slice and leaves new areas to a later run. A re-check confirms repairs and does not search the slice again: a fresh search of a large slice nearly always finds something, so its score would never settle. Confirm each earlier finding of the slice in the current code, then read what the fixes changed and the code that uses it. On a re-check worstSeverity counts only earlier findings that are still open or whose fix does not hold, faults that the fixes caused, and any other fault of severity 7 or more that you meet in the slice. File each lighter defect you meet, leave it out of worstSeverity and say in the summary how many you left out. Rotate only when no such slice remains. When re-verifying, still complete the cheap Step 1 signal scan so the run qualifies as \`broad\` and supersedes the older slice, and name the same paths in AUDIT_SLICE without adding any. When rotating to a new area, rank at least the top five candidates (or all if fewer), with paths, measured signals, impact, reach, confidence and why higher candidates win. Validate the top candidates through callers, tests and relevant history before filing or fixing. Severity and user impact outrank ease, small scope and recency. Churn and fan-in break ties; inactivity alone never dismisses a severe offender. If the raw worst is exempt, already filed or not actionable, report why and continue down the ranking. Existing unresolved issues still count against quality. Never pick a nit while a verified major problem remains actionable. Scope a new rotation to a cohesive feature or subsystem slice (for example an entire router/service family or feature directory, typically 5–15 related files) rather than narrowing the slice to only the 1–2 files containing a defect, and place the specific feature or store path first in AUDIT_SLICE (not a shared hub file). Use canonical repo-relative paths in AUDIT_SLICE, never prose descriptions. AUDIT_SLICE and the report's slice field must each stay within ${MAX_SLICE_CHARS} characters: name the top-level directories or path prefixes you reviewed (for example \`server/services/daily/\`) rather than enumerating every file.
   Proportionality check, before filing or fixing any candidate: the proposed fix must be the smallest change that removes the demonstrated harm, and should avoid unnecessary validation layers, archives, ledgers, retries, recovery workflows, extra CI stages or slower processes. A demonstrated security boundary may require a new or strengthened control; do not reject one solely because it adds validation. Speed of execution (CI time, agent turnaround, local build/test gate time) counts as a cost: a fix that slows CI or process needs a measured harm that outweighs it. Defer to the project's existing sources of truth (for example its code host or CI system, whether GitHub, GitLab or a self-hosted/enterprise instance, for branch, merge and review state; the platform toolchain for build and signing state) instead of building a parallel verification of them. If proposed process machinery lacks demonstrated harm or a reachable failure to justify it, do not file that robust-process fix; file at most one documentation or decision-gap item stating the question and the simple options, and leave the gap out of worstSeverity. When the audited code is itself machinery of that kind, prefer a finding that removes or simplifies it.
   Reachability check, before ranking: apply the section below to every candidate.
${category === 'security' ? `   Security assessment: require evidence of attacker control, a reachable sink and unauthorized impact, including configuration and existing controls. Distinguish accidental owner-input reliability harm, conditional exposure, unconfirmed candidates and justified dispositions. Calibrate severity by exploitability under the threat model: host-local or conditional defense-in-depth gaps without a direct exploit path are severity 3–5, not 7–8. Do not count rejected or unconfirmed candidates as verified security defects. Preserve defenses against compromised dependencies, external content and browser-origin access to local services; trace and reuse existing screening only where the actual path invokes it. For PortOS, follow docs/SECURITY_RISK_ASSESSMENT.md, search prior dispositions and record conditions for reevaluation.` : ''}${category === 'privacy' ? `   Privacy calibration: distinguish remote, external-API or operational-log personal-data exfiltration (severity 7–9) from single-user host-local file-mode or temp-file umask tightening (severity 3–5).` : ''}${category === 'test-quality-coverage' ? `   Testing strategy check: look for a repository testing strategy doc first (for example docs/TESTING_STRATEGY.md, TESTING_STRATEGY.md, or a testing strategy section in CONTRIBUTING.md or AGENTS.md). When present, treat its explicit scope, PR versus scheduled/release CI tiering, fix-forward boundaries, and demoted or retired test patterns as binding: do not penalize the slice, file issues for, or re-add tests, guards, or PR gates the strategy intentionally removed or moved off PRs unless a verified severe security or data-loss regression shows the decision no longer holds.\n   Coverage verification: before marking a split helper or route untested, inspect parent routers, facade service suites and shared assertion harnesses to confirm whether the behavior is already covered at a higher public boundary.\n   Severity calibration: a missing test is a risk, not a fault the user meets. When the code is right today, rate the gap 1–3. Rate it 4–6 when it hides a defect that exists now, when regressions there have already reached users or the default branch, when a whole workflow has no test at any public boundary, or when a test passes on a broken contract. Rate it 7 or higher only when the untested rule alone prevents permanent data loss, a leak of private data or unauthorized access. A rule that can be removed without a failing test is a candidate, not a finding: file it only when a likely change would break the rule and the user would notice.` : ''}${category === 'infrastructure-environment' ? `   Testing strategy check: when a repository has a testing strategy doc (for example docs/TESTING_STRATEGY.md or TESTING_STRATEGY.md), honor its explicit PR versus scheduled/release CI placement and do not recommend moving demoted suites back onto PR gates.` : ''}
4. Keep investigation bounded after this scan. Report scanned roots, tools/commands, candidate ranking, exclusions, reviewed paths, unreviewed inventory and stopping reason. If tools or budget prevent broad discovery, report partial coverage, never claim a global worst or a clean repository.
5. Assess the PRE-FIX state of the SLICE you deep-reviewed: report its verified defects and do not choose a score. PortOS reads the score from the worst severity in step 6 and nothing else (severity → score: ${QUALITY_SCORE_BANDS.map(({ severity, score }) => `${severity} → ${score}`).join(', ')}). ${QUALITY_CLEAN_SCORE} means that no counted finding is open, so speculative hardening, defensive layers, micro-optimizations and extra abstractions earn nothing. Verified over-engineering (speculative abstractions, unnecessary validation/archive/ledger/retry layers, or bloated CI/gates without demonstrated harm) is a material defect of severity 4–6. On a re-check, steps 5 and 6 count only what step 3 names. Put the score for your worstSeverity in sliceScore, or sliceScore:null for an unavailable or inapplicable assessment. PortOS corrects a number that does not match the table.
   Name the slice by the canonical repo-relative top-level paths or area you actually read, with the primary feature path first. Never extrapolate a repository-wide result from a signal scan. Explain worstSeverity with concrete evidence from the reviewed paths. In audit-and-fix mode, when your run lands and verifies fixes for defects in this slice (passing tests and merged/delivered PR), also include "postFixWorstSeverity", the worst severity still open after them (0 when you fixed every finding), and "postFixSliceScore", the score for that severity. PortOS keeps them only on verified fix deliveries and ignores them in file-issues or leave-open PR runs.
6. Rate the worst finding's severity on 1–10: 1–3 minor localized impact, 4–6 material recurring cost, 7–8 major workflow/reliability impact, 9–10 critical data/security/availability failure. Rate what the user of this app will really meet, by the likelihood from the reachability check: a fault that needs a rare or unusual situation is 1–3. That does not lower permanent data loss, a leak of private data or unauthorized access to the host, once a likely way to reach it is shown. Use 0 only when no material finding was verified. List this severity for every finding in the narrative. Severity 1 to 3 is polish and is not counted: put such findings in one checklist issue at most, but give a bug, security or data-safety finding its own issue. Put <!-- portos-audit:${category}:${POLISH_AUDIT_KEY} --> in the body of each issue that holds only findings of severity 1 to 3, and of no other, so that it can stay open without lowering the score.
7. Include exactly one single-line QUALITY_AUDIT_JSON: {...} in your completion sentinel summary AND final response, with no secrets or personal data. Replace the example values with observed evidence. The category is fixed to this task; do not rate other categories. Beside it, include exactly one line AUDIT_SLICE: <comma-separated top-level paths or areas deep-reviewed> naming the same slice; PortOS records it so later runs of this lane can re-verify remediated slices or rotate to uncovered areas. Keep ordinary completion/PR instructions and summaries too. The report's inner JSON "summary" field must contain plain assessment prose only, with no QUALITY_AUDIT_JSON: or AUDIT_SLICE: lines.
QUALITY_AUDIT_JSON: {"version":2,"category":"${category}","slice":"top-level paths or area deep-reviewed","sliceScore":null,"worstSeverity":0,"coverage":"unavailable","confidence":"low","summary":"Explain the slice assessment and strongest evidence","scannedFiles":0,"totalFiles":0}
Allowed coverage: broad, partial, unavailable, not-applicable. Allowed confidence: low, medium, high. coverage describes the Step 1 signal scan. totalFiles is this audit domain's eligible first-party inventory after exclusions (for example, UI files for accessibility, API files for api-contract, infrastructure/CI/dev-environment files for infrastructure-environment, or non-test source files for security and privacy). Do not use a raw repo-wide listing as the denominator unless every file in it is eligible. scannedFiles counts distinct eligible files actually covered by the Step 1 signal scan, never the Step 3 deep-read file count. Broad requires scanning at least ${broadCoverageMinPercent}% of a nonempty inventory (deep review remains bounded). Partial assessments are excluded from the overall score. For partial coverage, use sliceScore:null when the inspected evidence cannot support a slice score; explain why rather than inventing one. A numeric partial score is provisional. If unavailable or not-applicable, sliceScore must be null and explain why. Even a zero-finding audit returns this assessment.

${featurePriorityScope(category, priorityScope)}${reachabilityCheck(app)}`;
}

export const appQualityQuerySchema = z.object({ includeQuality: z.enum(['true', 'false']).optional() });

// The list endpoint has intentionally narrow projections in addition to its
// frozen default response: nav, picker (with optional includeGit), metadata,
// and the PM2-backed peer-probe shape. Keep the detail endpoint on
// appQualityQuerySchema so a view flag cannot silently change its response contract.
export const appListQuerySchema = appQualityQuerySchema.extend({
  view: z.enum(['nav', 'picker', 'probe', 'metadata']).optional(),
  includeGit: z.enum(['true', 'false']).optional(),
});

const scoreSchema = z.number().int().min(0).max(100).nullable();
const historicalCategorySchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).transform(normalizeAuditTaskType);
const categorySchema = historicalCategorySchema.refine(isAuditTaskType);
// Key order is the stored JSON order; keep the score fields where v1 wrote them.
const reportFields = {
  worstSeverity: z.number().int().min(0).max(10),
  coverage: z.enum(['broad', 'partial', 'unavailable', 'not-applicable']),
  confidence: z.enum(['low', 'medium', 'high']),
  summary: z.string().trim().min(1).max(2000),
  scannedFiles: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
};

const meetsBroadCoverageMinimum = (scannedFiles, totalFiles) =>
  totalFiles > 0 && scannedFiles / totalFiles >= BROAD_COVERAGE_MIN_RATIO;

/**
 * Two report shapes are stored side by side (#12076). v1 carried a category-wide
 * `score` the agent extrapolated from a bounded slice, which moved with the slice
 * it happened to pick. v2 names the `slice` and rates only it (`sliceScore`); the
 * category figure is derived server-side from a rolling window of run scores
 * (`summarizeAppQuality`). Both shapes stay parseable forever: stored v1 rows and
 * older peers keep rendering, and the run score is read from either.
 */
const severitySchema = z.number().int().min(0).max(10);
const qualityReportSchema = category => z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), category, score: scoreSchema, ...reportFields }).strict(),
  z.object({
    version: z.literal(2), category, slice: z.string().trim().min(1).max(MAX_SLICE_CHARS), sliceScore: scoreSchema,
    postFixSliceScore: scoreSchema.optional(),
    postFixWorstSeverity: severitySchema.optional(),
    ...reportFields,
  }).strict(),
]).refine(r => r.scannedFiles <= r.totalFiles)
  .refine(r => r.version !== 2 || (r.postFixSliceScore ?? null) === null || r.sliceScore !== null)
  .refine(r => ['unavailable', 'not-applicable'].includes(r.coverage)
    ? qualityRunScore(r) === null
    : r.scannedFiles > 0 && (r.coverage === 'partial' || qualityRunScore(r) !== null))
  .refine(r => r.coverage !== 'broad' || meetsBroadCoverageMinimum(r.scannedFiles, r.totalFiles));
export const auditQualityReportSchema = qualityReportSchema(categorySchema);
// Historical files can carry a retired or newer category without registering it
// as an active audit or admitting it to the older peer wire contract.
export const historicalQualityReportSchema = qualityReportSchema(historicalCategorySchema);

/**
 * The number a report carries on disk and on the wire (preferring the post-fix one when stored); `null` when
 * unscored. Older installs read it, and it identifies a record; `qualityScore` is what PortOS shows.
 */
export function qualityRunScore(report) {
  if (!report || typeof report !== 'object') return null;
  if (report.version === 2) return report.postFixSliceScore ?? report.sliceScore ?? null;
  return report.score ?? null;
}

/** The one run's effective worst severity (preferring server-verified post-fix severity when stored). */
export function qualityWorstSeverity(report) {
  if (!report || typeof report !== 'object') return null;
  if (report.version === 2 && Number.isFinite(report.postFixWorstSeverity)) return report.postFixWorstSeverity;
  return Number.isFinite(report.worstSeverity) ? report.worstSeverity : null;
}

/**
 * The score of one run, from the worst severity it left open. Derived on every read, so rows stored by an
 * older release or sent by another machine use the same table; `null` when the run is unscored.
 */
export function qualityScore(report) {
  const stored = qualityRunScore(report);
  return stored === null ? null : scoreForWorstSeverity(qualityWorstSeverity(report)) ?? stored;
}

/**
 * The numeric wire/file shape (`PORTOS_SCHEMA_VERSIONS.appQuality` v1, the
 * `.quality.json` row) for any stored report: a v2 run score travels in the v1
 * `score` field, so an older peer reads it as the per-run score it already
 * expects, and the `slice` text — which names repository paths — never leaves
 * the machine. The result is still validated by its consumer's schema.
 */
export function numericQualityReport(report) {
  if (!report || typeof report !== 'object') return report;
  const { category, coverage, confidence, scannedFiles, totalFiles } = report;
  const worstSeverity = qualityWorstSeverity(report) ?? report.worstSeverity;
  // Older readers require equal counts for broad rows. Keep the raw counts
  // on the stored report and project only counts that meet the local minimum.
  const projectedScannedFiles = coverage === 'broad' && scannedFiles < totalFiles
    && Number.isSafeInteger(scannedFiles) && Number.isSafeInteger(totalFiles)
    && meetsBroadCoverageMinimum(scannedFiles, totalFiles) ? totalFiles : scannedFiles;
  if (report.version === 1 && projectedScannedFiles !== scannedFiles) return { ...report, scannedFiles: projectedScannedFiles };
  if (report.version !== 2) return report;
  return { version: 1, category, score: qualityRunScore(report), worstSeverity, coverage, confidence, scannedFiles: projectedScannedFiles, totalFiles };
}

/**
 * Replace the agent's numbers with the table's, so the stored row, the wire and `.quality.json` carry the
 * score the page shows. A `null` stays: the run is unscored.
 */
function withTableScores(report) {
  const score = scoreForWorstSeverity(report.worstSeverity);
  if (report.version === 1) return report.score === null ? report : { ...report, score };
  if (report.sliceScore === null) return report;
  const postFix = report.postFixWorstSeverity ?? (report.postFixSliceScore == null ? null : report.worstSeverity);
  return { ...report, sliceScore: score, ...(postFix !== null && { postFixSliceScore: scoreForWorstSeverity(postFix) }) };
}

function sanitizeReportSummary(value) {
  return value.split(/\r?\n/)
    .filter(line => !/^\s*(?:AUDIT_SLICE|QUALITY_AUDIT_JSON):/.test(line))
    .join('\n');
}

// A v2 slice past the budget is cut to the last comma before the limit (or hard-cut when none),
// matching how parseAuditSlice bounds the AUDIT_SLICE line, so a valid report is kept rather than dropped.
function clampAuditSlice(slice) {
  const trimmed = slice.trim();
  if (trimmed.length <= MAX_SLICE_CHARS) return trimmed;
  const head = trimmed.slice(0, MAX_SLICE_CHARS);
  const comma = head.lastIndexOf(',');
  return (comma > 0 ? head.slice(0, comma) : head).trim();
}

/**
 * Validates one run's assessment. Returns `{ report }` or `{ reason }` where `reason` is a short,
 * non-sensitive code (`missing-json-line`, `invalid-json`, `schema:<path>:<code>`, `category-mismatch`)
 * so a dropped report can say why it was dropped.
 */
export function evaluateAuditQualityReport(summary, category, auditQuality = null) {
  let raw;
  if (auditQuality && typeof auditQuality === 'object') {
    // The sentinel's top-level object wins over a legacy summary line; structuredClone keeps the caller's copy unmutated.
    raw = structuredClone(auditQuality);
  } else {
    if (typeof summary !== 'string') return { reason: 'missing-json-line' };
    const lines = summary.split(/\r?\n/).filter(line => line.startsWith(REPORT_PREFIX));
    if (lines.length === 0) return { reason: 'missing-json-line' };
    if (lines.length > 1) return { reason: 'duplicate-json-line' };
    raw = safeJSONParse(lines[0].slice(REPORT_PREFIX.length), null);
  }
  if (!raw || typeof raw !== 'object') return { reason: 'invalid-json' };
  if (typeof raw.summary === 'string') raw.summary = sanitizeReportSummary(raw.summary);
  if (raw.version === 2 && typeof raw.slice === 'string') raw.slice = clampAuditSlice(raw.slice);
  // The severity decides the score, so a report that left the number out is still complete.
  if (raw.version === 2 && raw.sliceScore === undefined) {
    raw.sliceScore = ['broad', 'partial'].includes(raw.coverage) ? scoreForWorstSeverity(raw.worstSeverity) : null;
  }
  // Keep scored evidence below the broad coverage minimum as a partial assessment.
  const claim = raw.coverage === 'broad' && qualityRunScore(raw) !== null
    && Number.isFinite(raw.scannedFiles) && Number.isFinite(raw.totalFiles)
    && raw.scannedFiles > 0 && raw.totalFiles > 0 && !meetsBroadCoverageMinimum(raw.scannedFiles, raw.totalFiles)
    ? { ...raw, coverage: 'partial' } : raw;
  const parsed = auditQualityReportSchema.safeParse(claim);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { reason: `schema:${issue.path.join('.') || 'root'}:${issue.code}` };
  }
  if (parsed.data.category !== normalizeAuditTaskType(category)) return { reason: 'category-mismatch' };
  return { report: withTableScores(parsed.data) };
}

export function parseAuditQualityReport(summary, category) {
  return evaluateAuditQualityReport(summary, category).report ?? null;
}

/**
 * The `AUDIT_SLICE: <paths or areas>` line from a completion summary (#12090),
 * trimmed and bounded, or null when absent or empty. The first such line wins;
 * the stored value drives the lane's slice rotation on later runs.
 */
export function parseAuditSlice(summary) {
  if (typeof summary !== 'string') return null;
  const line = summary.split(/\r?\n/).find(candidate => candidate.startsWith(SLICE_PREFIX));
  const slice = line ? line.slice(SLICE_PREFIX.length).trim().slice(0, MAX_SLICE_CHARS) : '';
  return slice || null;
}

const RECOMMENDED_AUDITS_HEADING = /^\s*(?:#{1,6}\s*|\*\*)?Recommended next audits\b/i;
const RECOMMENDED_AUDIT_LINE = /^\s*(?:\d+[.)]|[-*])\s+(.+?)\s*$/;
const MAX_RECOMMENDED_AUDITS = 3;

/**
 * The code-quality lane's triage output (#12085): the ranked audits listed
 * under a `Recommended next audits` heading in the completion summary. Reads
 * the list lines that follow the heading, up to the first blank line, another
 * heading, or three entries; each entry keeps the line text the agent wrote
 * (`<task-type> — <evidence>: <paths>`) with the list marker stripped. Returns
 * `[]` for a summary with no such block, and ignores a second block.
 */
export function parseRecommendedAudits(summary) {
  if (typeof summary !== 'string') return [];
  const lines = summary.split(/\r?\n/);
  const start = lines.findIndex(line => RECOMMENDED_AUDITS_HEADING.test(line));
  if (start < 0) return [];
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line) || items.length >= MAX_RECOMMENDED_AUDITS) break;
    const match = RECOMMENDED_AUDIT_LINE.exec(line);
    if (!match) break;
    items.push(match[1].slice(0, 300));
  }
  return items;
}

export const AUDIT_FRESHNESS_MS = 30 * 24 * 60 * 60 * 1000;

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HISTORICAL_CATEGORY_RE = /^[a-z][a-z0-9-]{0,63}$/;

function isFreshMs(assessedMs, now) {
  const age = now - assessedMs;
  return Number.isFinite(age) && age >= 0 && age <= AUDIT_FRESHNESS_MS;
}

/** Whether an assessment taken at `assessedAt` still counts at `now` (not future-dated, not older than the window). */
export function isFreshAssessment(assessedAt, now = Date.now()) {
  return isFreshMs(Date.parse(assessedAt), now);
}

/** A category's dashboard figure uses its newest qualifying run (no rolling average across older runs). */
export const QUALITY_WINDOW_RUNS = 1;

export { QUALITY_HEALTHY_THRESHOLD };

function normalizeSliceText(value) {
  if (typeof value !== 'string') return null;
  const segments = value.split(',')
    .map(segment => segment.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\/+|\/+$/g, ''))
    .filter(Boolean);
  return segments.length ? [...new Set(segments)] : null;
}

function normalizedSliceForRecord(record) {
  const raw = record?.slice ?? (record?.report?.version === 2 ? record.report.slice : null);
  return normalizeSliceText(raw) ?? (record?.report?.version === 2 ? normalizeSliceText(record.report.slice) : null);
}

function utcDayFromMs(assessedMs, assessedAt) {
  return Number.isFinite(assessedMs) ? new Date(assessedMs).toISOString().slice(0, 10) : String(assessedAt);
}

/** Precompute sort/window metadata once per record; tieKey is computed lazily on exact timestamp ties. */
function prepareQualityRecord(record) {
  const assessedMs = Date.parse(record.assessedAt);
  const imported = Boolean(record?.sourcePeerId || record?.sourcePeerName);
  return {
    record,
    normalizedCategory: normalizeAuditTaskType(record.category),
    assessedMs,
    utcDay: utcDayFromMs(assessedMs, record.assessedAt),
    isDateOnly: DATE_ONLY_RE.test(record.assessedAt),
    normalizedSlice: normalizedSliceForRecord(record),
    imported,
    isRelease: !record?.sourcePeerId && Boolean(record?.sourcePeerName),
    tieKey: null,
  };
}

function getTieKey(meta) {
  if (meta.tieKey === null) {
    const value = meta.record.assessedAt;
    const assessedAt = meta.isDateOnly || !Number.isFinite(meta.assessedMs)
      ? value
      : new Date(meta.assessedMs).toISOString();
    meta.tieKey = createHash('sha256')
      .update(JSON.stringify([assessedAt, ...numericReportFields(meta.record)]))
      .digest('hex');
  }
  return meta.tieKey;
}

function comparePreparedRecords(a, b) {
  if (a.utcDay !== b.utcDay) {
    if (Number.isFinite(a.assessedMs) && Number.isFinite(b.assessedMs)) {
      return a.utcDay < b.utcDay ? -1 : 1;
    }
    return a.utcDay.localeCompare(b.utcDay);
  }
  if (a.isDateOnly !== b.isDateOnly) return a.isDateOnly ? -1 : 1;
  const timeDiff = a.assessedMs - b.assessedMs;
  if (timeDiff) return timeDiff;
  const tieDiff = getTieKey(a).localeCompare(getTieKey(b));
  if (tieDiff) return tieDiff;
  return Number(!a.imported) - Number(!b.imported);
}

function isQualifyingReport(report) {
  return Boolean(report) && report.coverage === 'broad' && report.confidence !== 'low' && qualityRunScore(report) !== null;
}

/** Whether one run's parsed report qualifies for the category score: fresh, broad signal scan, not hedged, scored. */
function qualifiesForWindow(run, now) {
  return run.isQualifying && isFreshMs(run.meta.assessedMs, now);
}

/**
 * Select the newest qualifying run from `qualifyingDesc` (already filtered to fresh qualifying runs,
 * sorted newest-first) for a category:
 * - For a consolidated domain with >= 1 fresh qualifying domain-native run, drop pre-consolidation
 *   legacy member runs whose `assessedAt` is strictly earlier than the earliest domain-native run.
 * - Prefer a named local slice over same-day slice-less evidence unless an imported run is strictly newer.
 * - Never let an older imported row displace a newer qualifying local slice.
 */
function selectEligibleWinner(id, qualifyingDesc) {
  if (!qualifyingDesc.length) return [];
  let eligible = qualifyingDesc;
  if (Object.hasOwn(CONSOLIDATED_AUDIT_DOMAINS, id)) {
    let earliestNativeMs = Infinity;
    for (const run of qualifyingDesc) {
      if (run.meta.normalizedCategory === id && run.meta.assessedMs < earliestNativeMs) {
        earliestNativeMs = run.meta.assessedMs;
      }
    }
    if (earliestNativeMs !== Infinity) {
      eligible = qualifyingDesc.filter(run =>
        run.meta.normalizedCategory === id || run.meta.assessedMs >= earliestNativeMs
      );
    }
  }
  const newestSliceByDay = new Map();
  const candidates = [];
  let newestLocalSliceMs = -Infinity;
  // Check retained slices first so equal timestamps prefer identified slices regardless of tie order.
  for (const run of eligible) {
    const { assessedMs, normalizedCategory, utcDay: day, normalizedSlice: slice, imported } = run.meta;
    const dayKey = `${normalizedCategory}|${day}`;
    if (slice !== null) {
      if (!newestSliceByDay.has(dayKey)) newestSliceByDay.set(dayKey, assessedMs);
      if (!imported && assessedMs > newestLocalSliceMs) newestLocalSliceMs = assessedMs;
    }
    candidates.push({ run, slice, dayKey, imported, assessedMs });
  }
  for (const { run, slice, dayKey, imported, assessedMs } of candidates) {
    if (slice === null) {
      const sameDaySlice = newestSliceByDay.get(dayKey);
      if (imported && assessedMs < newestLocalSliceMs) continue;
      if (sameDaySlice !== undefined && (!imported || assessedMs <= sameDaySlice)) continue;
    }
    return [run];
  }
  return [];
}

function selectCategoryWindow(id, runs, now) {
  const qualifying = runs.filter(run => qualifiesForWindow(run, now));
  return selectEligibleWinner(id, qualifying);
}

const meanScore = rated => (rated.length ? Math.round(rated.reduce((sum, c) => sum + c.score, 0) / rated.length) : null);

/**
 * Let each category score follow the tracker. It returns to 100 once the findings of its newest qualifying
 * run are closed, with no new scan. An earlier scan keeps its lower score while an issue it filed is open,
 * because a scan of another slice fixes nothing. `follow` is `createScanFollower`'s reader.
 * Adds the state as `findings`, with the scan that sets the score as `scannedAt` while one is open.
 */
export function followTrackedFindings(quality, follow) {
  const categories = quality.categories.map(category => {
    const { window } = category;
    if (!window.left?.length) return category;
    // `left` is newest first, so the entry before an earlier scan is the next one that filed something.
    const filedBefore = index => (index ? Date.parse(window.left[index - 1].assessedAt) : Infinity);
    const scans = window.left.map((scan, index) => ({ ...scan,
      state: follow(category.id, Date.parse(scan.assessedAt), scan.assessedAt === window.assessedAt ? null : filedBefore(index)) }));
    const open = scans.filter(scan => scan.state.status === 'open').sort((a, b) => a.score - b.score);
    if (open.length) {
      return { ...category, score: Math.min(window.score, open[0].score),
        findings: { status: 'open', open: Math.max(...open.map(scan => scan.state.open)), scannedAt: open[0].assessedAt } };
    }
    // A clean newest run has nothing of its own to follow, but an unread tracker may still hold an earlier scan's findings.
    const own = window.score < QUALITY_CLEAN_SCORE ? follow(category.id, Date.parse(window.assessedAt))
      : scans.find(scan => scan.state.status === 'unknown')?.state;
    return { ...category, ...(own && { findings: own }), ...(own?.status === 'fixed' && { score: QUALITY_CLEAN_SCORE }) };
  });
  return { ...quality, score: meanScore(categories.filter(c => c.window.runs > 0)), categories };
}

/**
 * Roll each category's recent measurements into the app's quality summary.
 *
 * A category's `score` is its newest qualifying run's `qualityScore` (fresh within 30 days,
 * broad coverage, medium/high confidence, scored), isolating consolidated domains
 * from pre-consolidation legacy member runs older than the earliest fresh
 * qualifying domain-native run; `window` reports whether a qualifying run fed it
 * (`runs: 0 | 1`) along with that run's date, score, coverage, confidence, and worst severity, and lists in `left`
 * every qualifying scan that left a counted finding, for `followTrackedFindings`. A newer partial or low-confidence
 * run does not erase a fresh qualifying score. With no qualifying run the row falls
 * back to the newest run's own score, shown beside its stale/partial/low-confidence
 * evidence, and does not contribute. Everything else about the row (coverage,
 * confidence, slice, `runScore`, summary, provenance, staleness) describes the
 * newest run, or the qualifying winner when same-day qualifying evidence competes.
 * The overall score stays the equal-weight mean of the contributing categories.
 *
 * `inapplicable` maps category → reason for categories this repository cannot
 * have findings for (from `resolveQualityChecks`; the caller supplies it only
 * where it can afford the repository scan). A category is inapplicable when that
 * map names it OR its own fresh report says `not-applicable` — unless it holds
 * a fresh rated assessment anyway, which is evidence that it does apply.
 * `applicableCategories` is the honest denominator: a backend API is not
 * "3 of 30 rated" because seven UI audits have nothing to look at.
 * `totalCategories` keeps its catalog-size meaning for existing readers.
 */
export function summarizeAppQuality(records = [], now = Date.now(), { inapplicable = {}, includeHistoricalCategories = false } = {}) {
  const runsByCategory = new Map();
  const reportSchema = includeHistoricalCategories ? historicalQualityReportSchema : auditQualityReportSchema;
  for (const record of records) {
    const meta = prepareQualityRecord(record);
    const category = meta.normalizedCategory;
    const report = reportSchema.safeParse(record.report);
    const valid = report.success && report.data.category === category;
    const parsedReport = valid ? report.data : null;
    const domain = auditDomainFor(category);
    const run = { record, meta, valid, report: parsedReport, isQualifying: valid && isQualifyingReport(parsedReport) };
    for (const id of includeHistoricalCategories && category !== domain ? [domain, category] : [domain]) {
      if (!runsByCategory.has(id)) runsByCategory.set(id, []);
      runsByCategory.get(id).push(run);
    }
  }
  const definitions = Object.entries(AUDIT_DEFINITIONS);
  if (includeHistoricalCategories) {
    for (const id of runsByCategory.keys()) {
      if (!Object.hasOwn(AUDIT_DEFINITIONS, id) && typeof id === 'string' && HISTORICAL_CATEGORY_RE.test(id)) {
        definitions.push([id, { label: id }]);
      }
    }
  }
  const categories = definitions.map(([id, definition]) => {
    const runs = (runsByCategory.get(id) || []).sort((a, b) => comparePreparedRecords(b.meta, a.meta));
    const window = selectCategoryWindow(id, runs, now);
    const qualifyingReport = window[0]?.report;
    // When same-day evidence ties or a legacy slice-less run yields to a named
    // slice, describe the winner. A newer partial/stale result still describes itself.
    const newest = runs[0];
    const latest = window.length && qualifiesForWindow(newest, now) ? window[0] : newest;
    const record = latest?.record;
    const valid = Boolean(latest?.valid);
    const assessedAt = record?.assessedAt;
    const stale = valid && !isFreshMs(latest.meta.assessedMs, now);
    const contributes = Object.hasOwn(AUDIT_DEFINITIONS, id) && window.length > 0;
    // Only this install's own ruling, as the dispatch gate reads it: a peer's
    // or a release snapshot's describes a different checkout of the repository.
    const local = latest ? !latest.meta.imported : true;
    const reportedNotApplicable = valid && !stale && local && latest.meta.normalizedCategory === id && latest.report.coverage === 'not-applicable';
    const detectedReason = Object.hasOwn(inapplicable, id) ? inapplicable[id] : null;
    const applicable = contributes || !(reportedNotApplicable || detectedReason);
    const inapplicableReason = applicable ? null
      : detectedReason || 'the latest audit reported this category as not applicable';
    const {
      version: _version, category: _category, score: _score, sliceScore: _sliceScore,
      postFixSliceScore: _postFixSliceScore, postFixWorstSeverity: _postFixWorstSeverity, slice, ...latestFields
    } = latest?.report || {};
    const runScore = valid ? qualityScore(latest.report) : null;
    const scanScore = qualifyingReport ? qualityScore(qualifyingReport) : null;
    const effectiveLatestWorst = valid ? qualityWorstSeverity(latest.report) : undefined;
    return {
      id, label: definition.label,
      ...(valid ? { ...latestFields, ...(effectiveLatestWorst != null ? { worstSeverity: effectiveLatestWorst } : {}) } : { coverage: 'unavailable' }),
      score: qualifyingReport ? scanScore : runScore, runScore, slice: valid ? slice ?? (record?.slice || null) : null,
      window: {
        runs: window.length,
        worstSeverity: qualifyingReport ? qualityWorstSeverity(qualifyingReport) : null,
        ...(qualifyingReport ? { score: scanScore, assessedAt: window[0].record.assessedAt,
          coverage: qualifyingReport.coverage, confidence: qualifyingReport.confidence,
          left: runs.filter(run => qualifiesForWindow(run, now) && qualityScore(run.report) < QUALITY_CLEAN_SCORE)
            .map(run => ({ assessedAt: run.record.assessedAt, score: qualityScore(run.report) })) } : {}),
      },
      assessedAt: assessedAt || null, agentId: record?.agentId || null, sourcePeerId: record?.sourcePeerId || null, sourcePeerName: record?.sourcePeerName || null, stale, contributes, applicable, inapplicableReason,
      ...(Object.hasOwn(CONSOLIDATED_AUDIT_DOMAINS, id) ? { members: domainMemberSeries(id, runs, now) } : {}) };
  });
  const rated = categories.filter(c => c.contributes);
  return {
    score: meanScore(rated),
    ratedCategories: rated.length,
    totalCategories: categories.length,
    applicableCategories: categories.filter(c => c.applicable).length,
    categories: categories.map(({ contributes: _contributes, ...category }) => category),
  };
}

/**
 * Each series a consolidated domain row folds in (the domain's own runs, then
 * every member profile), with that series' newest run. The row's score already
 * counts these runs; this keeps each legacy series visible by name so folding a
 * profile into a domain never hides its measurement. A member with no run is
 * listed with a null score, so the row shows what it covers.
 */
function domainMemberSeries(domainId, runs, now) {
  return [domainId, ...CONSOLIDATED_AUDIT_DOMAINS[domainId].members].map(seriesId => {
    const latest = runs.find(run => run.valid && run.meta.normalizedCategory === seriesId);
    return {
      id: seriesId,
      label: seriesId === domainId ? 'Combined audit' : HISTORICAL_SERIES_LABELS[seriesId] || seriesId,
      score: latest ? qualityScore(latest.report) : null,
      coverage: latest?.report.coverage ?? null,
      assessedAt: latest?.record.assessedAt ?? null,
      stale: latest ? !isFreshMs(latest.meta.assessedMs, now) : false,
    };
  });
}

export const appQualityHistoryQuerySchema = z.object({ days: z.enum(['30', '90', '365']).default('90').transform(Number) });

function createHistoryCategoryState(id, isActiveDefinition) {
  return {
    id,
    isActiveDefinition,
    newestFreshRun: null,
    newestLatestRun: null,
    newestExpired: false,
    freshQualifying: [],
    head: 0,
    dirty: false,
    point: { score: null, coverage: 'unavailable', confidence: null },
    contributes: false,
    contributedScore: null,
  };
}

function recomputeHistoryCategoryState(state, asOf) {
  const { id, isActiveDefinition, freshQualifying, head, newestFreshRun, newestLatestRun } = state;
  const activeCount = freshQualifying.length - head;
  let winner = null;
  if (activeCount > 0) {
    const qualifyingDesc = new Array(activeCount);
    for (let i = 0; i < activeCount; i++) {
      qualifyingDesc[i] = freshQualifying[freshQualifying.length - 1 - i];
    }
    const window = selectEligibleWinner(id, qualifyingDesc);
    winner = window[0] || null;
  }
  const expired = Boolean(newestLatestRun) && !isFreshMs(newestLatestRun.meta.assessedMs, asOf);
  state.newestExpired = expired;
  if (winner) {
    const score = qualityScore(winner.report);
    state.point = {
      score,
      coverage: winner.report.coverage,
      confidence: winner.report.confidence ?? null,
    };
    state.contributes = isActiveDefinition;
    state.contributedScore = isActiveDefinition ? score : null;
  } else {
    const newestRun = expired ? newestLatestRun : newestFreshRun;
    const valid = Boolean(newestRun?.valid);
    const stale = valid && expired;
    const runScore = valid ? qualityScore(newestRun.report) : null;
    state.point = {
      score: stale ? null : runScore,
      coverage: valid ? newestRun.report.coverage : 'unavailable',
      confidence: (valid ? newestRun.report.confidence : null) ?? null,
    };
    state.contributes = false;
    state.contributedScore = null;
  }
  state.dirty = false;
}

/**
 * Daily UTC snapshots of evidence available then; never backfill past scores.
 * Each point applies the same rolling derivation as the live summary to the
 * runs known by that day. It shows what the scans found: the live summary alone
 * follows the tracker afterwards, because a tracker read covers only recent issues.
 */
export function buildAppQualityHistory(records, days, now = Date.now()) {
  const dayMs = 86400000;
  const today = Math.floor(now / dayMs) * dayMs;
  const sortedMetas = dailyPreparedQualityRecords(records, true);
  const additionalSet = new Set();
  for (const meta of sortedMetas) {
    const id = meta.normalizedCategory;
    if (!Object.hasOwn(AUDIT_DEFINITIONS, id) && typeof id === 'string' && HISTORICAL_CATEGORY_RE.test(id)) {
      additionalSet.add(id);
    }
  }
  // Retired ids are kebab-case slugs; the label reads them as a sentence.
  const retiredLabel = id => {
    const words = id.replaceAll('-', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
  const additionalCategories = [...additionalSet].sort().map(id => ({ id, label: retiredLabel(id) }));

  const firstDay = today - (days - 1) * dayMs;
  const firstAsOf = Math.min(firstDay + dayMs - 1, now);
  const earliestFreshCutoff = firstAsOf - AUDIT_FRESHNESS_MS;

  // Identify records that can affect at least one chart day: any record within
  // [earliestFreshCutoff, now], plus the latest pre-window record per target
  // category (in case it is still the newest evidence row on the first day).
  const latestPreWindowByTarget = new Map();
  const activeMetas = [];
  if (days > 0) {
    for (const meta of sortedMetas) {
      if (meta.assessedMs > now) continue;
      const domain = auditDomainFor(meta.normalizedCategory);
      const targets = [];
      if (Object.hasOwn(AUDIT_DEFINITIONS, domain) || (typeof domain === 'string' && HISTORICAL_CATEGORY_RE.test(domain))) {
        targets.push(domain);
      }
      if (meta.normalizedCategory !== domain
        && (Object.hasOwn(AUDIT_DEFINITIONS, meta.normalizedCategory)
          || (typeof meta.normalizedCategory === 'string' && HISTORICAL_CATEGORY_RE.test(meta.normalizedCategory)))) {
        targets.push(meta.normalizedCategory);
      }
      if (!targets.length) continue;
      if (meta.assessedMs < earliestFreshCutoff) {
        for (const id of targets) latestPreWindowByTarget.set(id, { meta, targets });
      } else {
        activeMetas.push({ meta, targets });
      }
    }
  }
  const preWindowEntries = [];
  const seenPreWindow = new Set();
  for (const entry of latestPreWindowByTarget.values()) {
    if (!seenPreWindow.has(entry.meta)) {
      seenPreWindow.add(entry.meta);
      preWindowEntries.push(entry);
    }
  }
  preWindowEntries.sort((a, b) => comparePreparedRecords(a.meta, b.meta));
  const relevantEntries = [...preWindowEntries, ...activeMetas];

  // Pre-validate every relevant deduplicated record once before entering the daily loop.
  const preparedRuns = relevantEntries.map(({ meta, targets }) => {
    const parsed = historicalQualityReportSchema.safeParse(meta.record.report);
    const valid = parsed.success && parsed.data.category === meta.normalizedCategory;
    const report = valid ? parsed.data : null;
    return { record: meta.record, meta, valid, report, isQualifying: valid && isQualifyingReport(report), targets };
  });

  const activeCategoryIds = Object.keys(AUDIT_DEFINITIONS);
  const statesById = new Map();
  const orderedStates = [];
  for (const id of activeCategoryIds) {
    const state = createHistoryCategoryState(id, true);
    statesById.set(id, state);
    orderedStates.push(state);
  }

  let cursor = 0;
  const points = [];
  for (let day = today - (days - 1) * dayMs; day <= today; day += dayMs) {
    const asOf = Math.min(day + dayMs - 1, now);
    const freshnessCutoff = asOf - AUDIT_FRESHNESS_MS;

    while (cursor < preparedRuns.length && preparedRuns[cursor].meta.assessedMs <= asOf) {
      const run = preparedRuns[cursor++];
      for (const id of run.targets) {
        let state = statesById.get(id);
        if (!state) {
          state = createHistoryCategoryState(id, Object.hasOwn(AUDIT_DEFINITIONS, id));
          statesById.set(id, state);
          orderedStates.push(state);
        }
        if (!state.newestLatestRun || comparePreparedRecords(state.newestLatestRun.meta, run.meta) < 0) {
          state.newestFreshRun = run;
          state.newestLatestRun = run;
          state.newestExpired = false;
        } else {
          state.newestLatestRun = run;
        }
        if (run.isQualifying && run.meta.assessedMs >= freshnessCutoff) {
          state.freshQualifying.push(run);
        }
        state.dirty = true;
      }
    }

    let ratedCount = 0;
    let ratedSum = 0;
    const categories = {};
    for (const state of orderedStates) {
      const { freshQualifying } = state;
      while (state.head < freshQualifying.length && freshQualifying[state.head].meta.assessedMs < freshnessCutoff) {
        state.head++;
        state.dirty = true;
      }
      if (!state.dirty && !state.newestExpired && state.newestLatestRun && state.newestLatestRun.meta.assessedMs < freshnessCutoff) {
        state.dirty = true;
      }
      if (state.dirty) recomputeHistoryCategoryState(state, asOf);
      if (state.contributes) {
        ratedCount++;
        ratedSum += state.contributedScore;
      }
      categories[state.id] = { ...state.point };
    }

    points.push({
      date: new Date(day).toISOString().slice(0, 10),
      score: ratedCount ? Math.round(ratedSum / ratedCount) : null,
      ratedCategories: ratedCount,
      categories,
    });
  }
  return { days, totalCategories: activeCategoryIds.length, additionalCategories, points };
}

function isDayOnlyTimestamp(assessedAt) {
  return /^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(String(assessedAt));
}

function numericReportFields(record) {
  const report = record.report ? numericQualityReport(record.report) : record;
  return [
    normalizeAuditTaskType(record.category ?? report?.category),
    qualityRunScore(report),
    report?.worstSeverity,
    report?.coverage,
    report?.confidence,
    report?.scannedFiles,
    report?.totalFiles,
  ];
}

function releaseCoveredByDayPrepared(releaseMeta, dayMetas) {
  if (!dayMetas.length) return false;
  const release = releaseMeta.record;
  const tieKey = getTieKey(releaseMeta);
  if (dayMetas.some(other => getTieKey(other) === tieKey)) return true;
  if (release.measurementId && dayMetas.some(other => other.record.measurementId === release.measurementId)) return true;
  if (!isDayOnlyTimestamp(release.assessedAt)) return false;
  const reportKey = JSON.stringify(numericReportFields(release));
  if (dayMetas.some(other => JSON.stringify(numericReportFields(other.record)) === reportKey)) return true;
  if (isQualifyingReport(release.report)) return dayMetas.some(other => isQualifyingReport(other.record.report));
  return dayMetas.some(other => other.record.report?.coverage === release.report?.coverage);
}

function dailyPreparedQualityRecords(records, finiteOnly = false) {
  const prepared = [];
  for (const record of records) {
    const meta = prepareQualityRecord(record);
    if (finiteOnly && !Number.isFinite(meta.assessedMs)) continue;
    prepared.push(meta);
  }
  prepared.sort(comparePreparedRecords);
  const nonReleaseByDay = new Map();
  const releaseByDay = new Map();
  for (const meta of prepared) {
    meta.record = { ...meta.record, category: meta.normalizedCategory };
    const key = `${meta.normalizedCategory}|${meta.utcDay}`;
    if (meta.isRelease) {
      releaseByDay.set(key, meta);
    } else {
      let list = nonReleaseByDay.get(key);
      if (!list) {
        list = [];
        nonReleaseByDay.set(key, list);
      }
      list.push(meta);
    }
  }
  const survivingReleases = new Set();
  for (const [key, releaseMeta] of releaseByDay) {
    const dayMetas = nonReleaseByDay.get(key) || [];
    if (!releaseCoveredByDayPrepared(releaseMeta, dayMetas)) survivingReleases.add(releaseMeta);
  }
  return prepared.filter(meta => !meta.isRelease || survivingReleases.has(meta));
}

/**
 * Normalize categories, deduplicate a local or peer run against its same-day
 * release snapshot (`.quality.json`) so published evidence is never counted
 * twice, and return remaining runs in ascending order. Distinct local runs
 * from the same UTC day stay intact so `selectCategoryWindow` can apply
 * qualification and slice superseding across all of them.
 */
export function dailyQualityRecords(records) {
  return dailyPreparedQualityRecords(records).map(meta => meta.record);
}

export function compareQualityRecords(a, b) {
  const aDate = DATE_ONLY_RE.test(a.assessedAt);
  const bDate = DATE_ONLY_RE.test(b.assessedAt);
  const timeA = Date.parse(a.assessedAt);
  const timeB = Date.parse(b.assessedAt);
  const dayA = utcDayFromMs(timeA, a.assessedAt);
  const dayB = utcDayFromMs(timeB, b.assessedAt);
  return dayA.localeCompare(dayB) || (aDate !== bDate ? (aDate ? -1 : 1) : 0)
    || timeA - timeB
    || qualityTieKey(a).localeCompare(qualityTieKey(b))
    || Number(!a.sourcePeerId && !a.sourcePeerName) - Number(!b.sourcePeerId && !b.sourcePeerName);
}

/** Stable numeric tie-break shared by local, peer and checked-in records. */
export function qualityTieKey(record) {
  const value = record.assessedAt;
  const time = Date.parse(value);
  const assessedAt = DATE_ONLY_RE.test(value) || !Number.isFinite(time) ? value : new Date(time).toISOString();
  return createHash('sha256').update(JSON.stringify([assessedAt, ...numericReportFields(record)])).digest('hex');
}

/** How many repository hashes one `repositories=` pull may name. */
export const QUALITY_FEDERATION_MAX_REPOSITORIES = 100;

const repositoryHash = z.string().regex(/^[a-f0-9]{64}$/);

export const appQualityFederationQuerySchema = appQualityHistoryQuerySchema.extend({
  // v1 single-app pull. The response stays `{ schemaVersion, repository, measurements }`.
  repository: repositoryHash.optional(),
  // One pull for many apps. The response is `{ schemaVersion, repositories }` at the
  // same schema version. Absent on older callers, which keep the v1 body.
  repositories: z.string()
    .max(QUALITY_FEDERATION_MAX_REPOSITORIES * 64 + QUALITY_FEDERATION_MAX_REPOSITORIES - 1)
    .regex(/^[a-f0-9]{64}(,[a-f0-9]{64})*$/)
    .optional()
    .transform(value => (value ? value.split(',') : undefined)),
  // The categories the requesting install can parse, comma-separated. Absent on
  // a request from an install that predates it — see FEDERATION_LEGACY_CATEGORIES.
  categories: z.string().max(4000).regex(/^[a-z0-9-]+(,[a-z0-9-]+)*$/).optional()
    .transform(value => (value ? value.split(',') : undefined)),
}).refine(query => !(query.repository && query.repositories), {
  message: 'Use repository or repositories, not both',
  path: ['repositories'],
});
