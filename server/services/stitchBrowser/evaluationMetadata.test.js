import { describe, expect, it } from 'vitest';
import { parseEvaluationAssessments } from './evaluationMetadata.js';
import { validateStitchEvaluationOutput, stitchEvaluationFingerprint } from '../../lib/stitchEvaluationPolicy.js';

const entry = { workspaceId: 'workspace-1', loopId: 'loop-1', loopName: 'Improve quality' };
const root = 'workspaces/workspace-1';
const at = '2026-01-01T00:00:00Z';
const insight = { name: `${root}/insights/insight-1`, title: 'Fix sidebar', state: 'ACTIVE', goals: [`${root}/goals/loop-1`],
  description: { segments: [{ text: 'Sidebar needs contrast' }] }, updateTime: at };
const solution = (rank, overrides = {}) => ({ name: `${root}/assessments/item-${rank}`, title: `Option ${rank}`, insights: [insight.name],
  solutionSetInfo: { generationId: at, recommendedRank: rank }, spec: { summary: 'Summary', specMarkdown: 'Relevant design' },
  comparisonData: { axes: [{ value: { level: 'HIGH', justification: 'Value' } }, { scope: { level: 'SMALL', justification: 'Scope' } }, { risk: { level: 'MEDIUM', justification: 'Risk' } }] },
  createTime: at, updateTime: at, ...overrides });
const decide = assessmentId => ({ decisions: [{ workspaceId: entry.workspaceId, insightId: 'insight-1', assessmentId, rationale: 'Aligned with project goals' }] });

describe('app-wide Stitch assessment decisions', () => {
  it('retains all exact ranks, accepts an alternative or skip rather than assuming rank one', () => {
    const cohort = parseEvaluationAssessments(entry, [insight], [solution(3), solution(2), solution(1)]);
    expect(cohort[0].assessments.map(item => item.rank)).toEqual([1, 2, 3]);
    expect(validateStitchEvaluationOutput(decide('item-3'), cohort)).toEqual(decide('item-3').decisions);
    expect(validateStitchEvaluationOutput(decide('item-2'), cohort)).toEqual(decide('item-2').decisions);
    expect(validateStitchEvaluationOutput(decide(null), cohort)).toEqual(decide(null).decisions);
    expect(validateStitchEvaluationOutput(decide('unknown'), cohort)).toBeNull();
    expect(validateStitchEvaluationOutput({ decisions: [...decide(null).decisions, ...decide('item-2').decisions] }, cohort)).toBeNull();
    expect(validateStitchEvaluationOutput({ decisions: [] }, cohort)).toBeNull();
    expect(stitchEvaluationFingerprint(cohort)).not.toBe(stitchEvaluationFingerprint(parseEvaluationAssessments(entry, [insight], [solution(1), solution(2, { title: 'Changed' })])));
  });
  it('preserves every option in a realistic multi-loop-sized cohort without embedding full implementation plans', () => {
    const insights = Array.from({ length: 36 }, (_, index) => ({
      ...insight, name: `${root}/insights/insight-${index}`, title: `Improve area ${index}`,
    }));
    const markdown = 'A detailed implementation plan. '.repeat(190);
    const options = insights.flatMap((value, index) => [1, 2].map(rank => solution(rank, {
      name: `${root}/assessments/item-${index}-${rank}`, insights: [value.name],
      spec: { summary: `Focused improvement for area ${index}, alternative ${rank}`, specMarkdown: markdown },
    })));
    const cohort = parseEvaluationAssessments(entry, insights, options);
    expect(cohort).toHaveLength(36);
    expect(cohort.flatMap(item => item.assessments)).toHaveLength(72);
    expect(Buffer.byteLength(JSON.stringify(cohort))).toBeLessThan(96_000);
    expect(cohort[0].assessments[0]).toMatchObject({ summary: expect.any(String), specSha256: expect.stringMatching(/^[a-f0-9]{64}$/), axes: expect.any(Object) });
    expect(cohort[0].assessments[0]).not.toHaveProperty('spec');
    const amended = structuredClone(options);
    amended[0].spec.specMarkdown += '\nA late edit to the plan';
    expect(stitchEvaluationFingerprint(parseEvaluationAssessments(entry, insights, amended))).not.toBe(stitchEvaluationFingerprint(cohort));
    const decisions = cohort.map(item => ({ workspaceId: item.workspaceId, insightId: item.insightId, assessmentId: item.assessments[1].itemId, rationale: 'Prefer smaller scope' }));
    expect(validateStitchEvaluationOutput({ decisions }, cohort)).toEqual(decisions);
  });
  it('holds only the affected insight for missing, mixed, duplicate or ambiguous ranks; rejects duplicate or misbound identities', () => {
    for (const options of [[solution(2)], [solution(1), solution(2, { solutionSetInfo: { generationId: 'different', recommendedRank: 2 } })],
      [solution(1), solution(2, { title: 'Option 1' })], [solution(1), solution(2, { solutionSetInfo: { generationId: at } })],
      [solution(1), solution(2, { solutionSetInfo: { generationId: at, recommendedRank: 1 } })],
      [solution(1), solution(2, { solutionSetInfo: { generationId: at, recommendedRank: '2' } })]]) {
      const cohort = parseEvaluationAssessments(entry, [insight], options);
      expect(cohort[0]).toMatchObject({ rankStatus: 'ambiguous', unavailableReason: expect.stringContaining('ambiguous') });
      expect(cohort[0].assessments.every(option => !option.selectable)).toBe(true);
      expect(validateStitchEvaluationOutput(decide('item-1'), cohort)).toBeNull();
    }
    for (const options of [[solution(1), solution(1)], [solution(1, { insights: [`${root}/insights/other`] })]]) {
      expect(() => parseEvaluationAssessments(entry, [insight], options)).toThrow('recommendations-unverified');
    }
  });
  it('accepts the official list projection of ten insights and twenty coherent wholly unranked assessments without guessing ranks or descriptions', () => {
    const { description, ...projected } = insight;
    const insights = Array.from({ length: 10 }, (_, index) => ({ ...projected, name: `${root}/insights/insight-${index}`, title: `Insight ${index}` }));
    const options = insights.flatMap((value, index) => [1, 2].map(rank => solution(rank, {
      name: `${root}/assessments/item-${index}-${rank}`, insights: [value.name], solutionSetInfo: { generationId: at },
    })));
    const cohort = parseEvaluationAssessments(entry, insights, options);
    expect(cohort).toHaveLength(10);
    expect(cohort.flatMap(item => item.assessments)).toHaveLength(20);
    expect(cohort.every(item => item.description === null && item.rankStatus === 'unranked' && item.unavailableReason.includes('no default'))).toBe(true);
    expect(cohort.flatMap(item => item.assessments).every(option => option.rank === null && !option.selectable)).toBe(true);
    expect(stitchEvaluationFingerprint(parseEvaluationAssessments(entry, insights, options.toReversed()))).toBe(stitchEvaluationFingerprint(cohort));
    const decisions = cohort.map(item => ({ workspaceId: item.workspaceId, insightId: item.insightId, assessmentId: null, rationale: 'Unavailable' }));
    expect(validateStitchEvaluationOutput({ decisions }, cohort)).toEqual(decisions);
    decisions[0].assessmentId = cohort[0].assessments[0].itemId;
    expect(validateStitchEvaluationOutput({ decisions }, cohort)).toBeNull();
  });
  it('keeps the actual ten-insight plain-string projection and twenty unranked options without requiring detail GETs', () => {
    const projected = Array.from({ length: 10 }, (_, index) => {
      const id = `123e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`;
      return { ...insight, id, name: `${root}/insights/${id}`, description: `Area ${index}: ${'Improve the user experience by retaining accessible navigation and consistent controls. '.repeat(5).trim()}` };
    });
    const options = projected.flatMap((value, index) => [1, 2].map(rank => {
      const id = `223e4567-e89b-12d3-a456-${String(index * 2 + rank).padStart(12, '0')}`;
      return solution(rank, { id, name: `${root}/assessments/${id}`, insights: [value.name], solutionSetInfo: { generationId: at } });
    }));
    const cohort = parseEvaluationAssessments(entry, projected, options);
    expect(cohort).toHaveLength(10);
    expect(cohort.flatMap(item => item.assessments)).toHaveLength(20);
    expect(cohort.map(item => item.description)).toEqual(projected.map(item => item.description));
    expect(cohort.every(item => item.rankStatus === 'unranked' && item.assessments.every(option => !option.selectable))).toBe(true);
    const changed = structuredClone(projected);
    changed[0].description += ' A new criterion.';
    expect(stitchEvaluationFingerprint(parseEvaluationAssessments(entry, changed, options))).not.toBe(stitchEvaluationFingerprint(cohort));
  });
  it('normalizes plain and structured text identically while rejecting malformed, oversized or NUL-bearing descriptions', () => {
    const options = [solution(1), solution(2)];
    const plain = { ...insight, description: 'Sidebar needs contrast' };
    expect(parseEvaluationAssessments(entry, [plain], options)).toEqual(parseEvaluationAssessments(entry, [insight], options));
    expect(parseEvaluationAssessments(entry, [plain], options)[0].assessments.every(option => option.selectable)).toBe(true);
    for (const description of [42, true, [], {}, ' ', 'a'.repeat(8001), 'unsafe\0text', { segments: [{ text: 42 }] }]) {
      expect(() => parseEvaluationAssessments(entry, [{ ...insight, description }], options)).toThrow('recommendations-unverified');
    }
  });
  it('preserves ranked eligible peers alongside wholly unranked or ambiguous insight generations', () => {
    const second = { ...insight, name: `${root}/insights/insight-2` };
    const options = [solution(1), solution(2), solution(1, { name: `${root}/assessments/unranked-1`, insights: [second.name], solutionSetInfo: { generationId: at } }),
      solution(2, { name: `${root}/assessments/unranked-2`, insights: [second.name], solutionSetInfo: { generationId: at } })];
    const cohort = parseEvaluationAssessments(entry, [insight, second], options);
    expect(cohort[0].assessments.every(option => option.selectable)).toBe(true);
    expect(cohort[1].rankStatus).toBe('unranked');
    expect(cohort[1].assessments.every(option => !option.selectable)).toBe(true);
    const decisions = [...decide('item-2').decisions, { workspaceId: entry.workspaceId, insightId: 'insight-2', assessmentId: null, rationale: 'Unavailable' }];
    expect(validateStitchEvaluationOutput({ decisions }, cohort)).toEqual(decisions);
    expect(() => parseEvaluationAssessments(entry, [{ ...insight, description: {} }], options.slice(0, 2))).toThrow('recommendations-unverified');
  });
  it('applies only explicit known engineering-risk eligibility for each policy, preserving all options', () => {
    const options = [solution(1), solution(2), solution(3), solution(4)];
    for (const [index, risk] of ['LOW', 'MEDIUM', 'HIGH', 'UNKNOWN'].entries()) options[index].comparisonData.axes[2].risk.level = risk;
    for (const [policy, expected] of [['conservative', [true, false, false, false]], ['balanced', [true, true, false, false]], ['long-term-correctness', [true, true, true, false]]]) {
      const cohort = parseEvaluationAssessments(entry, [insight], options, policy);
      expect(cohort[0].assessments.map(item => item.selectable)).toEqual(expected);
      expect(validateStitchEvaluationOutput(decide('item-4'), cohort)).toBeNull();
      expect(Boolean(validateStitchEvaluationOutput(decide('item-3'), cohort))).toBe(policy === 'long-term-correctness');
    }
  });
  it('a prior task on any option excludes all alternatives; unknown or high risk is never selectable', () => {
    const cohort = parseEvaluationAssessments(entry, [insight], [solution(1, { taskCreated: true }), solution(2)]);
    expect(cohort[0].assessments.every(item => !item.selectable)).toBe(true);
    expect(validateStitchEvaluationOutput(decide('item-2'), cohort)).toBeNull();
    const high = solution(1);
    high.comparisonData.axes[2].risk.level = 'HIGH';
    expect(validateStitchEvaluationOutput(decide('item-1'), parseEvaluationAssessments(entry, [insight], [high]))).toBeNull();
  });
});
