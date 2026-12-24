import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('./apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('./perpetualWork.js', () => ({ detectActionableWork: vi.fn() }));
vi.mock('./scheduledStepInvoke.js', () => ({ resolveScheduledStep: vi.fn() }));
import { getAppById } from './apps.js';
import { detectActionableWork } from './perpetualWork.js';
import { resolveScheduledStep } from './scheduledStepInvoke.js';
import { probeSequenceDrain, sequenceStepShapeReason } from './scheduledStepDrain.js';

const drain = {
  id: 'drain', runOnce: true, drain: true,
  taskRef: { kind: 'builtin', taskType: 'claim-issue', appId: 'app-1' },
  overrides: { params: { issueExcludeLabels: ['step-hold'] } },
};
const resolved = { ref: drain.taskRef, interval: { perpetual: true, taskMetadata: { issueAuthorFilter: 'self', issueExcludeLabels: ['saved-hold'] } } };
const probe = () => probeSequenceDrain(drain, { catalog: {}, ignoreTaskId: 'finishing' });

beforeEach(() => {
  vi.clearAllMocks();
  resolveScheduledStep.mockResolvedValue(resolved);
  getAppById.mockResolvedValue({ id: 'app-1', taskTypeOverrides: { 'claim-issue': { taskMetadata: { issueAuthorFilter: 'collaborators' } } } });
  detectActionableWork.mockResolvedValue({ hasDetector: true, actionable: true });
});

it('looks for issues with the saved filters, narrowed by the app and then the step', async () => {
  expect(await probe()).toEqual({ job: drain });
  expect(detectActionableWork).toHaveBeenCalledWith('claim-issue', expect.objectContaining({ id: 'app-1' }), {
    issueAuthorFilter: 'collaborators', issueExcludeLabels: ['step-hold'], issueMinAgeMinutes: undefined, ignoreTaskId: 'finishing',
  });
});

it('is drained only when nothing is claimable and no claim is still running', async () => {
  detectActionableWork.mockResolvedValue({ hasDetector: true, actionable: false, inFlightCount: 1 });
  expect(await probe()).toEqual({ reason: 'sequence waiting for in-flight issue claims' });
  detectActionableWork.mockResolvedValue({ hasDetector: true, actionable: false, inFlightCount: 0 });
  expect(await probe()).toEqual({ drained: true });
});

it.each([
  ['an unavailable step', () => resolveScheduledStep.mockResolvedValue({ unavailable: { reason: 'Improvement is disabled' } }), 'Improvement is disabled'],
  ['a claim task that is not perpetual', () => resolveScheduledStep.mockResolvedValue({ ...resolved, interval: { perpetual: false } }), 'sequence drain requires perpetual claim-issue in Scheduled Tasks'],
  ['a missing app', () => getAppById.mockResolvedValue(null), 'sequence target app is unavailable'],
  ['a failed detector', () => detectActionableWork.mockResolvedValue({ hasDetector: true, transient: true, reason: 'forge offline' }), 'forge offline'],
])('holds, never reports drained, for %s', async (_case, arrange, reason) => {
  arrange();
  expect(await probe()).toEqual({ reason });
});

it('walks only run-once app-scoped built-in steps', () => {
  expect(sequenceStepShapeReason(drain)).toBeNull();
  const refused = 'sequence steps must be run-once app scheduled tasks';
  expect(sequenceStepShapeReason({ ...drain, runOnce: false })).toBe(refused);
  expect(sequenceStepShapeReason({ ...drain, taskRef: { kind: 'custom', jobId: 'job-1' } })).toBe(refused);
  expect(sequenceStepShapeReason({ ...drain, taskRef: { ...drain.taskRef, appId: null } })).toBe(refused);
});
