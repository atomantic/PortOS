/** Fit music to cut over HTTP, on synthetic scores and with the real ffmpeg. */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pcmToWavBuffer } from '../lib/chiptuneRender.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { score } from '../test/musicFitFixtures.js';
import { fitSchedule, joinGains } from '../lib/musicFitJoin.js';
import { request } from '../lib/testHelper.js';

const ROOT = () => lazyTempDataRoot('portos-music-fit-');
const isolated = { dataRoot: ROOT };
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), isolated));
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), isolated));
vi.mock('../services/videoGen/history.js', async (importOriginal) => ({
  ...await importOriginal(), loadHistory: async () => [{ id: 'clip-short', filename: 'short.mp4', numFrames: 240, fps: 24 }],
}));
// `before` runs once the renderer is about to start; `fail` makes that render fail.
const renderer = vi.hoisted(() => ({ before: null, fail: false, runs: 0 }));
vi.mock('../lib/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runFfmpegProcess: async (options) => {
      renderer.runs += 1;
      await renderer.before?.();
      // A real failure leaves part of the file behind.
      if (renderer.fail) { await writeFile(options.args.at(-1), 'part'); return { ok: false, reason: 'made to fail' }; }
      return actual.runFfmpegProcess(options);
    },
  };
});

const { default: router } = await import('./videoTimeline.js');
const { applyTimelineMusicFit, renderFitRecipe } = await import('../services/videoTimeline/musicFit.js');
const { getProject } = await import('../services/videoTimeline/local.js');
const { listMusicLibrary } = await import('../services/pipeline/musicLibrary.js');
const { probeMediaTags, probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const app = express();
app.use(express.json());
app.use('/api/video-timeline', router);
app.use(errorMiddleware);

const RATE = 48_000;
const music = (...name) => join(ROOT(), 'music', ...name);
const still = (durationSec) => ({ type: 'still', assetKind: 'images', assetFile: 'still.png', durationSec });
const bed = (over = {}) => ({ assetKind: 'music', assetFile: 'score.wav', label: 'Evening Theme', startSec: 0, offsetSec: 0, durationSec: 24, volume: 0.6, fadeInSec: 0, fadeOutSec: 0, ...over });
const source = score({ rate: RATE });
const wav = pcmToWavBuffer(source, { sampleRate: RATE });

async function cut({ segments = [still(24)], tracks = [bed()] } = {}) {
  const { body: made } = await request(app).post('/api/video-timeline/projects').send({ name: 'Example cut' });
  const save = async (patch) => (await request(app).patch(`/api/video-timeline/projects/${made.id}`).send(patch)).body;
  await save({ segments, audio: { tracks } });
  const base = `/api/video-timeline/projects/${made.id}/music-fit`;
  const input = { trackIndex: 0, assetKind: 'music', assetFile: 'score.wav', protectStartSec: 4, protectEndSec: 4 };
  return {
    id: made.id, save, input,
    plan: (over) => request(app).post(`${base}/plan`).send({ ...input, ...over }),
    apply: (over) => request(app).post(`${base}/apply`).send({ ...input, ...over }),
  };
}
const left = async () => (await readdir(music())).sort();
/** The first channel of a 16-bit WAV, −1 to 1. */
async function readPcm(path) {
  const file = await readFile(path);
  const at = file.indexOf('data') + 8;
  const frameBytes = file.readUInt16LE(22) * 2;
  return Float64Array.from({ length: Math.floor((file.length - at) / frameBytes) }, (_, i) => file.readInt16LE(at + i * frameBytes) / 32_768);
}
const rms = (pcm, from, to) => Math.sqrt(pcm.slice(Math.round(from * RATE), Math.round(to * RATE)).reduce((sum, value) => sum + value * value, 0) / ((to - from) * RATE));

beforeAll(async () => {
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'still.png'), 'fixture');
});
beforeEach(async () => {
  Object.assign(renderer, { before: null, fail: false, runs: 0 });
  await rm(music(), { recursive: true, force: true });
  await mkdir(music(), { recursive: true });
  await writeFile(music('score.wav'), wav);
});
afterEach(() => vi.restoreAllMocks());
afterAll(cleanupTempDataRoots);

describe('Fit music to cut', () => {
  it('plans without writing, then fits a 32 s score to a 24 s cut that sounds as the audition played it', async () => {
    const { id, plan, apply } = await cut();
    const before = await getProject(id);
    const planned = await plan();
    expect(planned.status).toBe(200);
    expect(planned.body).toMatchObject({ targetSec: 24, range: { startSec: 0, endSec: 32 }, protect: { startSec: 4, endSec: 4 } });
    expect(renderer.runs).toBe(0);
    expect(await left()).toEqual(['score.wav']);

    const seam = planned.body.seams[0];
    const applied = await apply({ planId: planned.body.planId, seamId: seam.id });
    expect(applied.status).toBe(201);
    const { filename, durationSec } = applied.body;
    expect(await left()).toEqual([filename, 'score.wav'].sort());
    expect(await getProject(id)).toEqual(before);
    expect(Buffer.compare(await readFile(music('score.wav')), wav)).toBe(0);
    expect((await listMusicLibrary()).find((file) => file.filename === filename)).toMatchObject({ title: 'Evening Theme · fitted', durationSec: 24 });

    // Exactly the planned samples, and within the documented tolerance of the asked length.
    const fitted = await readPcm(music(filename));
    expect(fitted.length).toBe(Math.round(durationSec * RATE));
    expect(Math.abs(await probeVideoDuration(music(filename)) - 24)).toBeLessThan(1 / 24);

    // The editor's audition, played on the source samples, is the rendered file.
    const audition = new Float64Array(fitted.length);
    for (const part of fitSchedule(planned.body.range, seam)) {
      const at = Math.round(part.atSec * RATE);
      const from = Math.round(part.sourceSec * RATE);
      for (let i = 0; i < Math.round(part.durationSec * RATE); i++) {
        const fade = part.fadeIn ?? part.fadeOut;
        const t = Math.min(1, Math.max(0, (i - Math.round(fade.atSec * RATE)) / Math.round(fade.durationSec * RATE)));
        const gains = joinGains(fade.curve, t);
        audition[at + i] += source[from + i] * (part.fadeIn ? gains.in : gains.out);
      }
    }
    expect(audition.reduce((most, value, i) => Math.max(most, Math.abs(value - fitted[i])), 0)).toBeLessThan(0.001);

    // Both protected ends are the source's own sound.
    const endAt = fitted.length - 4 * RATE;
    for (let i = 0; i < 4 * RATE; i += 97) {
      expect(Math.abs(fitted[i] - source[i])).toBeLessThan(0.001);
      expect(Math.abs(fitted[endAt + i] - source[source.length - 4 * RATE + i])).toBeLessThan(0.001);
    }

    // Loudness through the join stays with the same moment of the uncut score, and no sample jumps.
    const joinAt = seam.outSec;
    for (let t = joinAt - 0.2; t < joinAt + 0.2; t += 0.02) {
      expect(Math.abs(20 * Math.log10(rms(fitted, t, t + 0.05) / rms(source, t, t + 0.05)))).toBeLessThan(1);
    }
    const jump = (pcm, from, to) => { let most = 0; for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) most = Math.max(most, Math.abs(pcm[i] - pcm[i - 1])); return most; };
    expect(jump(fitted, joinAt - 0.05, joinAt + 0.05)).toBeLessThanOrEqual(jump(source, 5, 27) * 1.05);
  });

  it('writes the same file again from the recipe inside it', async () => {
    const { plan, apply } = await cut();
    const { planId, seams } = (await plan()).body;
    const { filename, recipe } = (await apply({ planId, seamId: seams[1].id })).body;
    const tags = await probeMediaTags(music(filename));
    expect(JSON.parse(tags.comment ?? tags.COMMENT)).toEqual(recipe);
    const again = join(ROOT(), 'again.wav');
    await renderFitRecipe(music(recipe.source.assetFile), recipe, again, { title: 'Evening Theme' });
    expect(Buffer.compare(await readFile(again), await readFile(music(filename)))).toBe(0);
  });

  it('writes one file for a repeated Apply', async () => {
    const { plan, apply } = await cut();
    const { planId, seams } = (await plan()).body;
    const body = { planId, seamId: seams[0].id };
    const answers = await Promise.all([apply(body), apply(body)]);
    answers.push(await apply(body));
    expect(answers.map(({ status }) => status)).toEqual([201, 201, 201]);
    expect(new Set(answers.map((answer) => answer.body.filename)).size).toBe(1);
    expect(renderer.runs).toBe(1);
    expect(await left()).toHaveLength(2);
  });

  it('starts at the track\'s source offset, targets the picture left after its start, and can keep to the part it plays', async () => {
    const { plan } = await cut({ tracks: [bed({ startSec: 2, offsetSec: 2, durationSec: 28 })] });
    const whole = (await plan()).body;
    expect(whole).toMatchObject({ targetSec: 22, range: { startSec: 2, endSec: 32 } });
    expect(whole.seams[0].durationSec).toBeCloseTo(22, 3);
    const played = (await plan({ playedPartOnly: true })).body;
    expect(played.range).toEqual({ startSec: 2, endSec: 30 });
    expect(played.seams[0].durationSec).toBeCloseTo(22, 3);
  });

  it('measures the picture by its clips\' real lengths', async () => {
    // The clip is trimmed to 20 s but its file holds 10.
    const { plan } = await cut({ segments: [still(14), { type: 'clip', clipId: 'clip-short', inSec: 0, outSec: 20 }] });
    expect((await plan()).body.targetSec).toBe(24);
  });

  it('refuses a plan the cut or the score has moved on from, and writes nothing', async () => {
    const { save, plan, apply } = await cut();
    const { planId, seams } = (await plan()).body;
    const body = { planId, seamId: seams[0].id };
    await save({ audio: { tracks: [bed({ startSec: 1 })] } });
    expect(await apply(body)).toMatchObject({ status: 409, body: { code: 'MUSIC_FIT_STALE' } });
    await save({ audio: { tracks: [bed()] } });
    // A new name is not a change of the cut.
    await save({ name: 'Renamed cut' });
    await writeFile(music('score.wav'), pcmToWavBuffer(source.map((sample) => sample * 0.9), { sampleRate: RATE }));
    expect(await apply(body)).toMatchObject({ status: 409, body: { code: 'MUSIC_FIT_STALE' } });
    expect(renderer.runs).toBe(0);
    await writeFile(music('score.wav'), wav);
    // The cut changes while the score is being written.
    renderer.before = () => save({ segments: [still(23)] });
    expect(await apply(body)).toMatchObject({ status: 409, body: { code: 'MUSIC_FIT_STALE' } });
    expect(await left()).toEqual(['score.wav']);
  });

  it('leaves nothing behind when the render fails or is cancelled', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id, input, plan, apply } = await cut();
    const { planId, seams } = (await plan()).body;
    const body = { planId, seamId: seams[0].id };
    renderer.fail = true;
    expect(await apply(body)).toMatchObject({ status: 500, body: { code: 'MUSIC_FIT_RENDER_FAILED' } });
    expect(await left()).toEqual(['score.wav']);
    renderer.fail = false;
    const controller = new AbortController();
    renderer.before = () => controller.abort();
    await expect(applyTimelineMusicFit(id, { ...input, ...body }, { signal: controller.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(await left()).toEqual(['score.wav']);
  });

  it('gives a second press its file when the first one it joined is cancelled', async () => {
    const { id, input, plan } = await cut();
    const { planId, seams } = (await plan()).body;
    const body = { ...input, planId, seamId: seams[0].id };
    const controller = new AbortController();
    let second;
    renderer.before = async () => {
      renderer.before = null;
      second = applyTimelineMusicFit(id, body);
      // Long enough for the second press to plan from the kept analysis and join this render.
      await new Promise((resolve) => { setTimeout(resolve, 600); });
      controller.abort();
    };
    await expect(applyTimelineMusicFit(id, body, { signal: controller.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    const { filename } = await second;
    expect(await left()).toEqual([filename, 'score.wav'].sort());
  });

  it('refuses a cut or a score that cannot be fitted, and says why', async () => {
    const code = async (options, over) => {
      const { status, body } = await (await cut(options)).plan(over);
      expect(body.error).toMatch(/\w+ \w+/);
      return [status, body.code];
    };
    expect(await code({ tracks: [bed({ startSec: 24 })] })).toEqual([422, 'MUSIC_FIT_NO_ROOM']);
    expect(await code({}, { targetSec: 30 })).toEqual([422, 'MUSIC_FIT_NO_ROOM']);
    // The track ends at 10 s now; at 24 s it would play over the next one.
    expect(await code({ tracks: [bed({ durationSec: 10 }), bed({ startSec: 12, durationSec: 5 })] })).toEqual([422, 'MUSIC_FIT_CROWDED']);
    expect(await code({ segments: [still(40)] })).toEqual([422, 'MUSIC_FIT_NOT_LONGER']);
    expect(await code({}, { protectStartSec: 20 })).toEqual([422, 'MUSIC_FIT_PROTECTED']);
    expect(await code({}, { assetFile: 'other.wav' })).toEqual([409, 'MUSIC_FIT_STALE']);
    await writeFile(music('score.wav'), 'not audio');
    expect(await code({})).toEqual([422, 'MUSIC_FIT_UNKNOWN_LENGTH']);
    await writeFile(music('score.wav'), pcmToWavBuffer(new Float32Array(301 * 8000), { sampleRate: 8000 }));
    expect(await code({})).toEqual([422, 'MUSIC_FIT_TOO_LONG']);
    await rm(music('score.wav'));
    expect(await code({})).toEqual([404, 'MUSIC_FIT_SOURCE_MISSING']);
    expect(renderer.runs).toBe(0);
  });

  it('validates the request', async () => {
    const { plan, apply } = await cut();
    for (const over of [{ fadeSec: 5 }, { targetSec: 0 }, { trackIndex: -1 }, { assetKind: 'images' }, { extra: true }, { protectStartSec: -1 }]) expect((await plan(over)).status, JSON.stringify(over)).toBe(400);
    expect((await apply({ planId: 'x', seamId: '1-2' })).status).toBe(400);
    expect((await apply({})).status).toBe(400);
    expect((await request(app).post('/api/video-timeline/projects/00000000-0000-4000-8000-000000000000/music-fit/plan').send({ trackIndex: 0, assetKind: 'music', assetFile: 'score.wav' })).status).toBe(404);
  });
});
