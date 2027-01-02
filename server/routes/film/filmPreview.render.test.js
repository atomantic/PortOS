/**
 * A Film preview shows the frames the film's own render shows (#28335): real ffmpeg renders a tiny film whole and then
 * previews one of its shots, and the two are compared frame by frame. The look pass needs a browser, so an ffmpeg stand-in
 * that draws what it was handed (each shot's look and text, on film time) takes its place in both.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { request } from '../../lib/testHelper.js';

const [W, H, FPS] = [96, 54, 24];
const ROOT = () => lazyTempDataRoot('portos-film-preview-render-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../lib/film/filmFrame.js', async original => ({ ...await original(), frameSize: () => ({ width: 96, height: 54 }) }));
vi.mock('../../services/musicVideo/filmLookFinish.js', () => ({
  filmLookFinishNeeded: () => true,
  applyFilmLookFinish: async ({ project, path, offsetSec = 0, signal }) => {
    // Three bars at the top: the film's frame number, the shot's own look and its text.
    const at = Math.round(offsetSec * 24);
    const during = key => project.scenes.filter(scene => scene[key])
      .map(scene => `between(N+${at},${Math.round(scene.startSec * 24)},${Math.round(scene.endSec * 24) - 1})`).join('+') || '0';
    const lum = `if(lt(Y,6),if(lt(X,mod(N+${at},96)),235,16),if(lt(Y,12)*(${during('filmLook')}),200,if(between(Y,12,17)*(${during('textEffect')}),90,lum(X,Y))))`;
    const { findFfmpeg, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
    const out = await runFfmpegProcess({ bin: await findFfmpeg(), signal, args: ['-v', 'error', '-i', path,
      '-vf', `geq=lum='${lum}':cb='cb(X,Y)':cr='cr(X,Y)'`, '-c:v', 'libx264', '-crf', '12', '-c:a', 'copy', '-y', `${path}.look.mp4`] });
    if (!out.ok) throw new Error(out.reason);
    await rename(`${path}.look.mp4`, path);
    return true;
  },
}));

const { findFfmpeg, findFfprobe } = await import('../../lib/ffmpeg.js');
const { readImageSize } = await import('../../lib/reactorStartingFrame.js');
const { default: router } = await import('../writersRoom.js');
const { getRenderJobStatus, loadProjects } = await import('../../services/videoTimeline/local.js');
const { loadHistory, mutateVideoHistory } = await import('../../services/videoGen/history.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
const [ffmpeg, ffprobe] = await Promise.all([findFfmpeg(), findFfprobe()]);
const run = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
const frames = path => {
  const pixels = run('-i', path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-');
  return Array.from({ length: pixels.length / (W * H) }, (_, i) => pixels.subarray(i * W * H, (i + 1) * W * H));
};
const difference = (a, b) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;

beforeAll(async () => {
  if (!ffmpeg || !ffprobe) return;
  await mkdir(join(ROOT(), 'videos'), { recursive: true });
  const takes = ['testsrc2', 'mandelbrot', 'testsrc', 'smptebars'].map((source, i) => {
    run('-f', 'lavfi', '-i', `${source}=s=${W}x${H}:r=${FPS}`, '-t', '3', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', join(ROOT(), 'videos', `take-${i}.mp4`));
    return { id: `upload-take${i}`, filename: `take-${i}.mp4`, numFrames: 3 * FPS, fps: FPS, width: W, height: H };
  });
  await mutateVideoHistory(() => takes);
}, 60_000);
afterAll(cleanupTempDataRoots);

it.skipIf(!ffmpeg || !ffprobe)('shows a shot with its look, text, in-shot effect and both cuts exactly as the whole film renders them', async () => {
  const { body: { id } } = await request(app).post('/api/writers-room/works').send({ title: 'Tiny film', kind: 'screenplay' });
  const base = `/api/writers-room/works/${id}`;
  // Lengths that do not fall on whole frames, so each cut's frame depends on the shots before it.
  const script = [['open', 0.71], ['before', 0.83], ['shot', 1.17], ['after', 0.9]]
    .map(([shot, sec], i) => `[[SHOT ${shot} ${sec}s]]\n[[TAKE take-${i}.mp4]]\nAction.`).join('\n');
  const saved = (await request(app).put(`${base}/draft`).send({ body: script })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  const finishing = await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: null, filmLook: { version: 2, grain: 0.3 }, shots: {
    before: { clipStartSec: 0.5, cutEffect: { style: 'dissolve', overlapSec: 0.5 } },
    shot: { clipStartSec: 0.5, filmLook: { version: 2, vignette: 0.9 }, textEffect: { text: 'Later' }, glitches: [{ atSec: 0.4, style: 'camera-flash' }], wipeOut: { style: 'push-left', lengthSec: 0.4 } },
  } });
  expect(finishing.status, JSON.stringify(finishing.body)).toBe(200);
  const version = { draftId: draft.id, contentHash: draft.contentHash, finishingRevision: finishing.body.revision };

  const film = await request(app).post(`${base}/film-render`).send({ ...version, target: 'film', soundtrackRevision: null });
  expect(film.status, JSON.stringify(film.body)).toBe(200);
  await vi.waitFor(() => expect(getRenderJobStatus(film.body.jobId).status).not.toBe('running'), { timeout: 60_000, interval: 50 });
  expect(getRenderJobStatus(film.body.jobId)).toMatchObject({ status: 'complete' });
  const exported = (await loadHistory()).find(entry => entry.id === film.body.jobId);
  const whole = frames(join(ROOT(), 'videos', exported.filename));
  const state = async () => ({ history: await loadHistory(), projects: await loadProjects(), cuts: (await request(app).get(`${base}/film-cuts`)).body,
    videos: await readdir(join(ROOT(), 'videos')) });
  const unchanged = await state();

  const preview = await request(app).post(`${base}/film/preview`).send({ ...version, startShotId: 'shot' });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect(preview.body.notes).toEqual([]);
  // The film's cuts sit on frames 17, 37, 65 and 87. The preview adds half a second on each side.
  const [from, to] = [37 - 12, 65 + 12];
  const shown = frames(preview.body.files.video);
  expect(shown).toHaveLength(to - from);
  for (const [i, frame] of shown.entries()) expect(difference(frame, whole[from + i]), `film frame ${from + i}`).toBeLessThan(5);
  // The look pass drew them at the film's time: its first bar is one pixel wide for each film frame. The codec blurs its edge.
  const row = (frame, y) => frame.subarray(W * y, W * (y + 1));
  const late = (images, first) => images.reduce((sum, frame, i) => sum + row(frame, 2).filter(value => value > 125).length - (first + i), 0) / images.length;
  expect(Math.abs(late(shown, from))).toBeLessThan(0.4);
  expect(Math.abs(late(whole, 0))).toBeLessThan(0.4);
  // The shot's own look and its text are on its frames only.
  const level = (filmFrame, y) => row(shown[filmFrame - from], y).reduce((sum, value) => sum + value, 0) / W;
  for (const [y, drawn] of [[8, 200], [14, 90]]) {
    for (const filmFrame of [37, 64]) expect(Math.abs(level(filmFrame, y) - drawn), `bar ${y} on film frame ${filmFrame}`).toBeLessThan(12);
    for (const filmFrame of [36, 65]) expect(Math.abs(level(filmFrame, y) - drawn), `bar ${y} on film frame ${filmFrame}`).toBeGreaterThan(12);
  }
  // Without the dissolve, the in-shot effect and the wipe, those frames are another picture.
  const plain = (await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: finishing.body.revision, shots: {
    before: { clipStartSec: 0.5 }, shot: { clipStartSec: 0.5 },
  } })).body;
  const bare = frames((await request(app).post(`${base}/film/preview`).send({ ...version, finishingRevision: plain.revision, startShotId: 'shot' })).body.files.video);
  for (const filmFrame of [36, 47, 67]) expect(difference(bare[filmFrame - from].subarray(W * 18), whole[filmFrame].subarray(W * 18)), `film frame ${filmFrame}`).toBeGreaterThan(15);
  expect(await state()).toEqual(unchanged);

  // Three pictures a row, each 360 wide, for the eight moments it picks.
  const { width, height } = await readImageSize(preview.body.files.sheet);
  expect(preview.body.timesSec).toHaveLength(8);
  expect([width, height]).toEqual([3 * 360 + 8, 3 * 202 + 8]);
}, 120_000);
