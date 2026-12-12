import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tryReadFile } from '../../lib/fileUtils.js';
import { extractPipelineOutputSummary } from './agentLifecycle.js';
import { extractFinalSummary } from './agentSummaryExtraction.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...await importOriginal(), tryReadFile: vi.fn(),
}));
vi.mock('./agentSummaryExtraction.js', () => ({ extractFinalSummary: vi.fn() }));

const workspacePath = '/example/workspace';
const outputBuffer = 'Example agent output';
const finalSummary = 'Summary from output';
const taskForStage = (promptKey) => ({ metadata: { pipeline: { stages: [{ promptKey }] } } });

beforeEach(() => {
  tryReadFile.mockReset().mockResolvedValue('  Summary from review  \n');
  extractFinalSummary.mockReset().mockReturnValue(finalSummary);
});

describe('extractPipelineOutputSummary', () => {
  it.each([
    ['no pipeline', {}],
    ['no stage list', { metadata: { pipeline: {} } }],
    ['no current stage', { metadata: { pipeline: { currentStage: 1, stages: [{ promptKey: 'review' }] } } }],
  ])('returns null with %s', async (_scenario, task) => {
    await expect(extractPipelineOutputSummary(task, workspacePath, outputBuffer)).resolves.toBeNull();
    expect(tryReadFile).not.toHaveBeenCalled();
    expect(extractFinalSummary).not.toHaveBeenCalled();
  });

  it('uses the trimmed workspace review for the current review stage', async () => {
    const task = { metadata: { pipeline: { currentStage: 1, stages: [
      { promptKey: 'implement' }, { promptKey: 'review' },
    ] } } };

    await expect(extractPipelineOutputSummary(task, workspacePath, outputBuffer)).resolves.toBe('Summary from review');
    expect(tryReadFile).toHaveBeenCalledExactlyOnceWith(join(workspacePath, 'REVIEW.md'));
    expect(extractFinalSummary).not.toHaveBeenCalled();
  });

  it.each([
    ['an implement stage', 'implement', workspacePath],
    ['an implement stage with review in its key', 'review-implement', workspacePath],
    ['a review stage without a workspace', 'review', null],
  ])('uses the output summary without reading a review for %s', async (_scenario, promptKey, workspace) => {
    await expect(extractPipelineOutputSummary(taskForStage(promptKey), workspace, outputBuffer)).resolves.toBe(finalSummary);
    expect(tryReadFile).not.toHaveBeenCalled();
    expect(extractFinalSummary).toHaveBeenCalledExactlyOnceWith(outputBuffer);
  });

  it.each([
    ['empty', ''],
    ['blank', ' \n '],
    ['missing', null],
  ])('uses the output summary when the workspace review is %s', async (_scenario, content) => {
    tryReadFile.mockResolvedValueOnce(content);

    await expect(extractPipelineOutputSummary(taskForStage('review'), workspacePath, outputBuffer)).resolves.toBe(finalSummary);
    expect(tryReadFile).toHaveBeenCalledExactlyOnceWith(join(workspacePath, 'REVIEW.md'));
    expect(extractFinalSummary).toHaveBeenCalledExactlyOnceWith(outputBuffer);
  });
});
