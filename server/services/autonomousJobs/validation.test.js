import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/http/serverError.js';
import { saveJobs } from './store.js';

let data;
vi.mock('./store.js', () => ({
  loadJobs: vi.fn(async () => data),
  saveJobs: vi.fn(async (next) => { data.jobs = next.jobs; }),
}));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() } }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

const { assertValidJob } = await import('./validation.js');
const { createJob, updateJob } = await import('./crud.js');

const validAgent = (overrides = {}) => ({
  name: 'Agent job',
  type: 'agent',
  promptTemplate: 'Review open pull requests.',
  ...overrides,
});

const validShell = (overrides = {}) => ({
  name: 'Shell job',
  type: 'shell',
  command: 'echo hello',
  ...overrides,
});

const expectValidationError = (promiseOrFn) => {
  const check = (err) => {
    expect(err).toBeInstanceOf(ServerError);
    expect(err).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  };
  if (typeof promiseOrFn === 'function') {
    try {
      promiseOrFn();
      expect.unreachable('expected assertValidJob to throw');
    } catch (err) {
      check(err);
    }
    return undefined;
  }
  return promiseOrFn.then(
    () => { expect.unreachable('expected promise to reject'); },
    check,
  );
};

beforeEach(() => {
  data = { jobs: [] };
  vi.clearAllMocks();
});

describe('assertValidJob', () => {
  it('accepts valid agent and shell jobs', () => {
    expect(() => assertValidJob(validAgent(), { creating: true })).not.toThrow();
    expect(() => assertValidJob(validShell(), { creating: true })).not.toThrow();
    expect(() => assertValidJob(validAgent({ cronExpression: '0 9 * * 1' }), { creating: true })).not.toThrow();
    expect(() => assertValidJob(validAgent({
      cronSchedule: { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' },
    }), { creating: true })).not.toThrow();
  });

  it('rejects script job creation but allows keeping a script job on update', () => {
    expectValidationError(() => assertValidJob({ type: 'script' }, { creating: true }));
    expect(() => assertValidJob({ type: 'script' }, { creating: false })).not.toThrow();
  });

  it('requires a non-empty valid command for shell jobs', () => {
    expectValidationError(() => assertValidJob({ type: 'shell', command: '' }, { creating: true }));
    expectValidationError(() => assertValidJob({ type: 'shell', command: '   ' }, { creating: false }));
    expectValidationError(() => assertValidJob({ type: 'shell', command: 'rm -rf /' }, { creating: true }));
  });

  it('requires a non-empty promptTemplate for agent jobs (including default type)', () => {
    expectValidationError(() => assertValidJob({ type: 'agent' }, { creating: true }));
    expectValidationError(() => assertValidJob({ promptTemplate: '' }, { creating: true }));
    expectValidationError(() => assertValidJob({ type: 'agent', promptTemplate: '   ' }, { creating: false }));
  });

  it('validates cronExpression format and parseability', () => {
    expectValidationError(() => assertValidJob(validAgent({ cronExpression: 'invalid' }), { creating: true }));
    expectValidationError(() => assertValidJob(validAgent({ cronExpression: '0 9 * *' }), { creating: false }));
    expectValidationError(() => assertValidJob(validAgent({ cronExpression: '99 9 * * *' }), { creating: true }));
    expectValidationError(() => assertValidJob(validAgent({ cronExpression: '0 0 31 2 *' }), { creating: true }));
  });

  it('accepts leap-day cron in any year, reports field ranges, rejects impossible dates', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2025-03-01T00:00:00Z'));
      expect(() => assertValidJob(validAgent({ cronExpression: '0 0 29 2 *' }), { creating: true })).not.toThrow();
      expectValidationError(() => assertValidJob(validAgent({ cronExpression: '0 0 31 2 *' }), { creating: true }));
      expect(() => assertValidJob(validAgent({ cronExpression: '0 25 * * *' }), { creating: true })).toThrow(/hour/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates cronSchedule recurrence rules', () => {
    expectValidationError(() => assertValidJob(validAgent({
      cronSchedule: { frequency: 'weekly', interval: 2, weekdays: [], time: '02:00' },
    }), { creating: true }));
    expectValidationError(() => assertValidJob(validAgent({
      cronSchedule: { frequency: 'daily', time: '25:99' },
    }), { creating: false }));
  });
});

describe('service-level job validation without HTTP', () => {
  it('createJob rejects invalid jobs without saving', async () => {
    await expectValidationError(createJob({ name: 'Script', type: 'script' }));
    await expectValidationError(createJob({ name: 'No cmd', type: 'shell' }));
    await expectValidationError(createJob({ name: 'Bad cmd', type: 'shell', command: 'rm -rf /' }));
    await expectValidationError(createJob({ name: 'No prompt', type: 'agent' }));
    await expectValidationError(createJob(validAgent({ promptTemplate: '   ' })));
    await expectValidationError(createJob(validAgent({ cronExpression: 'not-a-cron' })));
    await expectValidationError(createJob(validAgent({ cronSchedule: { frequency: 'weekly', interval: 1, weekdays: [] } })));
    expect(saveJobs).not.toHaveBeenCalled();
  });

  it('updateJob validates the merged record and leaves storage untouched on failure', async () => {
    const storedAgent = { id: 'a1', ...validAgent() };
    const storedShell = { id: 's1', ...validShell() };
    data = { jobs: [storedAgent, storedShell] };

    await expectValidationError(updateJob('a1', { promptTemplate: '' }));
    await expectValidationError(updateJob('a1', { promptTemplate: '   ' }));
    await expectValidationError(updateJob('s1', { type: 'agent' }));
    await expectValidationError(updateJob('s1', { command: '' }));
    await expectValidationError(updateJob('s1', { command: 'rm -rf /' }));
    await expectValidationError(updateJob('a1', { cronExpression: 'bad cron' }));
    await expectValidationError(updateJob('a1', { cronSchedule: { frequency: 'daily', time: '99:00' } }));
    await expectValidationError(updateJob('a1', { type: 'script' }));

    expect(saveJobs).not.toHaveBeenCalled();
    expect(data.jobs[0]).toEqual(storedAgent);
    expect(data.jobs[1]).toEqual(storedShell);
  });

  it('updateJob allows switching shell to agent when a promptTemplate is provided', async () => {
    data = { jobs: [{ id: 's1', ...validShell() }] };
    const updated = await updateJob('s1', { type: 'agent', promptTemplate: 'Now an agent job', command: '' });
    expect(updated).toMatchObject({ type: 'agent', promptTemplate: 'Now an agent job', command: null });
    expect(saveJobs).toHaveBeenCalledTimes(1);
  });

  it.each([
    { auditWorkflow: 'extended-v1' },
    { auditDepth: 'quick', auditWorkflow: 'extended-v1' },
    { auditDepth: 'deep', deepAuditId: 'old-checkpoint' },
    { auditDepth: 'deep', auditWorkflow: 'extended-v1', deepAuditId: 'old-checkpoint' },
  ])('assertValidJob rejects invalid audit taskMetadata %j', (taskMetadata) => {
    expectValidationError(() => assertValidJob(validAgent({ taskMetadata })));
  });

  it.each([{ auditDepth: 'deep', auditWorkflow: 'extended-v1' }, { auditDepth: 'deep' }, { auditDepth: 'quick' }])(
    'assertValidJob accepts valid audit taskMetadata %j', (taskMetadata) => {
      expect(() => assertValidJob(validAgent({ taskMetadata }))).not.toThrow();
    });
});
