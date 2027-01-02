import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request, startLoopbackServer, closeLoopbackServer } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { filmScript } from '../../lib/film/filmScript.js';
import { filmCuePictureStale } from '../../lib/film/soundtrack/cuePicture.js';
import { resolveSoundtrackCues } from '../../lib/film/soundtrack/cues.js';

const ROOT = () => lazyTempDataRoot('portos-film-audio-cue-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../services/instanceIdentity.js', async original => ({ ...await original(), ensureInstanceId: async () => 'fixture-install' }));
vi.mock('../../services/videoGen/history.js', async original => {
  const readHistory = async () => ['a', 'b', 'c'].map(name => ({
    id: `upload-${name.repeat(8)}`, filename: `${name}.mp4`, numFrames: 96, fps: 24, width: 160, height: 90,
  }));
  return { ...await original(), loadHistory: readHistory, readHistorySnapshot: readHistory };
});
const limit = vi.hoisted(() => ({ value: 300 }));
vi.mock('../../services/settings.js', async original => ({ ...await original(), getSettings: async () => ({ videoAudioTrackLimit: limit.value }) }));
const provider = vi.hoisted(() => ({ inspectRunwayCreative: vi.fn(), previewRunwayCreative: vi.fn(), submitRunwayCreative: vi.fn(), getRunwayCreativeTask: vi.fn(), importRunwayCreativeTask: vi.fn() }));
vi.mock('../../services/runwayCreative/media.js', () => provider);
const { findFfmpeg, findFfprobe, hasAudioStream, probeVideoDuration, probeVideoGeometry, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
const { withSeekableStoredZip64 } = await import('../../lib/projectBundles/seekableStoredZip64.js');
const { default: router } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
const script = ['[[SHOT pre 1s]]', '[[TAKE a.mp4]]', 'Before.', '[[SHOT a 2s]]', '[[TAKE a.mp4]]', '[[SOUND Door closes]]', 'One.',
  '[[SHOT b 2s]]', '[[TAKE b.mp4]]', 'Two.', '[[SHOT c 2s]]', '[[TAKE c.mp4]]', 'Three.'].join('\n');
const snapshot = draft => ({ contentHash: draft.contentHash, soundtrackRevision: draft.soundtrack?.revision ?? null, finishingRevision: draft.finishing?.revision ?? null });

afterAll(cleanupTempDataRoots);
beforeEach(() => {
  for (const mock of Object.values(provider)) mock.mockReset();
  provider.previewRunwayCreative.mockResolvedValue({ credits: null });
  provider.inspectRunwayCreative.mockResolvedValue({ models: { audio: [{ id: 'seed-audio-1.5', promptLimit: 8000, videoReference: { localUpload: true, min: 4, max: 360, maxBytes: 128 * 1024 ** 2 } }] } });
});
beforeAll(async () => {
  if (!ffmpeg || !ffprobe) return;
  await mkdir(join(ROOT(), 'videos'), { recursive: true });
  await mkdir(join(ROOT(), 'music'), { recursive: true });
  for (const [name, color] of [['a', 'red'], ['b', 'lime'], ['c', 'blue']]) {
    const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=24:d=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-vf', `drawbox=color=${color}:t=fill:enable='gte(t,1)*lt(t,3)'`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(ROOT(), 'videos', `${name}.mp4`)] });
    expect(result.ok, result.reason).toBe(true);
  }
  for (const name of ['score', 'candidate', 'other']) {
    const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=9', join(ROOT(), 'music', `${name}.wav`)] });
    expect(result.ok, result.reason).toBe(true);
  }
}, 60_000);

async function setup() {
  const created = await request(app).post('/api/writers-room/works').send({ title: 'Cue film', kind: 'screenplay' });
  const base = `/api/writers-room/works/${created.body.id}`;
  const save = async body => (await request(app).put(`${base}/draft`).send({ body })).body;
  const work = await save(script);
  const slot = `${base}/versions/${work.activeDraftVersionId}/soundtrack`;
  const finishing = await request(app).put(`${base}/versions/${work.activeDraftVersionId}/finishing`).send({ baseRevision: null,
    shots: Object.fromEntries(['a', 'b', 'c'].map(id => [id, { clipStartSec: 1, clipVolume: 1 }])) });
  expect(finishing.status).toBe(200);
  const bound = await request(app).put(slot).send({ baseRevision: null, tracks: [{ role: 'score', filename: 'score.wav', gain: 0.4 }] });
  expect(bound.status).toBe(200);
  const read = async () => (await request(app).get(base)).body.drafts.find(draft => draft.id === work.activeDraftVersionId);
  const preview = async (overrides = {}) => request(app).post(`${slot}/audio-cue/preview`).send({ ...snapshot(await read()), startShotId: 'a', endShotId: 'c',
    role: 'effects', model: 'seed-audio-1.5', prompt: 'Footsteps', includeSoundNotes: true, ...overrides });
  const act = (id, action, fields = {}) => request(app).post(`${slot}/audio-cue/action`).send({ id, action, ...fields });
  return { base, save, read, preview, act, slot };
}

it.skipIf(!ffmpeg || !ffprobe)('prepares only the trimmed silent range, submits once, retries import, checks staleness and binds without replacing the mix', async () => {
  const film = await setup();
  const tooShort = await film.preview({ endShotId: 'a' });
  expect(tooShort.status).toBe(422);
  expect(JSON.stringify(tooShort.body)).toContain('Extend');
  const missingPath = join(ROOT(), 'videos', 'b.mp4');
  await rename(missingPath, `${missingPath}.held`);
  try {
    const missing = await film.preview();
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: 'Shot 3 (b): the clip "b.mp4" is missing. Choose another take or bring the file back.', context: { missingShotIds: ['b'] } });
  } finally { await rename(`${missingPath}.held`, missingPath); }
  const preview = await film.preview();
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const { id, prompt, picture } = preview.body.candidate;
  expect(picture.map(shot => [shot.shotId, shot.clipStartSec, shot.durationSec])).toEqual([['a', 1, 2], ['b', 1, 2], ['c', 1, 2]]);
  expect(preview.body.candidate).toMatchObject({ durationSec: 6, referenceDuration: 6, credits: null });
  expect(prompt).toContain('Shot a: Door closes');
  expect(provider.submitRunwayCreative).not.toHaveBeenCalled();
  // Hold the actual paid boundary while a duplicate HTTP request and an unrelated draft edit arrive.
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  provider.submitRunwayCreative.mockImplementationOnce(async input => {
    started.resolve();
    expect(input).toMatchObject({ model: 'seed-audio-1.5', prompt, uploadedReference: true });
    expect(await probeVideoDuration(input.referenceFile.path)).toBe(6);
    expect(await hasAudioStream(input.referenceFile.path)).toBe(false);
    for (const [time, channel] of [[0.5, 0], [2.5, 1], [4.5, 2]]) {
      const chunks = [];
      const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-ss', String(time), '-i', input.referenceFile.path,
        '-vf', 'scale=1:1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], onStdout: chunk => chunks.push(chunk) });
      expect(result.ok, result.reason).toBe(true);
      const pixel = Buffer.concat(chunks);
      expect(pixel[channel]).toBeGreaterThan(200);
      expect(pixel[(channel + 1) % 3]).toBeLessThan(20);
      expect(pixel[(channel + 2) % 3]).toBeLessThan(20);
    }
    await release.promise;
    return { id: 'runway-task-1', kind: 'audio' };
  });
  const first = film.act(id, 'generate');
  const pending = first.then(result => result);
  await Promise.race([started.promise, pending.then(result => { throw new Error(`Generation ended early: ${JSON.stringify(result.body)}`); })]);
  const duplicate = film.act(id, 'generate').then(result => result);
  try {
    const changed = script.replace('[[SHOT b 2s]]', '[[SHOT b 2.5s]]');
    await film.save(changed);
    expect((await film.read()).audioCue.candidate.status).toBe('submitting');
    expect(filmCuePictureStale(preview.body.candidate, filmScript(changed).scenes, (await film.read()).finishing)).toBe(true);
  } finally { release.resolve(); }
  expect((await pending).body.candidate.taskId).toBe('runway-task-1');
  expect((await duplicate).body.candidate.taskId).toBe('runway-task-1');
  expect(provider.submitRunwayCreative).toHaveBeenCalledTimes(1);
  provider.getRunwayCreativeTask.mockResolvedValueOnce({ status: 'ready', outputs: [{ index: 0, label: 'Audio 1' }] });
  expect((await film.act(id, 'refresh')).body.candidate.status).toBe('ready');
  provider.importRunwayCreativeTask.mockRejectedValueOnce(Object.assign(new Error('Import failed'), { status: 422 })).mockResolvedValueOnce({ trackId: 'test-track', filename: 'candidate.wav' });
  expect((await film.act(id, 'import', { outputIndex: 0 })).status).toBeGreaterThanOrEqual(400);
  expect((await film.read()).audioCue.candidate.status).toBe('ready');
  expect((await film.act(id, 'import', { outputIndex: 0 })).body.candidate.filename).toBe('candidate.wav');
  const attach = async () => film.act(id, 'attach', { ...snapshot(await film.read()), label: 'Door and steps', gain: 0.6 });
  expect((await attach()).status).toBe(409);
  // Retiming a shot before the range leaves the candidate current and moves its anchor.
  const retimed = script.replace('[[SHOT pre 1s]]', '[[SHOT pre 1.5s]]');
  await film.save(retimed);
  const stale = snapshot(await film.read());
  await request(app).put(film.slot).send({ baseRevision: stale.soundtrackRevision, tracks: [{ role: 'score', filename: 'score.wav', gain: 0.3 }] });
  expect((await film.act(id, 'attach', { ...stale, label: 'Door and steps', gain: 0.6 })).status).toBe(409);
  const soundtrack = await film.read();
  await request(app).put(film.slot).send({ baseRevision: soundtrack.soundtrack.revision, tracks: [{ role: 'master', filename: 'other.wav' }] });
  expect((await attach()).status).toBe(422);
  const master = await film.read();
  await request(app).put(film.slot).send({ baseRevision: master.soundtrack.revision, tracks: [{ role: 'score', filename: 'score.wav', gain: 0.3 }] });
  limit.value = 1;
  try { expect((await attach()).status).toBe(422); } finally { limit.value = 300; }
  expect((await film.read()).audioCue.candidate.status).toBe('imported');
  const bound = await attach();
  expect(bound.status, JSON.stringify(bound.body)).toBe(200);
  expect(bound.body.soundtrack.tracks).toMatchObject([{ filename: 'score.wav', gain: 0.3 }, { filename: 'candidate.wav', role: 'effects', gain: 0.6, endSec: 6, anchorShotId: 'a', anchorAtSec: 1.5, runwayCue: { picture, prompt, taskId: 'runway-task-1' } }]);
  const current = await film.read();
  expect(current.audioCue.candidate).toBeNull();
  const placed = resolveSoundtrackCues(filmScript(retimed), current.soundtrack.tracks).at(-1);
  expect(placed).toMatchObject({ startSec: 1.5, stopSec: 7.5, gain: 0.6 });
  const cutInput = { ...snapshot(current), target: 'film', draftId: current.id };
  const cut = await request(app).post(`${film.base}/film-chapter-cut`).send(cutInput);
  expect(cut.status).toBe(201);
  expect(cut.body.audio.tracks.at(-1)).toMatchObject({ assetFile: 'candidate.wav', startSec: 1.5, durationSec: 6, volume: 0.6 });
  const listener = await startLoopbackServer(app);
  try {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}${film.base}/film-otio-export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cutInput) });
    expect(response.status).toBe(200);
    const path = join(ROOT(), 'cut.zip');
    await writeFile(path, Buffer.from(await response.arrayBuffer()));
    await withSeekableStoredZip64(path, async reader => {
      const otio = JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString());
      const effects = otio.tracks.children.at(-1);
      expect(effects.name).toBe('Effects');
      expect(effects.children[0].source_range.duration.value).toBe(36);
      expect(effects.children[1].source_range.duration.value).toBe(144);
      const cue = effects.children[1];
      expect(cue.metadata.portos.bakedGain).toBe(0.6);
      const gainedPath = join(ROOT(), 'exported-cue.wav');
      await writeFile(gainedPath, await reader.readSmall(cue.media_reference.target_url, 4 * 1024 * 1024));
      async function peak(path) {
        const chunks = [];
        const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-i', path, '-t', '0.2', '-f', 's16le', 'pipe:1'], onStdout: chunk => chunks.push(chunk) });
        expect(result.ok).toBe(true);
        const pcm = Buffer.concat(chunks);
        let max = 0;
        for (let offset = 0; offset < pcm.length; offset += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(offset)));
        return max;
      }
      expect(await peak(gainedPath) / await peak(join(ROOT(), 'music', 'candidate.wav'))).toBeCloseTo(0.6, 2);
    });
  } finally { await closeLoopbackServer(listener); }
  // A changed take/duration flags the bound cue through the same picture signature.
  expect(filmCuePictureStale(placed.runwayCue, filmScript(retimed.replace('[[SHOT c 2s]]', '[[SHOT c 3s]]')).scenes, current.finishing)).toBe(true);
}, 120_000);

it.skipIf(!ffmpeg || !ffprobe)('never replays an ambiguous paid submission, even after reloading its persisted candidate', async () => {
  provider.submitRunwayCreative.mockRejectedValueOnce(Object.assign(new Error('Moderation refusal: Prompt flagged.'), { code: 'RUNWAY_CREATIVE_ERROR' }));
  const film = await setup();
  const preview = await film.preview();
  expect(preview.status).toBe(200);
  const { id } = preview.body.candidate;
  expect((await film.act(id, 'generate')).body.candidate.status).toBe('unknown');
  expect((await film.read()).audioCue.candidate).toMatchObject({ status: 'unknown', message: 'Moderation refusal: Prompt flagged.' });
  expect((await film.act(id, 'generate')).body.candidate.status).toBe('unknown');
  expect(provider.submitRunwayCreative).toHaveBeenCalledTimes(1);
  expect((await film.act(id, 'discard')).body.candidate).toBeNull();
  expect((await film.act(id, 'generate')).status).toBe(409);
  expect(provider.submitRunwayCreative).toHaveBeenCalledTimes(1);
}, 60_000);

it.skipIf(!ffmpeg || !ffprobe)('uses the visible portrait crop for the synced cue reference', async () => {
  const film = await setup();
  const draft = await film.read();
  const frame = { aspect: '9:16', height: 1920, sourceAspect: '16:9', fit: 'crop' };
  const saved = await request(app).put(`${film.base}/versions/${draft.id}/finishing`).send({
    baseRevision: draft.finishing.revision, frame, shots: { a: { framing: { fit: 'crop', x: 0, y: 50 } } },
  });
  expect(saved.status).toBe(200);
  const preview = await film.preview();
  expect(preview.status).toBe(200);
  const { id, picture } = preview.body.candidate;
  expect(picture[0].crop).toEqual({ aspect: '9:16', x: 0, y: 50 });
  let geometry;
  provider.submitRunwayCreative.mockImplementationOnce(async input => {
    geometry = await probeVideoGeometry(input.referenceFile.path);
    return { id: 'runway-task-portrait', kind: 'audio' };
  });
  expect((await film.act(id, 'generate')).status).toBe(200);
  expect(geometry).toMatchObject({ width: 720, height: 1280, durationSec: 6 });
}, 60_000);

it.skipIf(!ffmpeg || !ffprobe)('rounds fractional shot boundaries cumulatively before encoding the reference', async () => {
  const film = await setup();
  const fractional = Array.from({ length: 10 }, (_, index) => `[[SHOT s${index} 0.51s]]\n[[TAKE a.mp4]]\nShot ${index}.`).join('\n');
  await film.save(fractional);
  const preview = await film.preview({ startShotId: 's0', endShotId: 's9' });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect(preview.body.candidate.durationSec).toBe(5.1);
  expect(preview.body.candidate.picture).toHaveLength(10);
  expect(Math.abs(preview.body.candidate.referenceDuration - 5.1)).toBeLessThan(1 / 24);
}, 60_000);

const dedicated = [
  { id: 'effects-model', source: 'effects', promptLimit: 8000, seconds: { min: 1, max: 30 }, videoReference: { localUpload: true, min: 4, max: 360, maxBytes: 128 * 1024 ** 2 } },
  { id: 'music-model', source: 'music', instrumental: true, promptLimit: 8000, seconds: { min: 1, max: 120 } },
  { id: 'vocal-music-model', source: 'music', instrumental: false, promptLimit: 8000, seconds: { min: 1, max: 120 } },
];

it.skipIf(!ffmpeg || !ffprobe)('runs effects and instrumental score as separate text-only passes over a fractional range without staging picture', async () => {
  provider.inspectRunwayCreative.mockResolvedValue({ models: { audio: dedicated } });
  provider.previewRunwayCreative.mockResolvedValue({ credits: 7 });
  const film = await setup();
  const fractional = Array.from({ length: 10 }, (_, index) => `[[SHOT s${index} 0.51s]]\n[[TAKE a.mp4]]\nShot ${index}.`).join('\n');
  await film.save(fractional);
  const range = { startShotId: 's0', endShotId: 's9' };
  // A tool never stands in for another: a score cannot use the effects model, a vocal model is refused, a score role cannot be effects.
  expect((await film.preview({ ...range, source: 'music', role: 'score', model: 'effects-model' })).status).toBe(422);
  expect((await film.preview({ ...range, source: 'music', role: 'score', model: 'vocal-music-model' })).status).toBe(422);
  expect((await film.preview({ ...range, source: 'music', role: 'effects', model: 'music-model' })).status).toBe(400);
  expect(provider.submitRunwayCreative).not.toHaveBeenCalled();

  const effects = await film.preview({ ...range, source: 'effects', syncPicture: false, role: 'effects', model: 'effects-model', includeSoundNotes: false });
  expect(effects.status, JSON.stringify(effects.body)).toBe(200);
  expect(effects.body.candidate).toMatchObject({ source: 'effects', tool: 'generate_sound_effect', pictureDependent: false, durationSec: 5.1, generatedSeconds: 6, credits: 7 });
  expect(effects.body.candidate.referenceHash).toBeUndefined();
  expect(effects.body.candidate.prompt).toContain('No speech');
  const { id } = effects.body.candidate;
  provider.submitRunwayCreative.mockResolvedValueOnce({ id: 'effects-task-1', kind: 'audio' });
  expect((await film.act(id, 'generate')).body.candidate.taskId).toBe('effects-task-1');
  expect((await film.act(id, 'generate')).body.candidate.taskId).toBe('effects-task-1');
  expect(provider.submitRunwayCreative).toHaveBeenCalledTimes(1);
  const sent = provider.submitRunwayCreative.mock.calls[0][0];
  expect(sent).toMatchObject({ kind: 'audio', model: 'effects-model', audioTool: 'generate_sound_effect', audioSeconds: 6 });
  expect(sent.referenceFile).toBeUndefined();
  expect(sent.uploadedReference).toBeUndefined();
  provider.getRunwayCreativeTask.mockResolvedValueOnce({ status: 'ready', outputs: [{ index: 0, label: 'Audio 1' }] });
  expect((await film.act(id, 'refresh')).body.candidate.status).toBe('ready');
  provider.importRunwayCreativeTask.mockResolvedValueOnce({ trackId: 'fx-track', filename: 'candidate.wav' });
  expect((await film.act(id, 'import', { outputIndex: 0 })).body.candidate.filename).toBe('candidate.wav');
  expect(provider.importRunwayCreativeTask.mock.calls[0][0]).toMatchObject({ audioTool: 'generate_sound_effect' });
  // Retiming a shot inside the range changes the picture, but a text-only cue stays attachable.
  await film.save(fractional.replace('[[SHOT s9 0.51s]]', '[[SHOT s9 0.75s]]'));
  const attached = await film.act(id, 'attach', { ...snapshot(await film.read()), label: 'Room tone', gain: 0.5 });
  expect(attached.status, JSON.stringify(attached.body)).toBe(200);
  const fx = attached.body.soundtrack.tracks.find(track => track.role === 'effects');
  expect(fx.runwayCue).toMatchObject({ tool: 'generate_sound_effect', pictureDependent: false, generatedSeconds: 6 });
  expect(fx.endSec).toBe(5.1);
  const cuts = (await film.read()).soundtrack.tracks;
  expect(cuts.filter(track => track.role === 'score')).toHaveLength(1);

  // The score pass is independent of the effects cue that is already attached.
  const score = await film.preview({ ...range, endShotId: 's8', source: 'music', role: 'score', model: 'music-model', includeSoundNotes: false });
  expect(score.status, JSON.stringify(score.body)).toBe(200);
  expect(score.body.candidate).toMatchObject({ tool: 'generate_music', pictureDependent: false, generatedSeconds: 5 });
  expect(score.body.candidate.prompt).toContain('instrumental');
  expect((await film.act(score.body.candidate.id, 'discard')).body.candidate).toBeNull();
  expect((await film.read()).soundtrack.tracks).toEqual(cuts);
}, 60_000);

const importedCandidate = async (film, overrides, filename, mediaSec) => {
  const preview = await film.preview({ includeSoundNotes: false, ...overrides });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const { id } = preview.body.candidate;
  provider.submitRunwayCreative.mockResolvedValueOnce({ id: 'runway-task-9', kind: 'audio' });
  await film.act(id, 'generate');
  provider.getRunwayCreativeTask.mockResolvedValueOnce({ status: 'ready', outputs: [{ index: 0, label: 'Audio 1' }] });
  await film.act(id, 'refresh');
  provider.importRunwayCreativeTask.mockResolvedValueOnce({ trackId: 'library-track', filename, mediaSec });
  expect((await film.act(id, 'import', { outputIndex: 0 })).body.candidate.status).toBe('imported');
  return preview.body.candidate;
};

it.skipIf(!ffmpeg || !ffprobe)('speaks exactly the written line and keeps it beside a recorded read, without moving the cue', async () => {
  const film = await setup();
  const mic = { role: 'voiceover', id: 'line-1', filename: 'score.wav', label: 'Scratch', origin: 'microphone', durationSec: 9, offsetSec: 0.25, gain: 0.7, muted: true, anchorShotId: 'b', anchorAtSec: 3 };
  const master = { role: 'master', filename: 'other.wav', label: '', offsetSec: 0, gain: 1, muted: false };
  expect((await request(app).put(film.slot).send({ baseRevision: (await film.read()).soundtrack.revision, tracks: [master, mic] })).status).toBe(200);
  const line = { source: 'voice', role: 'voiceover', startShotId: 'b', endShotId: 'b', prompt: 'Hold the line.' };
  expect((await film.preview({ ...line, role: 'effects', includeSoundNotes: false })).status).toBe(400);
  expect((await film.preview({ ...line, includeSoundNotes: true })).status).toBe(400);
  const candidate = await importedCandidate(film, line, 'candidate.wav', 1.5);
  expect(candidate).toMatchObject({ prompt: 'Hold the line.', additions: [], tool: 'generate_speech', pictureDependent: false, credits: null });
  const sent = provider.submitRunwayCreative.mock.calls[0][0];
  expect(sent).toMatchObject({ prompt: 'Hold the line.', audioTool: 'generate_speech' });
  expect(sent.referenceFile ?? sent.uploadedReference).toBeUndefined();

  const attach = async (fields) => film.act(candidate.id, 'attach', { ...snapshot(await film.read()), label: 'Runway read', gain: 1, ...fields });
  expect((await attach({ trackKey: 'master' })).status).toBe(409);
  expect((await attach({ trackKey: 'gone' })).status).toBe(409);
  expect((await film.read()).soundtrack.tracks).toEqual([master, mic]);
  const kept = await attach({ trackKey: 'line-1' });
  expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  const { filename, label, origin, durationSec, ...place } = mic;
  expect(kept.body.soundtrack.tracks).toEqual([master, { ...place, filename: 'candidate.wav', label: 'Runway read', origin: 'generated', durationSec: 1.5,
    generation: { provider: 'Runway Creative', model: 'seed-audio-1.5', input: 'Hold the line.' }, takes: [{ filename, label, origin, durationSec }] }]);
  expect((await film.read()).soundtrack.tracks).toEqual(kept.body.soundtrack.tracks);
}, 60_000);

it.skipIf(!ffmpeg || !ffprobe)('keeps a generated score as an alternative while the current score keeps playing', async () => {
  provider.inspectRunwayCreative.mockResolvedValue({ models: { audio: dedicated } });
  const film = await setup();
  const [score] = (await film.read()).soundtrack.tracks;
  const candidate = await importedCandidate(film, { source: 'music', role: 'score', model: 'music-model' }, 'candidate.wav', 6);
  const attached = await film.act(candidate.id, 'attach', { ...snapshot(await film.read()), label: 'Strings', gain: 1, trackKey: 'score', keep: true });
  expect(attached.status, JSON.stringify(attached.body)).toBe(200);
  expect(attached.body.soundtrack.tracks).toEqual([{ ...score, takes: [{ filename: 'candidate.wav', label: 'Strings', origin: 'generated', durationSec: 6,
    generation: { provider: 'Runway Creative', model: 'music-model', input: candidate.prompt } }] }]);
}, 60_000);

it.skipIf(!ffmpeg || !ffprobe)('saves the draft while Runway is still answering the estimate, and refuses the preview of the text it replaced', async () => {
  const film = await setup();
  const line = { source: 'voice', role: 'voiceover', startShotId: 'b', endShotId: 'b', prompt: 'Hold the line.', includeSoundNotes: false };
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  provider.previewRunwayCreative.mockImplementationOnce(() => { asked.resolve(); return answer.promise; });
  const preview = film.preview(line).then(result => result);
  await asked.promise;
  const before = (await film.read()).contentHash;
  try {
    await film.save(script.replace('Two.', 'Two, rewritten.'));
    expect((await film.read()).contentHash).not.toBe(before);
  } finally { answer.resolve({ credits: 3 }); }
  const refused = await preview;
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain('Reload and preview again');
  expect((await film.read()).audioCue?.candidate ?? null).toBeNull();

  provider.previewRunwayCreative.mockRejectedValueOnce(new Error('Runway did not answer'));
  const unknown = await film.preview(line);
  expect(unknown.status, JSON.stringify(unknown.body)).toBe(200);
  expect(unknown.body.candidate).toMatchObject({ status: 'preview', credits: null });
}, 60_000);
