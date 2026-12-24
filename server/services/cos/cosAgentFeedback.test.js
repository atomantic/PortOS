import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';


const mockCosState = vi.hoisted(() => ({
  // Use $TMPDIR (falls back to /tmp) rather than a hardcoded /private/tmp — the
  // latter exists on macOS (where /tmp symlinks to it) but not on Linux CI.
  agentsDir: `${process.env.TMPDIR || process.env.TEMP || process.env.TMP || '/tmp'}/portos-cos-feedback-test-${process.pid}`,
  state: null
}));

const mockAgentIndex = vi.hoisted(() => ({ entries: new Map() }));

vi.mock('./cosState.js', () => ({
  AGENTS_DIR: mockCosState.agentsDir,
  loadState: vi.fn(async () => mockCosState.state),
  saveState: vi.fn(),
  withStateLock: async (fn) => fn()
}));

vi.mock('./cosAgentIndex.js', () => ({
  loadAgentIndex: vi.fn(async () => mockAgentIndex.entries),
  writeArchivedAgentMetadata: (dir, agent) => writeFile(join(dir, 'metadata.json'), JSON.stringify(agent)),
  archivedRecordCacheEpoch: () => 0,
  getAgentDir: (agentId, dateBucket) => join(mockCosState.agentsDir, dateBucket || '', agentId)
}));

// The operator-action ledger's file backend writes under PATHS.data — re-root it
// at a temp dir so this suite never touches the developer's live `data/` tree
// (#3683/#3687). Everything else in fileUtils stays real (agent metadata I/O).
const ledgerRoot = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return mkdtempSync(joinPath(tmpdir(), 'portos-agent-feedback-ledger-'));
});
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  const { makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(actual, { dataRoot: ledgerRoot });
});

import { submitAgentFeedback } from './cosAgentFeedback.js';
import { cosEvents } from './cosEvents.js';
import { listUserActions } from '../userActions.js';

afterAll(async () => {
  await rm(mockCosState.agentsDir, { recursive: true, force: true });
  await rm(ledgerRoot, { recursive: true, force: true });
});

// ── Operator-action ledger (#5594) ──────────────────────────────────────────
//
// The hook lives in `submitAgentFeedback` rather than the HTTP route so every
// caller records the rating, and it runs AFTER the CoS state lock releases so a
// ledger write never holds that lock across I/O.
describe('submitAgentFeedback records the rating (#5594)', () => {
  beforeEach(async () => {
    mockCosState.state = {
      agents: {
        'agent-1': {
          id: 'agent-1',
          taskId: 'task-42',
          status: 'completed',
          completedAt: '2026-08-01T10:00:00.000Z',
          metadata: { taskType: 'user', taskDescription: 'Fix the failing render test' },
        },
      },
    };
    mockAgentIndex.entries = new Map();
    await rm(join(ledgerRoot, 'user-action-events.json'), { force: true });
  });

  it('writes a cos.agent.feedback row with the rating, comment, and derived task type', async () => {
    const result = await submitAgentFeedback('agent-1', { rating: 'negative', comment: 'Missed the root cause' });
    expect(result).toMatchObject({ success: true });
    // The internal feedbackData carrier must not leak into the caller's response.
    expect(result).not.toHaveProperty('feedbackData');

    const [event] = await listUserActions({ type: 'cos.agent.feedback' });
    expect(event).toMatchObject({
      actor: 'user',
      target: 'agent-1',
      targetName: 'Fix the failing render test',
      source: { service: 'cosAgentFeedback', fn: 'submitAgentFeedback' },
    });
    expect(event.payload).toMatchObject({
      agentId: 'agent-1',
      taskId: 'task-42',
      rating: 'negative',
      comment: 'Missed the root cause',
      // extractTaskType uses the canonical classifier from taskLearning/store.js,
      // which prioritizes taskType field and metadata patterns over description.
      taskType: 'user-task',
    });
    expect(event.dedupeKey).toBe(`cos.agent.feedback:agent-1:${event.happenedAt}`);
  });

  it('records nothing when the agent is not in a ratable state', async () => {
    mockCosState.state.agents['agent-1'].status = 'running';
    await expect(submitAgentFeedback('agent-1', { rating: 'positive' })).rejects.toThrow(/completed agents/);
    expect(await listUserActions({ type: 'cos.agent.feedback' })).toEqual([]);
  });

  it('saves a rating and comment on an archived run and announces it', async () => {
    const agent = {
      id: 'agent-archived', status: 'completed', completedAt: '2026-08-10T10:00:00.000Z', metadata: { taskType: 'user' },
    };
    const metadataPath = join(mockCosState.agentsDir, '2026-08-10', agent.id, 'metadata.json');
    await mkdir(join(metadataPath, '..'), { recursive: true });
    await writeFile(metadataPath, JSON.stringify(agent));
    mockCosState.state = { agents: {} };
    mockAgentIndex.entries.set(agent.id, '2026-08-10');
    const onFeedback = vi.fn();
    cosEvents.on('agent:feedback', onFeedback);

    const result = await submitAgentFeedback(agent.id, { rating: 'negative', comment: 'Example regression remained' })
      .finally(() => cosEvents.off('agent:feedback', onFeedback));

    const feedback = { rating: 'negative', comment: 'Example regression remained', submittedAt: expect.any(String) };
    expect(result.agent.feedback).toEqual(feedback);
    expect(JSON.parse(await readFile(metadataPath, 'utf8')).feedback).toEqual(feedback);
    expect(onFeedback).toHaveBeenCalledExactlyOnceWith({ agentId: agent.id, feedback });
  });
});
