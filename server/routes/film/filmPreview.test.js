// POST /works/:id/film/preview with ffmpeg and the look pass replaced: what is drawn, for whom, and what is left behind.
// filmPreview.render.test.js compares the real picture with the film's own render.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { closeLoopbackServer, nextCall, request, startLoopbackServer, waitForAbort } from '../../lib/testHelper.js';

const ROOT = () => lazyTempDataRoot('portos-film-preview-');
const isolated = { dataRoot: ROOT };
const h = vi.hoisted(() => ({ ffmpeg: vi.fn(), look: vi.fn(), joined: vi.fn() }));
vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../lib/fileUtils.js', async original => makePathsProxy(await original(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../lib/ffmpeg.js', async original => ({
  ...await original(), findFfmpeg: async () => 'ffmpeg-fixture', probeVideoDuration: async () => 30,
  bt709TagFilter: async () => null, vfrSyncArgs: async () => [], runFfmpegProcess: h.ffmpeg,
}));
// Called as each request starts to wait for a render.
vi.mock('../../lib/abortTimeout.js', async original => {
  const real = await original();
  return { ...real, awaitWithAbort: (...args) => { h.joined(); return real.awaitWithAbort(...args); } };
});
vi.mock('../../services/musicVideo/filmLookFinish.js', async original => ({ ...await original(), applyFilmLookFinish: h.look }));

const { default: router } = await import('../writersRoom.js');
const { mutateVideoHistory } = await import('../../services/videoGen/history.js');
const { listActiveRenders, trackedRenderMap } = await import('../../services/renderActivity.js');
const { pruneFilmPreviews } = await import('../../services/writersRoom/film/previewFiles.js');
const { resolveFilmCut } = await import('../../services/writersRoom/filmChapterCut.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
// Stands in for a Video Timeline export. The module's own map is private, so this one takes its place once it is loaded.
await import('../../services/videoTimeline/local.js');
const exports = trackedRenderMap('video-timeline');
const folder = () => join(ROOT(), 'video-thumbnails', 'film-previews');
const files = async () => (await readdir(folder()).catch(() => [])).sort();

const encode = async ({ args }) => { await writeFile(args.at(-1), 'picture'); return { ok: true }; };
/** An encode that runs until it is stopped, as `runFfmpegProcess` answers then. */
const endless = async ({ signal }) => { await waitForAbort(signal); return { ok: false, reason: 'ffmpeg killed by SIGTERM' }; };
const draws = () => h.ffmpeg.mock.calls.map(([{ args }]) => args).filter(args => args.includes('-filter_complex'));
const inputs = args => args.flatMap((arg, i) => (args[i - 1] === '-i' ? [basename(arg, '.mp4')] : []));
const shownFrames = args => args[args.indexOf('-filter_complex') + 1].match(/\[outv\]trim=start_frame=(\d+):end_frame=(\d+)/).slice(1).map(Number);

beforeAll(async () => {
  await mkdir(join(ROOT(), 'videos'), { recursive: true });
  const names = ['a', 'b', 'c', 'd', 'e', 'phone'];
  for (const name of names) await writeFile(join(ROOT(), 'videos', `${name}.mp4`), name);
  await mutateVideoHistory(() => names.map(name => ({ id: `upload-${name.repeat(8)}`, filename: `${name}.mp4`, numFrames: 720, fps: name === 'phone' ? 30 : 24, width: 1280, height: 720 })));
});
beforeEach(async () => {
  exports.clear();
  h.ffmpeg.mockReset().mockImplementation(encode);
  h.look.mockReset().mockResolvedValue(true);
  h.joined.mockReset();
  await rm(folder(), { recursive: true, force: true });
});
afterAll(cleanupTempDataRoots);

const five = [['a', 6], ['b', 5], ['c', 3], ['d', 5], ['e', 6]];
const script = shots => shots.map(([id, sec, take = id]) => `[[SHOT ${id} ${sec}s]]\n${take ? `[[TAKE ${take}.mp4]]\n` : ''}Action ${id}.`).join('\n');
async function film({ body = script(five), ...finishing } = {}) {
  const { body: { id } } = await request(app).post('/api/writers-room/works').send({ title: 'Preview film', kind: 'screenplay' });
  const base = `/api/writers-room/works/${id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body })).body;
  const draft = saved.drafts.find(item => item.id === saved.activeDraftVersionId);
  const version = { draftId: draft.id, contentHash: draft.contentHash, finishingRevision: null };
  const finish = async (settings) => {
    const response = await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: version.finishingRevision, ...settings });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    version.finishingRevision = response.body.revision;
  };
  if (Object.keys(finishing).length) await finish(finishing);
  const preview = (fields = {}) => request(app).post(`${base}/film/preview`).send({ ...version, startShotId: 'c', ...fields });
  return { base, version, finish, preview };
}

it('draws the shot with the neighbours its cuts need, from before its cut, and answers with files to open', async () => {
  const { preview } = await film({ shots: {
    b: { cutEffect: { style: 'dissolve', overlapSec: 3 } },
    c: { filmLook: { version: 2, grain: 0.3 }, wipeOut: { style: 'push-left', lengthSec: 2 } },
  } });
  const response = await preview();
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const [args] = draws();
  expect(draws()).toHaveLength(1);
  expect(inputs(args)).toEqual(['b', 'c', 'd']);
  expect(args).toContain('-an');
  // b is 120 frames and c 72. Half the 3 s dissolve shows before the cut, and the whole 2 s wipe after the next.
  expect(shownFrames(args)).toEqual([120 - 36, 192 + 48]);
  // The look pass runs on film time: b starts at 6 s, c at 11 s.
  expect(h.look).toHaveBeenCalledOnce();
  expect(h.look.mock.calls[0][0]).toMatchObject({ offsetSec: 11 - 1.5, shotLooks: true, project: { scenes: [{ startSec: 11, endSec: 14, filmLook: { grain: 0.3 } }] } });

  const { videoUrl, sheetUrl, files: paths, timesSec, notes } = response.body;
  expect(videoUrl).toMatch(/^\/data\/video-thumbnails\/film-previews\/[a-f0-9]{32}\.mp4$/);
  expect(sheetUrl).toMatch(/^\/data\/video-thumbnails\/film-previews\/[a-f0-9]{32}-[a-f0-9]{12}\.jpg$/);
  expect(paths).toEqual({ video: join(folder(), basename(videoUrl)), sheet: join(folder(), basename(sheetUrl)) });
  expect(await files()).toEqual([basename(sheetUrl), basename(videoUrl)].sort());
  expect(timesSec).toEqual([...timesSec].sort((x, y) => x - y));
  // A moment in the dissolve before the cut, and one in the wipe after the shot.
  expect(timesSec[0]).toBeLessThan(0);
  expect(timesSec.at(-1)).toBeGreaterThan(3);
  expect(timesSec.length).toBeLessThanOrEqual(12);
  expect(notes).toEqual([]);
});

it('runs at the rate of the film\'s export, also when that comes from a shot it does not draw', async () => {
  const { base, version, preview } = await film({ body: script([['a', 6, 'phone'], ...five.slice(1)]) });
  const { resolved } = await resolveFilmCut(basename(base), { ...version, target: 'film', soundtrackRevision: null });
  expect((await preview()).status).toBe(200);
  expect(inputs(draws()[0])).not.toContain('phone');
  expect(draws()[0].join(' ')).toMatch(new RegExp(`\\bfps=${resolved.fps}\\b`));
});

it('takes in the shot beyond a short neighbour, and stops at the ends of the film', async () => {
  const { preview } = await film({ body: script([['a', 6], ['b', 1], ['c', 3], ['d', 5]]), shots: { a: { wipeOut: { style: 'push-left', lengthSec: 1 } }, d: { cutEffect: { style: 'fade-black', overlapSec: 1 } } } });
  expect((await preview()).status).toBe(200);
  expect(inputs(draws()[0])).toEqual(['a', 'b', 'c', 'd']);
  expect(shownFrames(draws()[0])).toEqual([168 - 12, 240 + 12]);
  // The film's last shot keeps its fade out at full length and has nothing after it.
  expect((await preview({ startShotId: 'd' })).status).toBe(200);
  const last = draws()[1];
  expect(inputs(last)).toEqual(['b', 'c', 'd']);
  expect(shownFrames(last)).toEqual([96 - 12, 216]);
  expect(last[last.indexOf('-filter_complex') + 1]).toContain('fade=t=out:s=192:n=24');
  // Nothing plays before the first shot, and a fade on the last one drawn is not the film's end.
  expect((await preview({ startShotId: 'a', endShotId: 'c' })).status).toBe(200);
  expect(shownFrames(draws()[2])).toEqual([0, 240 + 12]);
});

it('shows the moments asked for: one large picture, or an error that names the limits', async () => {
  const { preview } = await film();
  const sheets = () => h.ffmpeg.mock.calls.map(([{ args }]) => args).filter(args => args.includes('-vf'));
  const close = await preview({ atSec: [1.5] });
  expect(close.body.timesSec).toEqual([1.5]);
  // c starts on the preview's frame 12.
  expect(sheets()[0].join(' ')).toContain("select='eq(n,48)',scale=1280:-2,tile=1x1");
  // Another moment of the same picture needs only a new sheet. The shot's end is the first frame after its cut.
  const both = await preview({ atSec: [3, -0.25, 3] });
  expect(both.body.timesSec).toEqual([-0.25, 3]);
  expect(both.body.videoUrl).toBe(close.body.videoUrl);
  expect(draws()).toHaveLength(1);
  expect(sheets()[1].join(' ')).toContain('scale=640:-2,tile=2x1');
  const outside = await preview({ atSec: [1, 4] });
  expect(outside.status).toBe(422);
  expect(outside.body).toMatchObject({ code: 'FILM_PREVIEW_TIME', context: { fromSec: -0.5, toSec: 3.5 } });
  expect((await preview({ atSec: Array.from({ length: 13 }, (_, i) => i / 10) })).status).toBe(400);
});

it('refuses what it cannot show before it starts an encode', async () => {
  const { preview } = await film();
  const long = await preview({ startShotId: 'a', endShotId: 'e' });
  expect(long.status).toBe(422);
  expect(long.body).toMatchObject({ code: 'FILM_PREVIEW_TOO_LONG', context: { limitSec: 20, requestedSec: 25 } });
  expect(long.body.error).toContain('at most 20 s of film and this is 25 s');
  const unknown = await preview({ startShotId: 'zebra' });
  expect(unknown.status).toBe(404);
  expect(unknown.body.error).toContain('`zebra`');
  expect((await preview({ startShotId: 'd', endShotId: 'b' })).status).toBe(422);
  expect((await preview({ draftId: 'wr-draft-00000000-0000-4000-8000-000000000000' })).status).toBe(404);
  expect((await preview({ contentHash: '0'.repeat(64) })).status).toBe(409);
  expect((await preview({ finishingRevision: 'older' })).status).toBe(409);
  expect((await preview({ quality: 'best' })).status).toBe(400);
  expect(h.ffmpeg).not.toHaveBeenCalled();
});

it('answers an unchanged preview from its saved files, for any version, and draws a changed one', async () => {
  const { base, version, finish, preview } = await film();
  const first = await preview();
  const encodes = h.ffmpeg.mock.calls.length;
  // Another version is active now. The earlier one is still there to compare with.
  const snapshot = await request(app).post(`${base}/versions`).send({ label: 'Draft 2' });
  expect(snapshot.status, JSON.stringify(snapshot.body)).toBe(201);
  const work = (await request(app).get(base)).body;
  expect(work.activeDraftVersionId).not.toBe(version.draftId);
  const again = await preview();
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(again.body).toEqual(first.body);
  expect(h.ffmpeg).toHaveBeenCalledTimes(encodes);
  // A change to a shot the preview does not show leaves it alone; one to the shot draws it again.
  await finish({ shots: { a: { mirror: true } } });
  expect((await preview()).body.videoUrl).toBe(first.body.videoUrl);
  await finish({ shots: { c: { mirror: true } } });
  const changed = await preview();
  expect(changed.body.videoUrl).not.toBe(first.body.videoUrl);
  expect(draws()).toHaveLength(2);
});

it('leaves out a neighbour that cannot be drawn and says so, with the effects the render does not draw', async () => {
  const { preview } = await film({ body: script([['a', 5], ['b', 5], ['c', 3], ['d', 5, '']]), shots: {
    b: { cutEffect: { style: 'beat-toggle' } },
    c: { cutEffect: { style: 'fade-black', overlapSec: 2 }, glitches: [{ atSec: 4, style: 'camera-flash' }], textEffect: { text: 'Late', startSec: 4 } },
  } });
  const response = await preview();
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(inputs(draws()[0])).toEqual(['b', 'c']);
  // c's fade belongs to the cut into d. Without d it is not drawn as the end of the film.
  expect(draws()[0].join(' ')).not.toContain('fade=t=out');
  expect(response.body.notes).toEqual([
    'Shot d is left out of this preview, so its cut shows without it: Shot d has no saved take.',
    'Shot b: the beat toggle into shot c is preview-only, so it plays as a cut.',
    'Shot c: the camera-flash effect at 4 s starts after the shot ends (3 s), so it is not drawn.',
    'Shot c: the text at 4 s starts after the shot ends (3 s), so it is not drawn.',
  ]);
  // The same gap in the shot itself is an error.
  expect((await preview({ startShotId: 'd' })).status).toBe(422);
});

it('removes a failed render', async () => {
  const { preview } = await film({ filmLook: { version: 2, grain: 0.3 } });
  h.ffmpeg.mockImplementationOnce(async ({ args }) => { await writeFile(args.at(-1), 'half'); return { ok: false, reason: 'exit 1' }; });
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failed = await preview();
  warned.mockRestore();
  expect(failed.status).toBe(422);
  expect(failed.body.code).toBe('FILM_PREVIEW_RENDER');
  expect(await files()).toEqual([]);
  h.look.mockRejectedValueOnce(new Error('the browser closed'));
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect((await preview()).status).toBe(500);
  logged.mockRestore();
  expect(await files()).toEqual([]);
  expect(listActiveRenders()).toEqual([]);
  expect((await preview()).status).toBe(200);
});

it('shares one render between identical requests and stops it only when the last one leaves', async () => {
  const { base, version } = await film();
  const server = await startLoopbackServer(app);
  const send = signal => fetch(`http://127.0.0.1:${server.address().port}${base}/film/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...version, startShotId: 'c' }), signal,
  });
  try {
    const finish = Promise.withResolvers();
    const started = nextCall(h.ffmpeg, async (options) => { await finish.promise; return encode(options); });
    const leaving = new AbortController();
    const left = send(leaving.signal).catch(error => error.name);
    const [{ signal }] = await started;
    expect(listActiveRenders()).toMatchObject([{ kind: 'film-preview', noun: 'film preview' }]);
    const stays = send();
    await vi.waitFor(() => expect(h.joined).toHaveBeenCalledTimes(2));
    leaving.abort();
    expect(await left).toBe('AbortError');
    expect(signal.aborted).toBe(false);
    finish.resolve();
    expect((await stays).status).toBe(200);
    expect(draws()).toHaveLength(1);

    await rm(folder(), { recursive: true });
    const abandoned = new AbortController();
    const running = nextCall(h.ffmpeg, endless);
    const gone = send(abandoned.signal).catch(error => error.name);
    const [stopped] = await running;
    abandoned.abort();
    expect(await gone).toBe('AbortError');
    await waitForAbort(stopped.signal);
    await vi.waitFor(async () => expect(await files()).toEqual([]));
    await vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
    // The stopped render is not handed to the next request.
    expect((await send()).status).toBe(200);
  } finally {
    await closeLoopbackServer(server);
  }
});

it('never runs beside an export: it waits its turn by refusing, and stops when one starts', async () => {
  const { preview } = await film();
  exports.set('timeline-1', 'job-1');
  const refused = await preview();
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'RENDER_IN_PROGRESS' });
  expect(h.ffmpeg).not.toHaveBeenCalled();
  exports.delete('timeline-1');

  const running = nextCall(h.ffmpeg, endless);
  const stopped = preview().then(response => response);
  await running;
  exports.set('timeline-2', 'job-2');
  expect((await stopped).status).toBe(409);
  expect(await files()).toEqual([]);
  exports.delete('timeline-2');

  expect((await preview()).status).toBe(200);
  // A saved preview needs no encode, so an export does not hold it back.
  exports.set('timeline-3', 'job-3');
  expect((await preview()).status).toBe(200);
});

it('forgets a preview a day after its last request', async () => {
  const { preview } = await film();
  const { body } = await preview();
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  for (const path of Object.values(body.files)) await utimes(path, old, old);
  await preview();
  await pruneFilmPreviews();
  expect((await stat(body.files.video)).mtimeMs).toBeGreaterThan(old.getTime());
  await mkdir(join(folder(), '.stage-stopped'));
  await pruneFilmPreviews(Date.now() + 25 * 60 * 60_000);
  expect(await files()).toEqual([]);
});
