import { beforeEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ getCommission: vi.fn(), insertFinishedSketches: vi.fn(async () => []) }));
vi.mock('./store.js', () => ({ getCommission: f.getCommission }));
vi.mock('../creativeSketches/store.js', () => ({ insertFinishedSketches: f.insertFinishedSketches }));

import { fileFinishedCommissionProject } from './finishedRun.js';

const commission = (targetAbility) => ({ id: 'commission-1', name: 'Nightly studies', targetAbility, runs: [{ id: 'run-1', projectId: 'cd-1' }, { id: 'run-2', projectId: 'cd-2' }] });
const imageStep = (jobId, prompt, patch) => ({ toolName: 'media_enqueueImageJob', status: 'done', args: { params: { prompt } }, result: { jobId }, ...patch });
const made = () => f.insertFinishedSketches.mock.calls.flat(2);
beforeEach(() => vi.clearAllMocks());

it('puts the final video in the feed with the run that made it', async () => {
  f.getCommission.mockResolvedValue(commission('video'));
  await fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', finalVideoId: 'v-1', treatment: { logline: 'A tram crosses a flooded square.' }, plan: { steps: [imageStep('ref-1', 'A tram')] } });
  expect(made()).toEqual([{ kind: 'clip', mediaKey: 'video:v-1', source: 'commission', sourceId: 'commission-1', runId: 'run-1',
    title: 'A tram crosses a flooded square.', request: { premise: 'A tram crosses a flooded square.' } }]);
});

it('puts each finished image of an image commission in the feed, and nothing for a commission without a picture', async () => {
  const plan = { steps: [imageStep('i-1', 'Salt on glass'), imageStep('i-2', 'x', { status: 'failed' }), { toolName: 'universe_declare', status: 'done', result: { id: 'u' } }, imageStep('i-3', '')] };
  f.getCommission.mockResolvedValue(commission('image'));
  await fileFinishedCommissionProject({ id: 'cd-2', commissionId: 'commission-1', plan });
  expect(made().map(({ mediaKey, title, runId }) => [mediaKey, title, runId])).toEqual([
    ['image:i-1.png', 'Salt on glass', 'run-2'], ['image:i-3.png', 'Nightly studies', 'run-2'],
  ]);
  f.getCommission.mockResolvedValue(commission('music'));
  await fileFinishedCommissionProject({ id: 'cd-2', commissionId: 'commission-1', plan });
  expect(f.insertFinishedSketches).toHaveBeenCalledTimes(1);
});

it('never fails the project write it follows', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  f.getCommission.mockRejectedValue(new Error('database down'));
  await expect(fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', finalVideoId: 'v-1' })).resolves.toBeUndefined();
});
