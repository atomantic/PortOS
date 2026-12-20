/**
 * The Music Video Blender cut: the song, sound bed and audio layers it hands the
 * join. The engine's cut queue, the film, the project store and ffmpeg are doubled.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ finish: null, assembled: [], bed: null, project: null }));
vi.mock('../requireProject.js', () => ({ requireProject: vi.fn(async () => state.project) }));
vi.mock('../../film/owner.js', () => ({ requireExecutableFilmSource: vi.fn(async () => {}) }));
vi.mock('../../film/encode.js', () => ({ requireFfmpeg: vi.fn(async () => '/usr/bin/ffmpeg') }));
vi.mock('../../film/cuts.js', () => ({ startBlenderCut: vi.fn(async (_owner, options) => { state.finish = options.finish; return { job: { id: 'job-1' } }; }) }));
vi.mock('../../film/jobs.js', () => ({ updateBlenderJob: vi.fn() }));
vi.mock('./owner.js', () => ({ musicVideoFilmOwner: (id) => ({ kind: 'music-video', id }) }));
vi.mock('./film.js', () => ({
  blenderNotSynced: () => new Error('not synced'),
  readBlenderFilm: vi.fn(async () => ({ shots: [{ id: 's010', start: 0, end: 2 }, { id: 's020', start: 2, end: 4 }] })),
}));
vi.mock('./leadAudio.js', () => ({ blenderLeadAudio: vi.fn(async () => ({ leadPath: '/cache/lead.wav' })) }));
vi.mock('./finishFilter.js', () => ({ blenderFinishFilter: vi.fn(() => null) }));
vi.mock('./titleCard.js', () => ({
  blenderTitleCardPlan: vi.fn(() => ({ bake: false, pass: {} })),
  withBlenderTitleCard: vi.fn(async (_options, run) => run([])),
}));
vi.mock('../projects/projectAudio.js', () => ({ resolveProjectAudioPath: vi.fn(async () => '/audio/song.wav') }));
vi.mock('../render/renderPlan.js', () => ({ resolveSoundBedPath: vi.fn(async () => state.bed) }));
vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal(), existsSync: vi.fn(() => true) }));

const { startBlenderCut } = await import('./cuts.js');

const runFinish = () => state.finish({
  entry: { job: { id: 'job-1' } }, film: { shots: [{ id: 's010', start: 0, end: 2 }, { id: 's020', start: 2, end: 4 }] },
  plan: { fps: 24, width: 32, height: 32 }, output: '/out/cut.mp4', signal: undefined, log: { write: vi.fn() }, progress: () => () => {},
  assemble: vi.fn(async (extra) => { state.assembled.push(extra); return { durationSec: 4 }; }),
});

beforeEach(() => {
  state.assembled = [];
  state.project = { id: 'p1', scenes: [] };
  state.bed = null;
});

describe('startBlenderCut audio', () => {
  it('mixes the project sound bed and audio layers into the cut', async () => {
    state.bed = { path: '/music/rain.wav', volume: 0.5, layers: [{ assetPath: '/music/hit.wav', offsetSec: 0, startSec: 1, durationSec: 1 }] };
    await startBlenderCut('p1', { quality: 'preview' });
    await runFinish();
    const { audio } = state.assembled[0];
    expect(audio).toMatchObject({ path: '/audio/song.wav', startSec: 0, leadSec: 0, leadPath: null });
    expect(audio.mixSong({ mainLabel: '[1:a]', firstInputIdx: 2, durationSec: 4, outLabel: '[m]' }).inputs).toEqual(['-i', '/music/rain.wav', '-i', '/music/hit.wav']);
  });

  it('keeps the bare song when the project has no bed and no layers', async () => {
    await startBlenderCut('p1', { quality: 'preview' });
    await runFinish();
    expect(state.assembled[0].audio.mixSong).toBeUndefined();
  });
});
