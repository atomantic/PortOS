/**
 * Music Video audio layer edits, through the real router, the real multipart parser, the real file-backed
 * project store and real ffmpeg: a layer splits at the playhead into two layers on one stored file, a
 * duplicate repeats a line, a file is deleted only when no layer names it, board Undo reverses a split,
 * and "Isolate voice" swaps a layer onto a separated vocals stem (a fake Demucs run) that "Use original"
 * switches back. Two layers on one file mix with their own trims.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots, sweepStrayTempRoots } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-audio-layer-edits-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: vi.fn(async () => ({})) }));
const auth = vi.hoisted(() => ({ enabled: false, session: true }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isAuthEnabled: async () => auth.enabled,
  verifyPassword: async () => false,
  verifyRequestSession: async () => auth.session,
  verifyRequestSessionIdentity: async () => (auth.session ? { kind: 'session', sessionId: 'example-session', label: null } : null),
}));
// The only stubbed process: Demucs itself, which writes both stems the way it lays them out.
const demucs = vi.hoisted(() => ({ calls: 0, write: null }));
vi.mock('../services/stemSeparation/demucs.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runDemucs: vi.fn(async ({ handleOutput, progress }) => {
    demucs.calls += 1;
    progress({ stage: 'separating', percent: 50 });
    return handleOutput(await demucs.write());
  }),
}));

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const { authGate } = await import('../services/authGate.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { resolveSoundBedPath } = await import('../services/musicVideo/render/render.js');
const { buildSongAudioMix } = await import('../services/musicVideo/clipSoundMix.js');
const { attachLayerIsolationSseClient } = await import('../services/musicVideo/audioLayerEdits/audioLayerIsolation.js');
const { audioLayerSpanSec } = await import('../lib/musicVideo/musicVideoAudioLayerTrim.js');
const { findFfmpeg, probeVideoDuration, runFfmpegProcess } = await import('../lib/ffmpeg.js');
const { clearBoardUndo } = await import('../services/musicVideo/boardUndo.js');

const app = express();
app.use(authGate);
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const RATE = 8000;
// A mono 16-bit PCM WAV of an exact length, silent or a full-scale square wave.
const wav = (seconds, { tone = false } = {}) => {
  const samples = Math.round(seconds * RATE);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
  if (tone) for (let i = 0; i < samples; i += 1) buf.writeInt16LE((Math.floor(i / 20) % 2 ? 1 : -1) * 12000, 44 + i * 2);
  return buf;
};

const MUSIC = () => join(ROOT(), 'music');
const base = () => `/api/music-video/${project.id}`;

async function uploadLayer(buffer, { startSec = 0 } = {}) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'audio/wav' }), 'phone take.wav');
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  return request(app).post(`${base()}/audio-layers?startSec=${startSec}`)
    .set('content-type', encoded.headers.get('content-type'))
    .send(Buffer.from(await encoded.arrayBuffer()));
}
const split = (layerId, atSec) => request(app).post(`${base()}/audio-layers/${layerId}/split`).send({ atSec });
const layersOf = async () => (await projects.getProject(project.id)).audioLayers ?? [];

const nextTerminalFrame = (jobId) => {
  const { promise, resolve } = Promise.withResolvers();
  const res = Object.assign(new EventEmitter(), {
    writeHead: () => {}, end: () => {},
    write: (data) => {
      const frame = JSON.parse(data.slice('data: '.length));
      if (frame.type !== 'progress') { res.emit('close'); resolve(frame); }
    },
  });
  expect(attachLayerIsolationSseClient(jobId, res)).toBe(true);
  return promise;
};

// Peak level (dBFS) of `path` between `from` and `to` seconds.
async function peakDb(path, from, to) {
  const { stderr } = await runFfmpegProcess({
    bin: ffmpeg, returnStderr: true, stderrTailBytes: 20000,
    args: ['-hide_banner', '-i', path, '-af', `atrim=start=${from}:end=${to},volumedetect`, '-f', 'null', '-'],
  });
  const match = /max_volume: (-?[\d.]+|-inf) dB/.exec(stderr);
  return match ? Number(match[1]) : -Infinity;
}

const ffmpeg = await findFfmpeg();
if (!ffmpeg) cleanupTempDataRoots();

let project;
beforeEach(async () => {
  auth.enabled = false; auth.session = true;
  demucs.calls = 0;
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(MUSIC(), { recursive: true, force: true });
  mkdirSync(MUSIC(), { recursive: true });
  writeFileSync(join(MUSIC(), 'song.wav'), wav(12));
  project = await projects.createProject({ name: 'Example Video', uploadedAudioFilename: 'song.wav' });
  clearBoardUndo(project.id);
});
afterAll(async () => {
  cleanupTempDataRoots();
  await sweepStrayTempRoots('mv-audio-layer-edits-test-');
});

describe.skipIf(!ffmpeg)('music-video audio layer edits', () => {
  it('splits a 10s layer at 4s into two layers on one file that play back to back, and frees the file only when both are gone', async () => {
    const layer = (await uploadLayer(wav(10, { tone: true }), { startSec: 1 })).body.layer;
    const res = await split(layer.id, 5);
    expect(res.status).toBe(200);
    const [first, second] = res.body.layers;
    expect(first.id).toBe(layer.id);
    expect(second.id).not.toBe(layer.id);
    expect(second.filename).toBe(first.filename);
    expect(first).toMatchObject({ startSec: 1, outSec: 4 });
    expect(first.inSec ?? 0).toBe(0);
    expect(second).toMatchObject({ startSec: 5, inSec: 4 });
    expect(second.outSec ?? null).toBeNull();
    expect([audioLayerSpanSec(first), audioLayerSpanSec(second)]).toEqual([4, 6]);
    // Back to back: the first ends on song time where the second starts.
    expect(first.startSec + audioLayerSpanSec(first)).toBe(second.startSec);
    expect(await layersOf()).toEqual([first, second]);
    // The reply is a board edit result that carries the new layer list.
    expect(res.body.edit.project.audioLayers).toEqual([first, second]);
    expect(readdirSync(MUSIC()).filter((name) => name.endsWith('.wav'))).toHaveLength(2);

    const keepOne = await request(app).patch(base()).send({ audioLayers: [{ id: second.id }] });
    expect(keepOne.status).toBe(200);
    expect(existsSync(join(MUSIC(), layer.filename))).toBe(true);
    const keepNone = await request(app).patch(`${base()}?edit=1`).send({ audioLayers: [] });
    expect(keepNone.status).toBe(200);
    expect(existsSync(join(MUSIC(), layer.filename))).toBe(false);
    // The song itself is never a layer's file to free.
    expect(existsSync(join(MUSIC(), 'song.wav'))).toBe(true);
  });

  it('keeps a file another project still names when a layer is removed', async () => {
    const layer = (await uploadLayer(wav(3))).body.layer;
    const other = await projects.createProject({ name: 'Other Video', uploadedAudioFilename: 'song.wav' });
    await projects.mutateProjectRecord(other.id, (current) => ({ project: { ...current, audioLayers: [layer] } }));
    expect((await request(app).patch(base()).send({ audioLayers: [] })).status).toBe(200);
    expect(existsSync(join(MUSIC(), layer.filename))).toBe(true);
  });

  it('refuses a split outside the layer or within 0.1s of an edge, and an unknown layer', async () => {
    const layer = (await uploadLayer(wav(10), { startSec: 2 })).body.layer;
    for (const atSec of [1, 2.05, 11.95, 12, 30]) {
      const res = await split(layer.id, atSec);
      expect([atSec, res.status, res.body.code]).toEqual([atSec, 422, 'AUDIO_LAYER_SPLIT_RANGE']);
    }
    expect((await split('missing', 5)).status).toBe(404);
    expect((await request(app).post(`${base()}/audio-layers/${layer.id}/split`).send({})).status).toBe(400);
    expect(await layersOf()).toEqual([layer]);
    // A cut 0.1s in leaves exactly the minimum on the first half; the rest can be cut again.
    const [, rest] = (await split(layer.id, 2.1)).body.layers;
    expect((await split(rest.id, 8)).status).toBe(200);
  });

  it('splits an already trimmed layer on the right file time', async () => {
    const layer = (await uploadLayer(wav(10), { startSec: 3 })).body.layer;
    await request(app).patch(base()).send({ audioLayers: [{ id: layer.id, inSec: 2, outSec: 8 }] });
    const [first, second] = (await split(layer.id, 5)).body.layers;
    expect(first).toMatchObject({ startSec: 3, inSec: 2, outSec: 4 });
    expect(second).toMatchObject({ startSec: 5, inSec: 4, outSec: 8 });
  });

  it('duplicates a layer on the same file at a time, then Undo reverses the split and the duplicate', async () => {
    const layer = (await uploadLayer(wav(4), { startSec: 0 })).body.layer;
    const dup = await request(app).post(`${base()}/audio-layers/${layer.id}/duplicate`).send({ atSec: 6 });
    expect(dup.status).toBe(201);
    expect(dup.body.layer).toMatchObject({ filename: layer.filename, startSec: 6, label: layer.label });
    expect(dup.body.layer.id).not.toBe(layer.id);
    expect((await layersOf()).map((item) => item.id)).toEqual([layer.id, dup.body.layer.id]);

    expect((await split(layer.id, 2)).status).toBe(200);
    expect(await layersOf()).toHaveLength(3);
    const undoSplit = await request(app).post(`${base()}/scenes/undo`);
    expect(undoSplit.status).toBe(200);
    expect((await layersOf()).map((item) => item.id)).toEqual([layer.id, dup.body.layer.id]);
    expect((await layersOf())[0].outSec ?? null).toBeNull();
    expect((await request(app).post(`${base()}/scenes/undo`)).status).toBe(200);
    expect((await layersOf()).map((item) => item.id)).toEqual([layer.id]);
    // The duplicate's file is the layer's file, so nothing was deleted by Undo.
    expect(existsSync(join(MUSIC(), layer.filename))).toBe(true);
  });

  it('refuses Undo over layers that changed since the edit', async () => {
    const layer = (await uploadLayer(wav(4))).body.layer;
    await split(layer.id, 2);
    await request(app).patch(base()).send({ audioLayers: (await layersOf()).map(({ id }, i) => ({ id, volume: i ? 0.5 : 1 })) });
    const undo = await request(app).post(`${base()}/scenes/undo`);
    expect(undo.status).toBe(409);
    expect(undo.body.code).toBe('BOARD_CHANGED_SINCE_EDIT');
    expect(await layersOf()).toHaveLength(2);
    expect(undo.body.error).toContain('removed from Undo');
    expect(undo.body.context.boardUndo).toBeNull();
    expect((await request(app).post(`${base()}/scenes/undo`)).body.code).toBe('NOTHING_TO_UNDO');
  });

  it('a refused layer step is dropped so the step before it is reachable', async () => {
    const layer = (await uploadLayer(wav(8))).body.layer;
    await split(layer.id, 2);
    await split(layer.id, 1);
    const ids = (await layersOf()).map(({ id }) => id);
    await request(app).patch(base()).send({ audioLayers: ids.map((id, i) => ({ id, volume: i ? 0.5 : 1 })) });
    const refused = await request(app).post(`${base()}/scenes/undo`);
    expect([refused.status, refused.body.code]).toEqual([409, 'BOARD_CHANGED_SINCE_EDIT']);
    expect(refused.body.context.boardUndo).toMatchObject({ count: 1 });
    // The dropped step is gone; the older step refuses on its own merits instead of being stuck behind it.
    expect((await request(app).post(`${base()}/scenes/undo`)).body.code).toBe('BOARD_CHANGED_SINCE_EDIT');
    expect((await request(app).post(`${base()}/scenes/undo`)).body.code).toBe('NOTHING_TO_UNDO');
  });

  it('records and undoes a layer split on a storyboard-following video', async () => {
    const layer = (await uploadLayer(wav(6))).body.layer;
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, storyboardId: 'board-example', storyboardSync: true } }));
    expect((await split(layer.id, 3)).status).toBe(200);
    expect(await layersOf()).toHaveLength(2);
    expect((await request(app).post(`${base()}/scenes/undo`)).status).toBe(200);
    expect(await layersOf()).toHaveLength(1);
  });

  it('refuses the new routes without a session and runs them with one', async () => {
    const layer = (await uploadLayer(wav(6))).body.layer;
    auth.enabled = true; auth.session = false;
    for (const [path, body] of [['split', { atSec: 3 }], ['duplicate', { atSec: 3 }], ['use-original', {}], ['isolate-voice', {}]]) {
      const res = await request(app).post(`${base()}/audio-layers/${layer.id}/${path}`).send(body);
      expect([path, res.status, res.body.code]).toEqual([path, 401, 'AUTH_REQUIRED']);
    }
    expect((await request(app).post('/api/music-video/audio-layer-isolation/job-1/cancel')).status).toBe(401);
    expect(await layersOf()).toEqual([layer]);
    auth.session = true;
    expect((await split(layer.id, 3)).status).toBe(200);
    expect(await layersOf()).toHaveLength(2);
  });

  it('mixes two layers on one file, each with its own trim', async () => {
    const layer = (await uploadLayer(wav(6, { tone: true }), { startSec: 1 })).body.layer;
    const [first, second] = (await split(layer.id, 3)).body.layers;
    // Move the second half later so a gap of silence separates the halves.
    await request(app).patch(base()).send({ audioLayers: [{ id: first.id }, { id: second.id, startSec: 6 }] });
    const extras = await resolveSoundBedPath(await projects.getProject(project.id));
    expect(extras.layers.map((bed) => [bed.assetPath === extras.layers[0].assetPath, bed.offsetSec, bed.startSec, bed.durationSec])).toEqual([
      [true, 0, 1, 2],
      [true, 2, 6, 4],
    ]);
    const outPath = join(ROOT(), 'mixed.wav');
    const mix = buildSongAudioMix({ mainLabel: '[0:a]', soundBed: extras, voices: [], firstInputIdx: 1, durationSec: 12, outLabel: '[mixa]' });
    await runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-i', join(MUSIC(), 'song.wav'), ...mix.inputs,
      '-filter_complex', mix.filters.join(';'), '-map', '[mixa]', '-y', outPath] });
    expect(await probeVideoDuration(outPath)).toBeCloseTo(12, 1);
    // Heard 1-3s and 6-10s, silent in the gap and after.
    expect(await peakDb(outPath, 1.2, 2.8)).toBeGreaterThan(-12);
    expect(await peakDb(outPath, 3.2, 5.8)).toBeLessThan(-60);
    expect(await peakDb(outPath, 6.2, 9.8)).toBeGreaterThan(-12);
    expect(await peakDb(outPath, 10.2, 11.8)).toBeLessThan(-60);
  });

  describe('isolate voice', () => {
    const writeStems = (seconds) => async () => {
      const dir = join(ROOT(), 'fake-demucs');
      mkdirSync(dir, { recursive: true });
      const vocals = join(dir, 'vocals.wav');
      const instrumental = join(dir, 'no_vocals.wav');
      writeFileSync(vocals, wav(seconds, { tone: true }));
      writeFileSync(instrumental, wav(seconds));
      return { vocals, instrumental };
    };

    it('points the layer at the separated vocals, keeps the original, and Use original restores it', async () => {
      demucs.write = writeStems(6);
      const layer = (await uploadLayer(wav(6, { tone: true }), { startSec: 2 })).body.layer;
      await request(app).patch(base()).send({ audioLayers: [{ id: layer.id, inSec: 1, outSec: 5 }] });
      const started = await request(app).post(`${base()}/audio-layers/${layer.id}/isolate-voice`).send({});
      expect(started.status).toBe(202);
      const frame = await nextTerminalFrame(started.body.jobId);
      expect(frame.type).toBe('complete');
      expect(demucs.calls).toBe(1);

      const [isolated] = await layersOf();
      expect(isolated.filename).not.toBe(layer.filename);
      expect(isolated.filename).toMatch(/-vocals\.wav$/);
      expect(isolated).toMatchObject({ originalFilename: layer.filename, id: layer.id, startSec: 2, inSec: 1, outSec: 5 });
      expect(frame.layer?.filename ?? frame.project.audioLayers[0].filename).toBe(isolated.filename);
      expect(existsSync(join(MUSIC(), layer.filename))).toBe(true);
      expect(existsSync(join(MUSIC(), isolated.filename))).toBe(true);
      // It plays the stem, from its own file, with the trim kept.
      const extras = await resolveSoundBedPath(await projects.getProject(project.id));
      expect(extras.layers[0].assetPath.endsWith(isolated.filename)).toBe(true);

      expect((await request(app).post(`${base()}/audio-layers/${layer.id}/isolate-voice`).send({})).body.code).toBe('AUDIO_LAYER_ALREADY_ISOLATED');

      const back = await request(app).post(`${base()}/audio-layers/${layer.id}/use-original`).send({});
      expect(back.status).toBe(200);
      const [restored] = await layersOf();
      expect(restored).toEqual({ ...layer, inSec: 1, outSec: 5 });
      expect(restored.originalFilename).toBeUndefined();
      expect((await request(app).post(`${base()}/audio-layers/${layer.id}/use-original`).send({})).body.code).toBe('AUDIO_LAYER_NOT_ISOLATED');
      // The stem stays in the shared separation cache; a second isolation reuses it without another model run.
      const again = await request(app).post(`${base()}/audio-layers/${layer.id}/isolate-voice`).send({});
      expect((await nextTerminalFrame(again.body.jobId)).type).toBe('complete');
      expect(demucs.calls).toBe(1);
      expect((await layersOf())[0].filename).toBe(isolated.filename);
    });

    it('frees only the layer\'s own upload when an isolated layer is removed, never the shared stem', async () => {
      demucs.write = writeStems(4);
      const layer = (await uploadLayer(wav(4, { tone: true }))).body.layer;
      const frame = await nextTerminalFrame((await request(app).post(`${base()}/audio-layers/${layer.id}/isolate-voice`).send({})).body.jobId);
      const stem = frame.project.audioLayers[0].filename;
      await request(app).patch(base()).send({ audioLayers: [] });
      expect(existsSync(join(MUSIC(), layer.filename))).toBe(false);
      expect(existsSync(join(MUSIC(), stem))).toBe(true);
    });

    it('refuses an unknown layer', async () => {
      demucs.write = writeStems(2);
      expect((await request(app).post(`${base()}/audio-layers/missing/isolate-voice`).send({})).status).toBe(404);
      expect(demucs.calls).toBe(0);
    });
  });
});
