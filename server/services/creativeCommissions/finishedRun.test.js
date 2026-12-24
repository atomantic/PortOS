import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ getCommission: vi.fn(), insertFinishedSketches: vi.fn(async () => []), tracks: [], createTrack: vi.fn() }));
vi.mock('./store.js', () => ({ getCommission: f.getCommission }));
vi.mock('../creativeSketches/store.js', () => ({ insertFinishedSketches: f.insertFinishedSketches }));
vi.mock('../tracks/index.js', () => ({
  listTracks: async ({ includeDeleted }) => f.tracks.filter(({ deleted }) => includeDeleted || !deleted),
  createTrack: f.createTrack,
}));

import { fileFinishedCommissionProject } from './finishedRun.js';

const commission = (targetAbility) => ({ id: 'commission-1', name: 'Nightly studies', targetAbility, runs: [{ id: 'run-1', projectId: 'cd-1' }, { id: 'run-2', projectId: 'cd-2' }] });
const imageStep = (jobId, prompt, patch) => ({ toolName: 'media_enqueueImageJob', status: 'done', args: { params: { prompt } }, result: { jobId }, ...patch });
const made = () => f.insertFinishedSketches.mock.calls.flat(2);
beforeEach(() => {
  vi.clearAllMocks();
  f.tracks = [];
  f.createTrack.mockImplementation(async (input) => {
    const track = { id: `track-${f.tracks.length + 1}`, ...input, renders: [{ audioFilename: input.audioFilename }] };
    f.tracks.push(track);
    return track;
  });
});

it('puts the final video in the feed with the run that made it', async () => {
  f.getCommission.mockResolvedValue(commission('video'));
  await fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', finalVideoId: 'v-1', treatment: { logline: 'A tram crosses a flooded square.' }, plan: { steps: [imageStep('ref-1', 'A tram')] } });
  expect(made()).toEqual([{ kind: 'clip', mediaKey: 'video:v-1', source: 'commission', sourceId: 'commission-1', runId: 'run-1',
    title: 'A tram crosses a flooded square.', request: { premise: 'A tram crosses a flooded square.' } }]);
});

it('describes a planned video by its prompt, because it has no treatment', async () => {
  f.getCommission.mockResolvedValue(commission('video'));
  await fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', finalVideoId: 'v-1', treatment: null,
    plan: { steps: [{ toolName: 'media_enqueueVideoJob', status: 'done', args: { params: { prompt: 'A heron lands on a moving bus.' } }, result: { jobId: 'v-1' } }] } });
  expect(made()).toEqual([expect.objectContaining({ mediaKey: 'video:v-1', title: 'A heron lands on a moving bus.', request: { premise: 'A heron lands on a moving bus.' } })]);
});

it('puts each finished image of an image commission in the feed, and nothing for a commission without a picture', async () => {
  const plan = { steps: [imageStep('i-1', 'Salt on glass'), imageStep('i-2', 'x', { status: 'failed' }), { toolName: 'universe_declare', status: 'done', result: { id: 'u' } }, imageStep('i-3', '')] };
  f.getCommission.mockResolvedValue(commission('image'));
  await fileFinishedCommissionProject({ id: 'cd-2', commissionId: 'commission-1', plan });
  expect(made().map(({ mediaKey, title, runId }) => [mediaKey, title, runId])).toEqual([
    ['image:i-1.png', 'Salt on glass', 'run-2'], ['image:i-3.png', 'Nightly studies', 'run-2'],
  ]);
  f.getCommission.mockResolvedValue(commission('series'));
  await fileFinishedCommissionProject({ id: 'cd-2', commissionId: 'commission-1', plan });
  expect(f.insertFinishedSketches).toHaveBeenCalledTimes(1);
});

it('shows what the run was asked for, also when the commission makes something else now', async () => {
  f.getCommission.mockResolvedValue(commission('video'));
  await fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', directive: { constraints: { targetAbility: 'image' } }, plan: { steps: [imageStep('i-1', 'Salt on glass')] } });
  expect(made().map(({ mediaKey }) => mediaKey)).toEqual(['image:i-1.png']);
});

describe('a music commission', () => {
  const song = { id: 'cd-1', commissionId: 'commission-1', musicBed: { filename: 'music-gen-1.wav', engine: 'musicgen', modelId: 'small', durationSec: 24.4 },
    plan: { steps: [{ toolName: 'media_enqueueAudioJob', status: 'done', args: { params: { prompt: 'Slow bells over tape hiss' } }, result: { jobId: 'job-1' } }] } };
  beforeEach(() => f.getCommission.mockResolvedValue(commission('music')));

  it('puts the tune in the feed as a track, once, also after the user added a take to that track', async () => {
    await fileFinishedCommissionProject(song);
    expect(f.createTrack).toHaveBeenCalledExactlyOnceWith({ title: 'Nightly studies', prompt: 'Slow bells over tape hiss', audioFilename: 'music-gen-1.wav', engine: 'musicgen', modelId: 'small', durationSec: 24.4 });
    expect(made()).toEqual([{ kind: 'synth', mediaKey: 'track:track-1', source: 'commission', sourceId: 'commission-1', runId: 'run-1',
      title: 'Nightly studies', request: { premise: 'Slow bells over tape hiss' } }]);

    Object.assign(f.tracks[0], { title: 'Tape bells', audioFilename: 'later.wav', renders: [...f.tracks[0].renders, { audioFilename: 'later.wav' }] });
    await fileFinishedCommissionProject(song);
    expect(f.createTrack).toHaveBeenCalledTimes(1);
    expect(made().map(({ mediaKey }) => mediaKey)).toEqual(['track:track-1', 'track:track-1']); // The store takes a media item in once.
  });

  it('waits for the audio file, and does not bring back a tune the user deleted', async () => {
    await fileFinishedCommissionProject({ ...song, musicBed: null });
    await fileFinishedCommissionProject(song);
    f.tracks[0].deleted = true;
    await fileFinishedCommissionProject(song);
    expect(f.insertFinishedSketches).toHaveBeenCalledTimes(1);
    expect(f.createTrack).toHaveBeenCalledTimes(1);
  });

  it('does not show the words of the planner for a tune made from the music taste recipe', async () => {
    f.getCommission.mockResolvedValue({ ...commission('music'), runs: [{ id: 'run-1', projectId: 'cd-1', tasteRecipe: { version: 1 } }] });
    await fileFinishedCommissionProject(song);
    expect(made()).toEqual([expect.objectContaining({ title: 'Nightly studies', request: { premise: '' } })]);
  });
});

it('never fails the project write it follows', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  f.getCommission.mockRejectedValue(new Error('database down'));
  await expect(fileFinishedCommissionProject({ id: 'cd-1', commissionId: 'commission-1', finalVideoId: 'v-1' })).resolves.toBeUndefined();
});
