import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const callLog = vi.hoisted(() => []);
vi.mock('./cosState.js', async importOriginal => ({
  ...await importOriginal(),
  ensureDirectories: vi.fn(async () => {}),
  loadState: vi.fn(async () => ({ running: false, config: {} })),
}));
vi.mock('../investigationDependencyWait.js', async importOriginal => ({
  ...await importOriginal(),
  reconcileInvestigationDependencies: vi.fn(async () => {}),
}));
vi.mock('../autonomousJobs.js', async importOriginal => ({
  ...await importOriginal(),
  recordJobExecution: vi.fn(async () => { callLog.push('record'); }),
}));
vi.mock('./cosJobScheduler.js', async importOriginal => ({
  ...await importOriginal(),
  clearSpawningJob: vi.fn(() => { callLog.push('clear'); }),
  registerSingleJobSchedule: vi.fn(async () => { callLog.push('register'); }),
  handleJobSpawnFailed: vi.fn(async () => { callLog.push('failed'); }),
}));

import { recordJobExecution } from '../autonomousJobs.js';
import { currentGitMutationLifetime, withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { init } from './cos.js';
import { cosEvents } from './cosEvents.js';
import { clearSpawningJob, handleJobSpawnFailed, registerSingleJobSchedule } from './cosJobScheduler.js';

const jobId = 'job-example';

beforeAll(async () => {
  await init();
});

beforeEach(() => {
  callLog.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('writes the execution before clearing the spawning guard and re-registering the schedule', async () => {
  const record = Promise.withResolvers();
  recordJobExecution.mockImplementationOnce(() => {
    callLog.push('record');
    return record.promise;
  });

  cosEvents.emit('job:spawned', { jobId });
  // Let event-handler microtasks finish while the execution write is pending.
  await setImmediate();
  const pendingCalls = [...callLog];
  record.resolve();
  await setImmediate();

  expect(pendingCalls).toEqual(['record']);
  expect(callLog).toEqual(['record', 'clear', 'register']);
  expect(recordJobExecution).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(clearSpawningJob).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(registerSingleJobSchedule).toHaveBeenCalledExactlyOnceWith(jobId);
});

it('clears the spawning guard and re-registers even if recording fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recordJobExecution.mockImplementationOnce(async () => {
    callLog.push('record');
    throw new Error('execution write refused');
  });

  cosEvents.emit('job:spawned', { jobId });
  await setImmediate();

  expect(callLog).toEqual(['record', 'clear', 'register']);
  expect(clearSpawningJob).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(registerSingleJobSchedule).toHaveBeenCalledExactlyOnceWith(jobId);
});

it('forwards a failed dispatch to the scheduler', async () => {
  const reason = 'failed';
  const error = 'dispatch refused';
  cosEvents.emit('job:spawn-failed', { jobId, reason, error });
  await setImmediate();

  expect(callLog).toEqual(['failed']);
  expect(handleJobSpawnFailed).toHaveBeenCalledExactlyOnceWith(jobId, reason, error);
});

it('leaves a triggering Git mutation lifetime before re-arming scheduled jobs', async () => {
  const observed = {};
  registerSingleJobSchedule.mockImplementationOnce(async () => {
    observed['job:spawned'] = currentGitMutationLifetime();
  });
  handleJobSpawnFailed.mockImplementationOnce(async () => {
    observed['job:spawn-failed'] = currentGitMutationLifetime();
  });

  await withGitMutationLifetime(async () => {
    cosEvents.emit('job:spawned', { jobId });
    cosEvents.emit('job:spawn-failed', { jobId, reason: 'failed', error: 'boom' });
  });
  await setImmediate();

  expect(registerSingleJobSchedule).toHaveBeenCalledTimes(1);
  expect(handleJobSpawnFailed).toHaveBeenCalledTimes(1);
  expect(observed).toStrictEqual({
    'job:spawned': undefined,
    'job:spawn-failed': undefined,
  });
});
