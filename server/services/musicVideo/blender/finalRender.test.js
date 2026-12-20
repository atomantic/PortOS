/**
 * The Blender film's final and excerpt steps: readiness refusals, the song
 * window and lead-in offsets handed to the join, and what is recorded after.
 * The film on disk, ffmpeg join, lead-in mix and project store are doubled; the
 * planners, finish filter and title card planning are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeBlenderRecord } from '../../../lib/musicVideo/musicVideoBlender.js';

const { settings: SETTINGS } = normalizeBlenderRecord({});

const state = vi.hoisted(() => ({ film: null, project: null, joins: [], announced: [] }));
vi.mock('./film.js', async (importOriginal) => ({ ...await importOriginal(), readBlenderFilm: vi.fn(async () => state.film) }));
vi.mock('../../film/assemble.js', () => ({ assembleBlenderVideo: vi.fn(async (input) => { state.joins.push(input); }) }));
vi.mock('./leadAudio.js', () => ({ blenderLeadAudio: vi.fn(async () => ({ leadSec: 2, leadPath: '/cache/lead.wav' })) }));
vi.mock('./filmAdapter.js', () => ({
  announceBlenderState: (projectId) => state.announced.push(projectId),
  blenderScratchDir: (projectId, jobId) => `/scratch/${projectId}/${jobId}`,
}));
vi.mock('../projects/projects.js', () => ({
  mutateProjectRecord: vi.fn(async (_id, change) => { state.project = change(state.project).project; return { project: state.project }; }),
}));

const {
  assertBlenderExcerptWindow, encodeBlenderExcerpt, encodeBlenderFinal, prepareBlenderExcerpt, prepareBlenderFinal, recordBlenderFinal,
} = await import('./finalRender.js');

const render = (seconds) => ({
  complete: true, stale: false, width: SETTINGS.width, height: SETTINGS.height,
  fps: SETTINGS.fps, frames: seconds * SETTINGS.fps, finishedAt: '2026-01-01T00:00:00.000Z',
});
/** A film of `[id, start, end]` shots, each with a current final unless named in `unrendered`. */
const film = (spans, { unrendered = [] } = {}) => ({
  owner: { kind: 'music-video', id: 'p1', workspaceDir: '/work/blender' },
  settings: { ...SETTINGS },
  shots: spans.map(([id, start, end]) => ({ id, start, end })),
  renders: Object.fromEntries(spans.map(([id, start, end]) => [id, unrendered.includes(id) ? {} : { final: render(end - start) }])),
  cutEffects: [],
  problems: [],
});
const SONG = [['s010', 0, 2], ['s020', 2, 4]];
const LEAD = [['s000', -2, 0], ...SONG];
const titleCard = { enabled: true, title: 'Example Song', startSec: 1, endSec: 3 };
const encodeArgs = { projectId: 'p1', jobId: 'job-1', audioPath: '/audio/song.wav', outputPath: '/out/film.mp4' };

beforeEach(() => {
  state.film = film(SONG);
  state.project = { id: 'p1', scenes: [] };
  state.joins = [];
  state.announced = [];
});

describe('prepareBlenderFinal', () => {
  it('plans every shot, and refuses 409 naming a shot with no final', async () => {
    await expect(prepareBlenderFinal(state.project)).resolves.toMatchObject({ durationSec: 4, boundaryTimes: [0, 2], missing: [] });
    state.film = film(SONG, { unrendered: ['s020'] });
    await expect(prepareBlenderFinal(state.project)).rejects.toMatchObject({
      status: 409, code: 'MUSIC_VIDEO_BLENDER_SHOTS_NOT_READY', context: { missing: ['s020'] },
    });
  });
});

describe('prepareBlenderFinal with a shot that lost its shadows', () => {
  it('refuses 409 telling the shot to be rendered again, apart from shots whose inputs changed', async () => {
    state.film = film(SONG);
    state.film.renders.s010.final = { ...render(2), stale: true, staleReasons: ['shadows'], warnings: ['shadow-pool-overflow'] };
    state.film.renders.s020.final = { ...render(2), stale: true, staleReasons: ['source'] };
    await expect(prepareBlenderFinal(state.project)).rejects.toMatchObject({
      status: 409, code: 'MUSIC_VIDEO_BLENDER_SHOTS_NOT_READY', context: { stale: ['s010', 's020'] },
      message: expect.stringMatching(/1 changed since their final render \(s020\); 1 dropped shadows \(shadow pool overflow\), re-render them \(s010\)/),
    });
  });
});

describe('encodeBlenderFinal', () => {
  it('joins the song window from frame 0 with no lead-in offsets', async () => {
    const plan = await prepareBlenderFinal(state.project);
    const encoded = await encodeBlenderFinal({ ...encodeArgs, plan, project: state.project });
    expect(state.joins).toHaveLength(1);
    expect(state.joins[0]).toMatchObject({ quality: 'final', overlays: [], output: '/out/film.mp4', scratch: '/scratch/p1/job-1' });
    expect(state.joins[0].audio).toEqual({ path: '/audio/song.wav', startSec: 0 });
    expect(encoded).toMatchObject({ durationSec: 4, leadSec: 0, boundaryTimes: [0, 2], signature: plan.signature });
    expect(encoded.lookPassInputs).toEqual({});
  });

  it('hands the sound bed and audio layers to the join', async () => {
    const soundBed = { path: '/music/rain.wav', volume: 0.5, layers: [] };
    const plan = await prepareBlenderFinal(state.project);
    await encodeBlenderFinal({ ...encodeArgs, plan, project: state.project, soundBed });
    expect(state.joins[0].audio.mixSong({ mainLabel: '[1:a]', firstInputIdx: 2, durationSec: 4, outLabel: '[m]' }).inputs).toEqual(['-i', '/music/rain.wav']);
    state.film = film(LEAD);
    await encodeBlenderFinal({ ...encodeArgs, plan: await prepareBlenderFinal(state.project), project: state.project, soundBed });
    expect(state.joins[1].audio).toMatchObject({ path: '/audio/song.wav', startSec: 0, leadSec: 2, leadPath: '/cache/lead.wav', mixSong: expect.any(Function) });
  });

  it('adds the lead-in sound, shifts cut times past it and offsets the look pass', async () => {
    state.film = film(LEAD);
    state.project.titleCard = titleCard;
    const plan = await prepareBlenderFinal(state.project);
    const encoded = await encodeBlenderFinal({ ...encodeArgs, plan, project: state.project, lookPass: true });
    expect(state.joins[0].audio).toEqual({ path: '/audio/song.wav', startSec: 0, leadSec: 2, leadPath: '/cache/lead.wav' });
    expect(encoded).toMatchObject({ durationSec: 6, leadSec: 2, boundaryTimes: [0, 2, 4] });
    // The steady card rides the look pass, ending with the song (not the longer joined film).
    expect(state.joins[0].overlays).toEqual([]);
    expect(encoded.lookPassInputs).toEqual({ titleCard: expect.objectContaining({ title: 'Example Song' }), titleCardUntilSec: 4, offsetSec: -2 });
  });
});

describe('recordBlenderFinal', () => {
  it('records the job and signature on the project and announces the new film state', async () => {
    await recordBlenderFinal({ projectId: 'p1', jobId: 'job-1', encoded: { signature: 'example-signature' } });
    expect(state.project.blender.final).toEqual({ jobId: 'job-1', signature: 'example-signature' });
    expect(state.announced).toEqual(['p1']);
  });
});

describe('excerpts', () => {
  it('hands the sound bed and audio layers to the excerpt join, with the window start as the song offset', async () => {
    const soundBed = { path: '/music/rain.wav', volume: 0.5, layers: [] };
    const prepared = await prepareBlenderExcerpt(state.project);
    await encodeBlenderExcerpt({ ...encodeArgs, prepared, project: state.project, soundBed, startSec: 1, endSec: 3 });
    expect(state.joins[0].audio).toMatchObject({ path: '/audio/song.wav', startSec: 1, mixSong: expect.any(Function) });
  });

  it('refuses 409 to prepare an excerpt of a film with no synced shots', async () => {
    state.film = film([]);
    await expect(prepareBlenderExcerpt(state.project)).rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_BLENDER_NOT_SYNCED' });
  });

  it('reports the film length and only the timed Board scenes as song sections', async () => {
    state.project.scenes = [
      { sceneId: 'a', startSec: 0, endSec: 2 },
      { sceneId: 'untimed' },
      { sceneId: 'empty', startSec: 2, endSec: 2 },
    ];
    await expect(prepareBlenderExcerpt(state.project)).resolves.toMatchObject({
      plan: { fps: SETTINGS.fps }, totalSec: 4, songSections: [{ sceneId: 'a', startSec: 0, endSec: 2 }],
    });
  });

  it('refuses a window holding a shot with no video, and allows a window clear of it', async () => {
    state.film = film(SONG, { unrendered: ['s020'] });
    const prepared = await prepareBlenderExcerpt(state.project);
    expect(() => assertBlenderExcerptWindow({ prepared, startSec: 0, endSec: 2 })).not.toThrow();
    expect(() => assertBlenderExcerptWindow({ prepared, startSec: 1, endSec: 3 }))
      .toThrow(expect.objectContaining({ status: 409, code: 'MUSIC_VIDEO_BLENDER_SHOTS_NOT_READY', context: { missing: ['s020'], stale: [] } }));
  });

  it('cuts the window with its own stretch of the song and window-relative cut times', async () => {
    const prepared = await prepareBlenderExcerpt(state.project);
    const encoded = await encodeBlenderExcerpt({ ...encodeArgs, prepared, project: state.project, startSec: 1, endSec: 3 });
    expect(state.joins[0]).toMatchObject({ audio: { path: '/audio/song.wav', startSec: 1 }, overlays: [], output: '/out/film.mp4' });
    expect(state.joins[0].segments.map(({ shotId, offsetFrames, frames }) => [shotId, offsetFrames, frames]))
      .toEqual([['s010', 24, 24], ['s020', 0, 24]]);
    expect(encoded).toMatchObject({ fps: 24, boundaryTimes: [0, 1], lookPassInputs: {} });
  });
});
