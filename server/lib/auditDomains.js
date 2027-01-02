/** Active audit domains and the retired task IDs whose findings they cover. */

/** The score of a category whose newest scan left no counted finding open. */
export const QUALITY_CLEAN_SCORE = 100;

/** A category under this has a counted finding open: batches can pick it and its next scan re-checks it. */
export const QUALITY_HEALTHY_THRESHOLD = 85;

/** Maximum length of a recorded `AUDIT_SLICE` string across storage and prompt preload. */
export const MAX_AUDIT_SLICE_CHARS = 500;

/**
 * The whole scoring rule, shared by the server, the audit prompt and the Quality tab: the worst
 * finding left open sets the score. Severity 1–3 is polish and costs nothing, so 100 never asks
 * for trifles, extra hardening or more process.
 */
export const QUALITY_SCORE_BANDS = Object.freeze([
  { severity: '0–3', upTo: 3, score: QUALITY_CLEAN_SCORE },
  { severity: '4', upTo: 4, score: 84 },
  { severity: '5', upTo: 5, score: 80 },
  { severity: '6', upTo: 6, score: 74 },
  { severity: '7', upTo: 7, score: 66 },
  { severity: '8', upTo: 8, score: 58 },
  { severity: '9–10', upTo: 10, score: 40 },
]);

/** The table's score for a worst open severity (0–10); `null` when the severity is unknown. */
export function scoreForWorstSeverity(severity) {
  if (!Number.isFinite(severity)) return null;
  return QUALITY_SCORE_BANDS.find(({ upTo }) => severity <= upTo)?.score ?? null;
}

/**
 * Audit key suffix of an issue that holds only polish (`<!-- portos-audit:<category>:polish -->`).
 * Such an issue can stay open without holding a score down.
 */
export const POLISH_AUDIT_KEY = 'polish';

// Fold scheduled work into domains. Historical measurements retain their original series IDs.
export const CONSOLIDATED_AUDIT_DOMAINS = Object.freeze({
  'architecture-maintainability': {
    label: 'Architecture and maintainability', members: ['code-quality', 'better-structural-drift', 'module-hygiene', 'typing'],
    mission: 'Find structural defects in module ownership, contracts, types and duplicated sources of truth that make real changes unreliable. End the completion summary with a ranked Recommended next audits list when another domain owns actionable follow-up. Leave local simplification of otherwise sound code to code-simplification.',
    issueLabel: 'code-quality',
    doWorkRequiresWorktree: true,
  },
  'code-simplification': {
    label: 'Code simplification', members: ['simplify', 'over-engineering', 'better-complexity', 'better-cognitive-load'],
    mission: 'Find dead paths, excessive branching, hard-to-follow code and abstractions whose cost exceeds the problem they solve. Preserve observable behavior. Keep comments that explain invariants, safety rationale, external contracts, and justified workarounds. Preserve licenses, tool directives, and meaningful type or JSDoc metadata.',
    issueLabel: 'code-quality',
    doWorkRequiresWorktree: true,
  },
  'ui-runtime-bugs': {
    label: 'Application and UI runtime bugs', members: ['app-bugs', 'ui-bugs', 'console-errors', 'ui-lifecycle'],
    mission: 'Reproduce incorrect behavior in ordinary application workflows. Include server and client behavior, browser errors and UI lifecycle faults where the repository provides those surfaces.',
    issueLabel: 'bug',
  },
  'reliability-error-handling': {
    label: 'Reliability and error handling', members: ['error-handling', 'better-runtime-safety', 'reliability', 'workflow-recovery', 'observability'],
    mission: 'Exercise failures and recovery. Trace error propagation, async failures, degraded dependencies, retries and restart behavior. Verify the operator can diagnose and recover the failed workflow.',
    issueLabel: 'resilience',
  },
  'data-integrity-safety': {
    label: 'Data integrity and safety', members: ['data-safety', 'data-integrity', 'upgrade-rehearsal'],
    mission: 'Trace persisted data through writes, migrations, backup and restore. Check for loss, incorrect joins, dropped records or destructive upgrades. For an executed upgrade or restore rehearsal, use fixture-based scratch installs and isolated test databases. Keep live data out of the rehearsal.',
    issueLabel: 'data-safety',
  },
  'test-quality-coverage': {
    label: 'Test quality and coverage', members: ['test-coverage', 'better-test-quality'],
    mission: 'Check for a repository testing strategy doc first (for example docs/TESTING_STRATEGY.md, TESTING_STRATEGY.md, or testing strategy guidance in CONTRIBUTING.md/AGENTS.md) and honor its explicit PR/scheduled tiering, fix-forward boundaries and excluded test patterns. When the repository reports what its CI failures turned out to be (for example npm run audit:ci-outcomes), start from that report: its tests that only failed on intended changes are candidates to rewrite or delete, and each real bug a test caught is a candidate for the coding rule or review step that would catch it next time. Then identify important behavior within scope that can break without a test, rule or review step noticing, and tests that pass despite a broken contract. Prefer a public-boundary test that fails on the defect.',
    issueLabel: 'tests',
  },
  'performance-efficiency': {
    label: 'Performance and resource efficiency', members: ['performance', 'cost-efficiency'],
    mission: 'Measure real latency, redundant work, resource use and provider costs. Verify a candidate improvement with the same workload.',
    issueLabel: 'performance',
  },
  'infrastructure-environment': {
    label: 'Infrastructure and development environment', members: ['infrastructure', 'better-dev-environment'],
    mission: 'Inspect deployment, CI and developer setup for reproducible build, configuration and host-resource problems. Check deployment-only surfaces only when present. For CI, report a sample window and count, execution frequency, summed runner time, and critical path. Attribute measured avoidable runner time to triggers, duplicate work, serialization, or cache and artifact cost. Compare representative required-check behavior and preserve essential correctness/security coverage.',
    issueLabel: 'infrastructure',
  },
  'design-usability': {
    label: 'Design and usability', members: ['design', 'ux', 'mobile-responsive'],
    mission: 'Inspect real rendered workflows at supported viewport sizes for navigation, layout, interaction and visual hierarchy problems. Verify composition with a bounded sample of up to six screenshots across representative views. Preserve authored theme identity and keep subjective aesthetic suggestions unscored. Accessibility compliance has its own audit.',
    issueLabel: 'ux',
    requiresCapability: 'ui',
  },
  'documentation-content': {
    label: 'Documentation and product copy', members: ['documentation', 'copy'],
    mission: 'Compare user-facing documentation, instructions and product copy against actual behavior. Prioritize misleading guidance and text that prevents users from completing a task.',
    issueLabel: 'documentation',
  },
});

// Single-purpose domains keep their established task identity and reporting contract.
export const ACTIVE_AUDIT_DOMAIN_IDS = Object.freeze([
  'security', 'privacy', 'accessibility', 'api-contract', 'better-dependency-freedom', 'feature-completeness',
  ...Object.keys(CONSOLIDATED_AUDIT_DOMAINS),
]);

export const AUDIT_DOMAIN_ALIASES = Object.freeze(Object.fromEntries(
  Object.entries(CONSOLIDATED_AUDIT_DOMAINS).flatMap(([domain, { members }]) => members.map(id => [id, domain]))
));

export const LEGACY_AUDIT_TASK_TYPE_ALIASES = Object.freeze({ 'react-lifecycle': 'ui-lifecycle' });
export const normalizeAuditTaskType = taskType => Object.hasOwn(LEGACY_AUDIT_TASK_TYPE_ALIASES, taskType)
  ? LEGACY_AUDIT_TASK_TYPE_ALIASES[taskType] : taskType;

export function auditDomainFor(taskType) {
  const profile = normalizeAuditTaskType(taskType);
  return Object.hasOwn(AUDIT_DOMAIN_ALIASES, profile) ? AUDIT_DOMAIN_ALIASES[profile] : profile;
}

// Audits whose findings must never be narrowed by feature priority: a dormant feature still ships its security,
// privacy and data-loss defects. Decided by domain, not task id, so the folded task ids stay exempt.
export const PRIORITY_EXEMPT_AUDIT_DOMAINS = Object.freeze(['security', 'privacy', 'data-integrity-safety']);

export const isPriorityExemptAuditType = taskType => PRIORITY_EXEMPT_AUDIT_DOMAINS.includes(auditDomainFor(taskType));

/** Batch selection shared by interactive and scheduled quality runs. */
export const QUALITY_BATCH_SELECTIONS = ['all', 'missing', 'below-composite'];

export function selectQualityCategories(quality, selection) {
  if (!quality) return [];
  return (quality.categories || []).filter(category => {
    if (!QUALITY_BATCH_SELECTIONS.includes(selection)) return category.id === selection;
    if (category.applicable === false) return false;
    if (selection === 'all') return true;
    if (selection === 'below-composite') {
      return quality.score != null && category.score != null && category.coverage !== 'not-applicable'
        && category.score < QUALITY_HEALTHY_THRESHOLD && category.score < quality.score;
    }
    if (!category.stale && (category.coverage === 'not-applicable' || (category.coverage === 'unavailable' && category.assessedAt))) return false;
    return category.score == null || category.stale || category.coverage !== 'broad' || category.confidence === 'low';
  });
}
