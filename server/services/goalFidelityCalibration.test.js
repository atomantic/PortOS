/**
 * The false-positive report at its public boundary: an overturned goal-fidelity
 * finding in → `overturned` stamped on the judged run(s) out, and nothing queued
 * (#21612). Archived runs are stamped through the archive writer.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const getAgentsWithArchive = vi.fn();
const updateAgent = vi.fn();
const loadAgentIndex = vi.fn();
const writeArchivedAgentMetadata = vi.fn();
const getAgentDir = vi.fn((id, date) => `/archive/${date}/${id}`);

vi.mock('./cos/cosAgentHistory.js', () => ({ getAgentsWithArchive }));
vi.mock('./cos/cosAgentLifecycle.js', () => ({ updateAgent }));
vi.mock('./cos/cosAgentIndex.js', () => ({ loadAgentIndex, writeArchivedAgentMetadata, getAgentDir }));

const { reportGoalFidelityFalsePositive } = await import('./goalFidelityCalibration.js');

const REPORT = {
  gap: 'work-outside-diff',
  detail: 'The cap already existed on the base branch; the run only added its test.',
  evidence: 'server/lib/retry.js:88',
  taskId: 'task-7',
};

beforeEach(() => {
  vi.clearAllMocks();
  getAgentsWithArchive.mockResolvedValue([]);
  updateAgent.mockResolvedValue({});
  loadAgentIndex.mockResolvedValue(new Map());
  writeArchivedAgentMetadata.mockResolvedValue(undefined);
});

describe('reportGoalFidelityFalsePositive', () => {
  it('stamps every judged run of the task without rewriting its verdict', async () => {
    getAgentsWithArchive.mockResolvedValue([
      { id: 'agent-1', taskId: 'task-7', result: { success: true, goalFidelity: { verdict: 'rethink', evidence: 'partial diff' } } },
      { id: 'agent-2', metadata: { taskId: 'task-7' }, result: { goalFidelity: { verdict: 'fix-first' } } },
      { id: 'agent-ship', taskId: 'task-7', result: { goalFidelity: { verdict: 'ship' } } },
    ]);

    const result = await reportGoalFidelityFalsePositive(REPORT);

    expect(result).toMatchObject({ stamped: true, runs: 2, gap: 'work-outside-diff' });
    expect(getAgentsWithArchive).toHaveBeenCalledWith({ taskIds: ['task-7'] });
    expect(updateAgent).toHaveBeenCalledTimes(2);
    expect(updateAgent).toHaveBeenCalledWith('agent-1', {
      result: {
        success: true,
        goalFidelity: {
          verdict: 'rethink',
          evidence: 'partial diff',
          overturned: { gap: 'work-outside-diff', at: expect.any(String) },
        },
      },
    });
    expect(writeArchivedAgentMetadata).not.toHaveBeenCalled();
  });

  it('stamps a run that only lives in the archive', async () => {
    getAgentsWithArchive.mockResolvedValue([
      { id: 'agent-old', taskId: 'task-7', status: 'completed', result: { goalFidelity: { verdict: 'rethink' } } },
    ]);
    updateAgent.mockResolvedValue(null);
    loadAgentIndex.mockResolvedValue(new Map([['agent-old', '2026-11-01']]));

    const result = await reportGoalFidelityFalsePositive(REPORT);

    expect(result).toMatchObject({ stamped: true, runs: 1 });
    expect(writeArchivedAgentMetadata).toHaveBeenCalledWith('/archive/2026-11-01/agent-old', expect.objectContaining({
      result: { goalFidelity: { verdict: 'rethink', overturned: { gap: 'work-outside-diff', at: expect.any(String) } } },
    }));
  });

  it('queues no task — the report is a stamp, not a calibration request', async () => {
    getAgentsWithArchive.mockResolvedValue([{ id: 'agent-1', taskId: 'task-7', result: { goalFidelity: { verdict: 'rethink' } } }]);
    const result = await reportGoalFidelityFalsePositive(REPORT);
    expect(result).not.toHaveProperty('taskId');
    expect(result).not.toHaveProperty('queued');
  });

  it('normalizes an unknown gap and still stamps it', async () => {
    getAgentsWithArchive.mockResolvedValue([{ id: 'a', taskId: 'task-7', result: { goalFidelity: { verdict: 'rethink' } } }]);
    const result = await reportGoalFidelityFalsePositive({ ...REPORT, gap: 'the-model-was-confused' });
    expect(result).toMatchObject({ stamped: true, gap: 'other' });
  });

  it('answers with a reason when no retained run carries a finding', async () => {
    const result = await reportGoalFidelityFalsePositive(REPORT);
    expect(result).toMatchObject({ stamped: false, runs: 0 });
    expect(result.reason).toMatch(/no retained run/);
  });

  it('answers with a reason when the report named no run', async () => {
    const result = await reportGoalFidelityFalsePositive({ gap: 'rubric-gap' });
    expect(result.stamped).toBe(false);
    expect(getAgentsWithArchive).not.toHaveBeenCalled();
  });

  it('still answers when one run cannot be stamped', async () => {
    getAgentsWithArchive.mockResolvedValue([
      { id: 'a', taskId: 'task-7', result: { goalFidelity: { verdict: 'rethink' } } },
      { id: 'b', taskId: 'task-7', result: { goalFidelity: { verdict: 'fix-first' } } },
    ]);
    updateAgent.mockRejectedValueOnce(new Error('state locked')).mockResolvedValueOnce({});
    expect(await reportGoalFidelityFalsePositive(REPORT)).toMatchObject({ stamped: true, runs: 1, failed: 1 });
  });

  it('keeps a failed lookup and a failed write distinct from an empty match set', async () => {
    getAgentsWithArchive.mockRejectedValue(new Error('EACCES'));
    expect((await reportGoalFidelityFalsePositive(REPORT)).reason).toMatch(/could not be read/);
    getAgentsWithArchive.mockResolvedValue([{ id: 'a', taskId: 'task-7', result: { goalFidelity: { verdict: 'rethink' } } }]);
    updateAgent.mockRejectedValue(new Error('state locked'));
    expect(await reportGoalFidelityFalsePositive(REPORT)).toMatchObject({ stamped: false, failed: 1, reason: expect.stringContaining('could not be marked') });
  });

  // The report block emits a curl whose fields are all `<…>` placeholders; an
  // agent running it verbatim must not stamp a run with the template as diagnosis.
  it('refuses the unfilled template with a reason naming what to send instead', async () => {
    const result = await reportGoalFidelityFalsePositive({
      gap: '<one of: truncated-diff | other>',
      detail: '<what the reviewer could not see, in one or two sentences>',
      evidence: '<file:line, commit, or PR that shows the objective WAS delivered>',
      taskId: 'task-7',
    });
    expect(result.stamped).toBe(false);
    expect(result.reason).toMatch(/unfilled template/);
    expect(result.reason).toContain('rubric-gap');
    expect(getAgentsWithArchive).not.toHaveBeenCalled();
  });
});

describe('archive index failures', () => {
  it('still stamps live runs when the archive index is unreadable', async () => {
    getAgentsWithArchive.mockResolvedValue([{ id: 'a', taskId: 'task-7', result: { goalFidelity: { verdict: 'rethink' } } }]);
    loadAgentIndex.mockRejectedValue(new Error('index unreadable'));
    expect(await reportGoalFidelityFalsePositive(REPORT)).toMatchObject({ stamped: true, runs: 1 });
  });
});
