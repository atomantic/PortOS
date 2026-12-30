/** Stitch app-wide decision contract, bounded cohort identity. */
import { createHash } from 'node:crypto';
import { z } from './schema/index.js';

export const STITCH_EVALUATION_POLICIES = Object.freeze(['conservative', 'balanced', 'long-term-correctness']);
export const DEFAULT_STITCH_EVALUATION_POLICY = 'balanced';
export const stitchEvaluationPolicySchema = z.enum(STITCH_EVALUATION_POLICIES);
const ALLOWED_RISKS = Object.freeze({
  conservative: Object.freeze(['LOW']),
  balanced: Object.freeze(['LOW', 'MEDIUM']),
  'long-term-correctness': Object.freeze(['LOW', 'MEDIUM', 'HIGH']),
});
export const stitchRiskAllowed = (policy, risk) => ALLOWED_RISKS[policy]?.includes(risk) === true;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const STITCH_EVALUATION_MAX_INSIGHTS = 256;
export const STITCH_EVALUATION_MAX_COHORT_BYTES = 384_000;
// A complete response must cover every insight in the prepared cohort. A skip
// is only a local judgment; never a remote dismiss or mutation.
export const stitchEvaluationOutputSchema = z.object({
  decisions: z.array(z.object({
    workspaceId: id,
    insightId: id,
    assessmentId: id.nullable(),
    rationale: z.string().trim().min(1).max(1000),
  }).strict()).min(1).max(STITCH_EVALUATION_MAX_INSIGHTS),
}).strict();

export const STITCH_EVALUATION_POLICY_PROMPTS = Object.freeze({
  conservative: 'Conservative: only low known engineering-risk options, prioritize small safe incremental improvements.',
  balanced: 'Balanced: low or medium known engineering-risk options, prefer evidence-based improvements with proportionate scope.',
  'long-term-correctness': 'Long-term correctness: low, medium or high known engineering-risk options may be eligible. Favor solving the underlying design or root cause over symptomatic band-aids when repository evidence supports the durable benefit. Explain why the expected benefit justifies high engineering risk and identify the main tradeoff. Skip if evidence is insufficient. This is not permission to bypass security, privacy, or any action boundary.',
});
const insightKey = value => `${value.workspaceId}/${value.insightId}`;

/** Validate the entire result before admitting ANY selection. No partial
 * acceptance, inferred identities, duplicate insights, or automatic fallback. */
export function validateStitchEvaluationOutput(payload, cohort) {
  const parsed = stitchEvaluationOutputSchema.safeParse(payload);
  if (!parsed.success || !Array.isArray(cohort) || cohort.length !== parsed.data.decisions.length) return null;
  const expected = new Map(cohort.map(item => [insightKey(item), item]));
  if (expected.size !== cohort.length) return null;
  const seen = new Set();
  for (const decision of parsed.data.decisions) {
    const key = insightKey(decision);
    const item = expected.get(key);
    if (!item || seen.has(key) || (decision.assessmentId !== null
      && !item.assessments.some(assessment => assessment.itemId === decision.assessmentId && assessment.selectable === true))) return null;
    seen.add(key);
  }
  return parsed.data.decisions;
}

/** Cohort fingerprint includes every candidate's generation, rank, text and
 * risk metadata, not just the selected ID. Call with canonical sorted data. */
export const stitchEvaluationFingerprint = cohort => createHash('sha256').update(JSON.stringify(cohort)).digest('hex');
