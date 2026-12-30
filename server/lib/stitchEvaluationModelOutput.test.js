/** Compact evaluator protocol must never infer or partially admit a choice. */
import { describe, expect, it } from 'vitest';
import { expandStitchEvaluationModelOutput, stitchEvaluationModelOutputSchema } from './stitchEvaluationPolicy.js';

const cohort = [
  { workspaceId: 'w1', insightId: 'same-insight', assessments: [
    { itemId: 'default-one', rank: 1, selectable: true, axes: { risk: { level: 'LOW' } } },
    { itemId: 'alternative-one', rank: 2, selectable: true, axes: { risk: { level: 'MEDIUM' } } },
    { itemId: 'held-one', rank: 3, selectable: false },
  ] },
  { workspaceId: 'w2', insightId: 'same-insight', assessments: [
    { itemId: 'high-default', rank: 1, selectable: true, axes: { risk: { level: 'HIGH' } } },
  ] },
  { workspaceId: 'w2', insightId: 'held', assessments: [] },
];
const highReason = 'Durable correction outweighs the migration risk.';
const valid = [[1, 1], [2, 4, highReason], [3, 0]];
const expand = decisions => expandStitchEvaluationModelOutput({ decisions }, cohort);

describe('compact Stitch model choices', () => {
  it('expands out-of-order explicit handles to exact workspace-scoped identities', () => {
    expect(expand([valid[2], valid[0], valid[1]])).toEqual([
      { workspaceId: 'w2', insightId: 'held', assessmentId: null, rationale: expect.stringMatching(/^Server note:/) },
      { workspaceId: 'w1', insightId: 'same-insight', assessmentId: 'default-one', rationale: expect.stringMatching(/^Server note:/) },
      { workspaceId: 'w2', insightId: 'same-insight', assessmentId: 'high-default', rationale: highReason },
    ]);
    expect(expand([[1, 2, 'More narrowly addresses the real defect.'], valid[1], valid[2]])[0].assessmentId).toBe('alternative-one');
  });

  it.each([
    ['incomplete', valid.slice(0, 2)],
    ['duplicate insight', [valid[0], valid[0], valid[2]]],
    ['cross-insight option', [[1, 4, highReason], valid[1], valid[2]]],
    ['unknown insight', [[9, 1], valid[1], valid[2]]],
    ['unknown choice', [[1, 99], valid[1], valid[2]]],
    ['nonselectable choice', [[1, 3, 'Do it'], valid[1], valid[2]]],
    ['string handle', [['1', 1], valid[1], valid[2]]],
    ['fractional handle', [[1, 1.5], valid[1], valid[2]]],
    ['negative handle', [[1, -1], valid[1], valid[2]]],
    ['null instead of explicit zero', [[1, null], valid[1], valid[2]]],
    ['missing alternate rationale', [[1, 2], valid[1], valid[2]]],
    ['missing high-risk default rationale', [valid[0], [2, 4], valid[2]]],
    ['missing voluntary skip rationale', [[1, 0], valid[1], valid[2]]],
    ['empty rationale', [[1, 0, '   '], valid[1], valid[2]]],
    ['extra fields', [[1, 1, 'Reason', 'extra'], valid[1], valid[2]]],
    ['old opaque IDs', [{ workspaceId: 'w1', insightId: 'same-insight', assessmentId: 'default-one', rationale: 'Reason' }, valid[1], valid[2]]],
  ])('rejects %s as a whole', (_label, decisions) => expect(expand(decisions)).toBeNull());

  it('rejects extra payload fields and does not accept a structurally invalid legacy output', () => {
    expect(expandStitchEvaluationModelOutput({ decisions: valid, extra: true }, cohort)).toBeNull();
    expect(stitchEvaluationModelOutputSchema.safeParse({ decisions: [null] }).success).toBe(false);
  });

  it('rejects duplicate canonical insight IDs even if the numbered rows are complete', () => {
    const invalidCohort = [cohort[0], { ...cohort[1], workspaceId: 'w1' }, cohort[2]];
    expect(expandStitchEvaluationModelOutput({ decisions: valid }, invalidCohort)).toBeNull();
  });
});
