/** Stitch app-wide decision contract, bounded cohort identity. */
import { createHash } from 'node:crypto';
import { z } from './schema/index.js';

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
