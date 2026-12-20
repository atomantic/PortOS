/**
 * versioned extended Deep execution and historical certification classification.
 */

/** Deep execution policy; absent markers on saved Deep records remain historical. */
export const EXTENDED_AUDIT_WORKFLOW = 'extended-v1';

/**
 * Non-throwing contract check for auditDepth/auditWorkflow/deepAuditId.
 * Returns an error message, or null when the combination is valid. Historical
 * checkpoints (Deep + deepAuditId without a workflow) are only valid when
 * `allowHistoricalCheckpoint` is set (reading saved work, never creating).
 */
export function findAuditMetadataError(meta, { allowHistoricalCheckpoint = false } = {}) {
  meta ??= {};
  if (meta.auditWorkflow != null && meta.auditWorkflow !== EXTENDED_AUDIT_WORKFLOW) return 'Unsupported audit workflow version';
  if (meta.auditDepth !== 'deep') return meta.auditWorkflow != null ? 'Audit workflow requires Deep depth' : null;
  if (meta.auditWorkflow === EXTENDED_AUDIT_WORKFLOW && meta.deepAuditId) return 'Extended Deep cannot reuse a historical certification checkpoint';
  if (!allowHistoricalCheckpoint && meta.deepAuditId) return 'Historical Deep checkpoints are read-only; start a new Deep audit';
  return null;
}

export function auditWorkflow(meta = {}) {
  meta ??= {};
  const error = findAuditMetadataError(meta, { allowHistoricalCheckpoint: true });
  if (error) throw new Error(error);
  if (meta.auditDepth !== 'deep') return 'quick';
  return meta.auditWorkflow === EXTENDED_AUDIT_WORKFLOW ? EXTENDED_AUDIT_WORKFLOW : 'legacy';
}
export const isLegacyDeepAudit = (meta) => auditWorkflow(meta) === 'legacy';
/** A historical Deep agent's certification proof, from its result or metadata. */
export const deepAuditProof = (agent) => agent?.result?.deepAudit || agent?.metadata?.deepAudit || null;

/** Only call at creation boundaries, never when loading or resuming saved work. */
export function newAuditMetadata(meta = {}) {
  const error = findAuditMetadataError(meta);
  if (error) throw new Error(error);
  if (meta.auditDepth !== 'deep') return meta;
  return { ...meta, auditWorkflow: EXTENDED_AUDIT_WORKFLOW };
}

export const EXTENDED_AUDIT_INSTRUCTIONS = `## Deep audit — extended regular audit
This execution policy takes precedence over conflicting investigation limits in the category or saved/custom prompt below. Keep its category, safety, resource, validation, review and delivery requirements.
You are the only agent for this audit category. Do the whole audit yourself in this one run: do not delegate to sub-agents, parallel workers, agent workflows or fan-out tools, and do not queue follow-up runs or launch other categories. The pre-PR code review your delivery policy requires is not delegation; keep running it. A Deep run may take several hours; spend that time on investigation and on filing or fixing what you verify, rather than splitting the work.
Spend extra effort on a useful risk-based audit so the recorded score reflects the codebase's true state for this category: orient broadly, prioritize current runtime paths and high-impact failure modes, trace callers and dependencies, challenge plausible findings, and verify concrete behavior. Follow evidence into adjacent code where needed. Do not divide the repository into exhaustive file batches or require separate static/trace/challenge invocations.
Replace quick-mode caps such as investigating only five candidates, stopping after the first finding/fix, or an arbitrary short investigation window. In audit-and-fix mode, fix multiple worthwhile issues when supported by evidence; keep changes coherent and reviewable. Do not invent findings, force unrelated fixes into one PR, or exceed the configured resource limits. In file-issues mode, retain that delivery policy and report supported findings without silently switching to code changes.
Use normal test, independent-review and PR requirements for the work actually changed. Finish this run when the worthwhile investigation and authorized delivery are done, or report a concrete blocker or resource limit.
Write a final completion summary stating scope investigated, findings and fixes, validation actually run, delivery status, and remaining risks or untested areas. Record the usual QUALITY_AUDIT_JSON assessment honestly: partial coverage is valid, a successful run does not certify every file, and a scan count does not prove substantive review. Preserve a checkpoint of unfinished work when interrupted. No exhaustive coverage ledger or four-pass completion gate is required for this workflow.`;
