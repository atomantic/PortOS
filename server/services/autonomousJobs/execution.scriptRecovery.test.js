import { beforeEach, expect, it, vi } from 'vitest';

const { run, record, resolve } = vi.hoisted(() => ({ run: vi.fn(), record: vi.fn(), resolve: vi.fn() }));
vi.mock('./scriptHandlers.js', () => ({ SCRIPT_HANDLERS: { 'eidoverse-projection': run } }));
vi.mock('./crud.js', () => ({ recordJobExecution: record }));
vi.mock('./incidents.js', () => ({ resolveJobIncidents: resolve }));

const { executeScriptJob } = await import('./execution.js');
const job = { id: 'job-projection-test', type: 'script', name: 'Projection fixture', scriptHandler: 'eidoverse-projection' };

beforeEach(() => vi.resetAllMocks());

it('closes an incident only after a successful manual execution is recorded', async () => {
  run.mockResolvedValueOnce({ success: true, committed: true });
  record.mockResolvedValueOnce(job);
  resolve.mockResolvedValueOnce([]);
  await expect(executeScriptJob(job, { manual: true })).resolves.toMatchObject({ committed: true });
  expect(resolve).toHaveBeenCalledWith(job.id);
  expect(resolve.mock.invocationCallOrder[0]).toBeGreaterThan(record.mock.invocationCallOrder[0]);
});

it('keeps the incident when manual execution cannot verify recovery', async () => {
  run.mockRejectedValueOnce(new Error('Still requires setup'));
  await expect(executeScriptJob(job, { manual: true })).rejects.toMatchObject({ code: 'JOB_EXECUTION_FAILED' });
  expect(resolve).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
});

it.each([true, false])('rejects explicit unsuccessful results before bookkeeping (manual=%s)', async (manual) => {
  run.mockResolvedValueOnce({ success: false, reason: 'Operation refused', exitCode: 7 });
  await expect(executeScriptJob(job, { manual })).rejects.toMatchObject({
    code: 'JOB_EXECUTION_FAILED', message: 'Operation refused', exitCode: 7,
  });
  expect(record).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it('still records successful handlers that only return a summary', async () => {
  run.mockResolvedValueOnce({ summary: 'Nothing to change' });
  record.mockResolvedValueOnce(job);
  await expect(executeScriptJob(job)).resolves.toEqual({ summary: 'Nothing to change' });
  expect(record).toHaveBeenCalledWith(job.id);
});
