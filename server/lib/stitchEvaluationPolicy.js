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

// The model protocol uses short handles local to a single immutable app
// snapshot. They are not Stitch ranks/IDs or portable authorization tokens.
// Zero is an explicit no-selection choice; it is never a default.
const insightHandle = z.number().int().min(1).max(STITCH_EVALUATION_MAX_INSIGHTS);
const choiceHandle = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const reason = z.string().trim().min(1).max(1000);
export const stitchEvaluationModelOutputSchema = z.object({
  decisions: z.array(z.union([
    z.tuple([insightHandle, choiceHandle]),
    z.tuple([insightHandle, choiceHandle, reason]),
  ])).min(1).max(STITCH_EVALUATION_MAX_INSIGHTS),
}).strict();

/** Assign unique handles to every option, including held options, without
 * changing rank or availability. The mapping is reconstructed from exactly
 * the snapshot screened, stored and shown to the model, never from live data. */
export function stitchEvaluationHandles(cohort) {
  let nextChoice = 0;
  return cohort.map((item, index) => ({
    insightHandle: index + 1, item,
    choices: item.assessments.map(option => ({ choiceHandle: ++nextChoice, option })),
  }));
}

/** Whole-app model protocol -> existing exact-ID executor contract. No partial
 * response, inferred choice, duplicate insight, or cross-insight handle. A
 * normal recommended choice needs no model rationale; deviations and any
 * high-risk selection require an explicit one. */
export function expandStitchEvaluationModelOutput(payload, cohort) {
  const parsed = stitchEvaluationModelOutputSchema.safeParse(payload);
  if (!parsed.success || !Array.isArray(cohort) || parsed.data.decisions.length !== cohort.length) return null;
  const rows = stitchEvaluationHandles(cohort);
  const seen = new Set();
  const decisions = [];
  for (const [handle, choice, rationale] of parsed.data.decisions) {
    const row = rows[handle - 1];
    if (!row || seen.has(handle)) return null;
    seen.add(handle);
    const { item } = row;
    const option = row.choices.find(entry => entry.choiceHandle === choice)?.option;
    const eligible = item.assessments.some(entry => entry.selectable === true);
    if (choice !== 0 && (!option || option.selectable !== true)) return null;
    const needsRationale = choice === 0 ? eligible : option.rank !== 1 || option.axes?.risk?.level === 'HIGH';
    if (needsRationale && !rationale) return null;
    decisions.push({
      workspaceId: item.workspaceId, insightId: item.insightId,
      assessmentId: option?.itemId ?? null,
      rationale: rationale || (choice === 0
        ? 'Server note: no selectable assessment; the evaluator explicitly skipped this insight.'
        : 'Server note: the evaluator explicitly selected the recommended assessment; no additional rationale was supplied.'),
    });
  }
  // Defense in depth: preserve the complete exact-ID contract and the
  // executor's separate validation against the original screened snapshot.
  return validateStitchEvaluationOutput({ decisions }, cohort);
}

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
