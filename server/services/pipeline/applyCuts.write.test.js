import { describe, expect, it, vi } from 'vitest';
import { applyCuts } from './applyCuts.js';
import { updateStagesWithLatest } from './issues.js';
import { collectManuscriptSections } from './arcPlanner.js';

vi.mock('./issues.js', () => ({ updateStagesWithLatest: vi.fn() }));
vi.mock('./arcPlanner.js', () => ({ collectManuscriptSections: vi.fn() }));

const anchorQuote = 'A redundant paragraph that repeats information from earlier.';
const expectedStage = { input: 'notes', output: `Dawn.\n\n${anchorQuote}\n\nDusk.`, lastRunId: 'draft' };
const target = { issueId: 'issue-1', stageId: 'prose' };

describe('serialized cuts', () => {
  it('keeps the draft when an automatic cut would remove all of it', async () => {
    updateStagesWithLatest.mockClear();
    collectManuscriptSections.mockResolvedValueOnce([{ ...target, number: 1, content: anchorQuote }]);
    const result = await applyCuts('series-1', [{ ...target, anchorQuote, subtype: 'REDUNDANT' }], {
      expectedStage: { ...expectedStage, output: anchorQuote },
    });
    expect(result.applied).toBe(0);
    expect(updateStagesWithLatest).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 1],
    [{ lastRunId: 'newer' }, 0],
    [{ locked: true }, 0],
    [{ output: `Revised. ${expectedStage.output}` }, 0],
    [{ input: 'new notes' }, 0],
  ])('only counts a saved cut against the judged version with changes %j', async (change, count) => {
    const current = { ...expectedStage, ...change };
    collectManuscriptSections.mockResolvedValueOnce([{ ...target, number: 1, content: current.output }]);
    updateStagesWithLatest.mockImplementationOnce(async (_series, [update]) => {
      const patch = update.computeFn(current);
      if (!count) expect(patch).toEqual({});
      return [{ stage: { ...current, ...patch } }];
    });
    const result = await applyCuts('series-1', [{ ...target, anchorQuote, subtype: 'REDUNDANT' }], { expectedStage });
    expect(result.applied).toBe(count);
    expect(result.sections).toHaveLength(count);
    if (count) expect(result.sections[0].savedStage).toMatchObject({
      output: 'Dawn.\n\nDusk.', lastRunId: expect.stringMatching(/^cut-/),
    });
  });
});
