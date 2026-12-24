import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCosJobSchema, updateCosJobSchema } from '../../lib/cos/cosValidation.js';

let data;
vi.mock('./store.js', () => ({
  loadJobs: vi.fn(async () => data),
  saveJobs: vi.fn(async (next) => { data.jobs = next.jobs; }),
}));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() } }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

const { createJob, updateJob, JOB_UPDATABLE_FIELDS } = await import('./crud.js');
const { getBuiltInJob } = await import('./defaults.js');

const sampleValues = {
  name: 'Parity job',
  description: 'A job used for schema parity',
  category: 'custom',
  type: 'agent',
  interval: 'daily',
  intervalMs: 86_400_000,
  scheduledTime: '09:30',
  scheduleAnchor: null,
  cronExpression: '0 9 * * 1',
  cronSchedule: { frequency: 'weekly', interval: 1, weekdays: [1], time: '09:30', anchorDate: '2026-01-05' },
  enabled: true,
  maintenance: true,
  whenDisabled: 'Maintenance checks are paused.',
  weekdaysOnly: true,
  priority: 'LOW',
  autonomyLevel: 'assistant',
  promptTemplate: 'Review the repository.',
  dataInputs: [],
  formFields: [],
  formValues: { topic: 'example' },
  command: null,
  triggerAction: null,
  providerId: 'example-provider',
  model: 'example-model',
  effort: 'high',
  executionOptions: { serviceTier: 'standard' },
  appId: 'example-app',
  taskMetadata: { useWorktree: true },
};

beforeEach(() => {
  data = { jobs: [] };
});

describe('autonomous job schema and CRUD parity', () => {
  it('allows every update schema field through the CRUD update boundary', () => {
    const schemaFields = Object.keys(updateCosJobSchema.shape);
    expect(JOB_UPDATABLE_FIELDS).toEqual(expect.arrayContaining(schemaFields));
  });

  it('persists every create schema field', async () => {
    const input = createCosJobSchema.parse(sampleValues);
    const created = await createJob(input);

    for (const field of Object.keys(createCosJobSchema.shape)) {
      expect(created).toHaveProperty(field);
      if (!['intervalMs', 'scheduleAnchor'].includes(field)) {
        expect(created[field]).toEqual(input[field]);
      }
    }
  });

  it('allows saving a stored script type but refuses type changes to or from script', async () => {
    const stored = { ...sampleValues, id: 'stored-script', type: 'script', scriptHandler: 'agent-data-cleanup' }
    data = { jobs: [stored] }
    const saved = await updateJob(stored.id, { type: 'script', name: 'Renamed script' })
    expect(saved).toMatchObject({ type: 'script', name: 'Renamed script' })
    await expect(updateJob(stored.id, { type: 'agent' })).rejects.toMatchObject({ status: 400 })

    const agent = await createJob(createCosJobSchema.parse(sampleValues))
    await expect(updateJob(agent.id, { type: 'script' })).rejects.toMatchObject({ status: 400 })
  });

  it('preserves omitted fields and applies explicit null clears on update', async () => {
    const created = await createJob(createCosJobSchema.parse({
      ...sampleValues,
      appId: 'example-app',
      providerId: 'example-provider',
      model: 'example-model',
      effort: 'high',
    }));

    const updated = await updateJob(created.id, {
      name: 'Updated parity job',
      providerId: null,
      model: null,
      effort: null,
      appId: null,
    });

    expect(updated).toMatchObject({
      name: 'Updated parity job',
      description: sampleValues.description,
      providerId: null,
      model: null,
      effort: null,
      appId: null,
    });
  });

  describe('built-in structural fields', () => {
    it('refuses a type change on a built-in shell job and leaves it untouched', async () => {
      const shipped = getBuiltInJob('job-system-health-check')
      data = { jobs: [{ ...shipped }] }
      await expect(updateJob(shipped.id, { type: 'agent', promptTemplate: 'Do it', command: '' }))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
      expect(data.jobs[0]).toMatchObject({ type: 'shell', command: 'pm2 jlist' })
    })

    it('accepts a request that restates the shipped type and still edits user fields', async () => {
      const shipped = getBuiltInJob('job-system-health-check')
      data = { jobs: [{ ...shipped }] }
      const saved = await updateJob(shipped.id, { type: 'shell', name: 'Renamed health check' })
      expect(saved).toMatchObject({ type: 'shell', name: 'Renamed health check', command: 'pm2 jlist' })
    })

    it('re-pins maintenance and whenDisabled so the response matches the next load', async () => {
      const shipped = getBuiltInJob('job-system-health-check')
      data = { jobs: [{ ...shipped }] }
      const saved = await updateJob(shipped.id, { maintenance: false, whenDisabled: 'edited' })
      expect(saved).toMatchObject({ maintenance: shipped.maintenance, whenDisabled: shipped.whenDisabled })
      expect(data.jobs[0]).toMatchObject({ maintenance: shipped.maintenance, whenDisabled: shipped.whenDisabled })
    })

    it('re-pins appId, taskMetadata and formFields on a portosOnly built-in', async () => {
      // No shipped job is portosOnly any more (#25790), so the contract is pinned on a synthetic built-in.
      const { pinStructuralFields } = await import('./defaults.js')
      const builtIn = { type: 'agent', appId: 'portos', portosOnly: true, taskMetadata: { useWorktree: true }, formFields: [{ key: 'depth' }] }
      const job = { ...builtIn, appId: 'example-app', taskMetadata: { useWorktree: false }, formFields: [] }
      expect(pinStructuralFields(job, builtIn)).toBe(true)
      expect(job).toMatchObject({ appId: 'portos', taskMetadata: builtIn.taskMetadata, formFields: builtIn.formFields })
      expect(pinStructuralFields(job, builtIn)).toBe(false)
    })

    it('still lets a custom job change its type', async () => {
      const created = await createJob(createCosJobSchema.parse(sampleValues))
      const saved = await updateJob(created.id, { type: 'shell', command: 'pm2 jlist' })
      expect(saved.type).toBe('shell')
    })
  })

  it('keeps a stored custom intervalMs when re-saving without one, and applies an explicit one', async () => {
    const stored = { ...sampleValues, id: 'custom-job', interval: 'custom', intervalMs: 900_000, cronExpression: null, cronSchedule: null, scheduledTime: null }
    data = { jobs: [stored] }
    expect((await updateJob(stored.id, { interval: 'custom', name: 'Renamed' })).intervalMs).toBe(900_000)
    expect((await updateJob(stored.id, { interval: 'custom', intervalMs: 60_000 })).intervalMs).toBe(60_000)
    expect((await updateJob(stored.id, { interval: 'daily' })).intervalMs).toBe(86_400_000)
    expect((await updateJob(stored.id, { interval: 'custom' })).intervalMs).toBe(86_400_000)
  });

  it('does not mutate the caller updates and normalizes an empty cronExpression to null', async () => {
    const created = await createJob(createCosJobSchema.parse(sampleValues))
    const updates = { command: undefined, cronExpression: '', type: 'agent' }
    const frozen = { ...updates }
    const saved = await updateJob(created.id, updates)
    expect(updates).toEqual(frozen)
    expect(saved.cronExpression).toBeNull()
  });
});
