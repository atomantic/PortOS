import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

// The real route, service, edit map and ffmpeg measurements over a small rendered fixture. Only the
// data root, the Media History store and the Film's script are doubled; the fixture is rendered by the
// real Video Timeline resolver and filter graph, the same path a Film cut's render takes.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'export-review-' });

vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

const h = vi.hoisted(() => ({ history: [], body: '', noFfmpeg: false }));
vi.mock('../../lib/ffmpeg.js', async () => {
  const actual = await vi.importActual('../../lib/ffmpeg.js');
  return { ...actual, findFfmpeg: async () => (h.noFfmpeg ? null : actual.findFfmpeg()) };
});
vi.mock('../../services/videoGen/history.js', () => ({
  loadHistory: async () => h.history,
  readHistorySnapshot: async () => h.history,
  getHistoryItem: async (id) => h.history.find((entry) => entry.id === id) ?? null,
  mutateVideoHistory: async () => { throw new Error('a review must never write Media History'); },
}));
vi.mock('../../services/writersRoom/local.js', () => {
  const manifest = { activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', finishing: { shots: {} } }] };
  return {
    getWork: async () => manifest,
    getWorkWithBody: async () => ({ manifest, body: h.body }),
  };
});

const { findFfmpeg, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
const ffmpeg = await findFfmpeg();
const { default: routes } = await import('./exportReview.js');
const { createProject, resolveTimeline, buildFfmpegArgs } = await import('../../services/videoTimeline/local.js');
const { videoTimelineEditMap } = await import('../../lib/video/exportReviewMap.js');
const { listFilmCuts } = await import('../../services/writersRoom/filmChapterCut.js');

const VIDEOS = join(tempRoot, 'videos');
const MUSIC = join(tempRoot, 'music');
const TAKE = { a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222', c: '33333333-3333-4333-8333-333333333333' };
const EXPORT = '44444444-4444-4444-8444-444444444444';
const SILENT_EXPORT = '55555555-5555-4555-8555-555555555555';
const MISSING_EXPORT = '66666666-6666-4666-8666-666666666666';
const MOTION_EXPORT = '77777777-7777-4777-8777-777777777777';
const LONG_EXPORT = '88888888-8888-4888-8888-888888888888';

// Script order s1, s2, s3. The edit plays s2 first, repeats s2's second second across a cut, plays s1
// from 2 s (its action, authored at 0-2 s of its take, is trimmed out) and holds s3's reaction 1.5 s.
// A tone runs under the first 4 s only, so s3's line falls in a quiet stretch of a full-length audio track.
const SCRIPT = `INT. ROOM - DAY

[[SHOT s1 2s | Ada hands the key to Ben]]
[[TAKE take-a.mp4 | | approved]]

[[SHOT s2 2s | Ben takes the key]]
[[TAKE take-b.mp4]]

BEN
Thanks.

[[SHOT s3 2s | Ada smiles]]
[[TAKE take-c.mp4]]

ADA
Any time.
`;

const encode = (args) => runFfmpegProcess({ bin: ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-y', ...args], timeoutMs: 60_000 });
const source = (name, sec) => encode(['-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${sec}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(VIDEOS, name)]);

// A 24 fps export with one repeated frame at 1.5 s (the pan then skips ahead) and two unrelated frames at
// 3 s, followed by what must stay unflagged: a normal cut at 4 s to a clean pan, a still hold from 6 s,
// and a pan that fades to black from 8 s.
const MOTION = { width: 160, height: 90, fps: 24, sec: 10 };
const texture = (seed) => {
  let state = seed;
  const cells = Array.from({ length: 128 * 16 }, () => { state = (state * 1103515245 + 12345) % 2147483648; return 30 + (state / 2147483648) * 200; });
  // Smooth 12 px blobs: bilinear between random cells.
  return (x, y) => {
    const [cx, cy] = [Math.floor(x / 12), Math.floor(y / 12)];
    const [fx, fy] = [x / 12 - cx, y / 12 - cy];
    const cell = (i, j) => cells[(j % 16) * 128 + (i % 128)];
    return (cell(cx, cy) * (1 - fx) + cell(cx + 1, cy) * fx) * (1 - fy) + (cell(cx, cy + 1) * (1 - fx) + cell(cx + 1, cy + 1) * fx) * fy;
  };
};
function motionFrames() {
  const [first, stray, second] = [texture(7), texture(99), texture(1234)];
  const draw = (sample, shift, gain = 1) => Buffer.from(Array.from({ length: MOTION.width * MOTION.height },
    (_, i) => sample((i % MOTION.width) + shift, Math.floor(i / MOTION.width)) * gain));
  return Buffer.concat(Array.from({ length: MOTION.fps * MOTION.sec }, (_, n) => {
    if (n === 72 || n === 73) return draw(stray, 0);
    if (n < 96) return draw(first, (n === 36 ? 35 : n) * 2);
    if (n < 144) return draw(second, (n - 96) * 2);
    if (n < 192) return draw(second, 94);
    return draw(second, (n - 144) * 2, Math.max(0, 1 - (n - 192) / 24));
  }));
}

let app;
let projectId;
let projectsBefore;

beforeAll(async () => {
  if (!ffmpeg) return;
  mkdirSync(VIDEOS, { recursive: true });
  mkdirSync(MUSIC, { recursive: true });
  await Promise.all([source('take-a.mp4', 4), source('take-b.mp4', 3), source('take-c.mp4', 2),
    encode(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', join(MUSIC, 'tone.wav')])]);
  h.body = SCRIPT;
  h.history = [
    { id: TAKE.a, filename: 'take-a.mp4', width: 320, height: 180, fps: 24, numFrames: 96 },
    { id: TAKE.b, filename: 'take-b.mp4', width: 320, height: 180, fps: 24, numFrames: 72 },
    { id: TAKE.c, filename: 'take-c.mp4', width: 320, height: 180, fps: 24, numFrames: 48 },
  ];
  const project = await createProject('Example film · Full film', {
    segments: [
      { type: 'clip', clipId: TAKE.b, inSec: 0, outSec: 2, volume: 0 },
      { type: 'clip', clipId: TAKE.b, inSec: 1, outSec: 2, volume: 0 },
      { type: 'clip', clipId: TAKE.a, inSec: 2, outSec: 4, volume: 0 },
      { type: 'clip', clipId: TAKE.c, inSec: 0, outSec: 1, holdSec: 1.5, volume: 0 },
    ],
    audio: { tracks: [{ assetKind: 'music', assetFile: 'tone.wav', offsetSec: 0, startSec: 0, durationSec: 4, volume: 1 }] },
    source: { kind: 'film', workId: 'work-1', draftId: 'wr-draft-1', contentHash: 'a'.repeat(64), chapterId: null },
  });
  projectId = project.id;
  // The render path: resolve the lanes, encode them, record the edit map with the history entry.
  const timeline = await resolveTimeline(project);
  const { args } = buildFfmpegArgs(timeline, join(VIDEOS, 'export.mp4'));
  expect((await encode(args.filter((arg) => arg !== '-y'))).ok).toBe(true);
  await encode(['-i', join(VIDEOS, 'export.mp4'), '-an', '-c:v', 'copy', join(VIDEOS, 'export-silent.mp4')]);
  const editMap = videoTimelineEditMap(timeline);
  h.history.push(
    { id: EXPORT, filename: 'export.mp4', timelineProjectId: projectId, createdAt: '2026-01-02T00:00:00.000Z', exportEditMap: editMap },
    { id: SILENT_EXPORT, filename: 'export-silent.mp4', timelineProjectId: projectId, createdAt: '2026-01-01T00:00:00.000Z', exportEditMap: editMap },
    { id: MISSING_EXPORT, filename: 'gone.mp4', timelineProjectId: projectId, createdAt: '2026-01-01T00:00:00.000Z', exportEditMap: editMap },
  );
  writeFileSync(join(tempRoot, 'motion.gray'), motionFrames());
  await Promise.all([
    encode(['-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${MOTION.width}x${MOTION.height}`, '-r', String(MOTION.fps), '-i', join(tempRoot, 'motion.gray'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(VIDEOS, 'motion.mp4')]),
    encode(['-f', 'lavfi', '-i', 'testsrc2=size=64x36:rate=12:duration=640', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(VIDEOS, 'long.mp4')]),
  ]);
  h.history.push(
    { id: MOTION_EXPORT, filename: 'motion.mp4', timelineProjectId: projectId, createdAt: '2026-01-01T00:00:00.000Z', exportEditMap: { version: 1, durationSec: 10, segments: [
      { index: 0, kind: 'clip', takeFile: 'take-a.mp4', takeHistoryId: TAKE.a, rate: 1, outStartSec: 0, outEndSec: 2, sourceInSec: 0, sourceOutSec: 2 },
      { index: 1, kind: 'clip', shotId: 's2', takeFile: 'take-c.mp4', takeHistoryId: TAKE.c, rate: 1, outStartSec: 2, outEndSec: 4, sourceInSec: 0, sourceOutSec: 2 },
      { index: 2, kind: 'still', takeFile: null, takeHistoryId: null, rate: 1, outStartSec: 4, outEndSec: 10, sourceInSec: 0, sourceOutSec: 6 },
    ] } },
    { id: LONG_EXPORT, filename: 'long.mp4', timelineProjectId: projectId, createdAt: '2026-01-01T00:00:00.000Z' },
  );
  projectsBefore = readFileSync(join(tempRoot, 'video-projects.json'), 'utf8');
  app = express();
  app.use(express.json());
  app.use('/api/export-reviews', routes);
  app.use(errorMiddleware);
}, 120_000);

afterAll(cleanup);

const item = (review, id) => review.items.find((entry) => entry.id === id);
const measurement = (entry) => entry.evidence.find((evidence) => evidence.kind === 'measurement');
// The signal measurement (audio level, frozen picture), as opposed to the edit-map notes.
const signal = (entry) => entry.evidence.find((evidence) => evidence.kind === 'measurement' && evidence.metric);
const verdict = (review, itemId, body) => request(app)
  .post(`/api/export-reviews/${review.id}/items/${encodeURIComponent(itemId)}/verdict`)
  .send({ mediaRevision: review.mediaRevision, ...body });

// The fixture is rendered with ffmpeg, so the suite is a visible skip where ffmpeg is absent (the
// pure edit-map cases in lib/video/exportReviewMap.test.js run everywhere).
describe.skipIf(!ffmpeg)('export review of a rendered Film cut', () => {
  let review;

  it('maps the intent through the recorded edit: reorder, trim, repeat and hold', async () => {
    const res = await request(app).post('/api/export-reviews').send({ historyId: EXPORT });
    expect(res.status).toBe(200);
    review = res.body;
    expect(review).toMatchObject({ state: 'current', hasAudio: true, subject: { kind: 'film', workId: 'work-1', timelineProjectId: projectId } });
    expect(review.mediaRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(review.durationSec).toBeCloseTo(7.5, 1);

    // s2 plays twice and first, ahead of s1 in script order.
    expect(item(review, 'action:s2').mapping).toMatchObject({ status: 'repeated', ranges: [{ startSec: 0, endSec: 2 }, { startSec: 2, endSec: 3 }] });
    expect(review.items[0].shotId).toBe('s2');
    // s1's action (take seconds 0-2) is trimmed out: the edit plays 2-4 s of the take at 3-5 s.
    expect(item(review, 'action:s1').mapping).toEqual({ status: 'trimmed-out', ranges: [] });
    expect(measurement(item(review, 'action:s1')).note).toMatch(/not in the export/);
    // s3 plays one second, then holds; the hold is measured on the export itself.
    expect(item(review, 'action:s3').mapping).toMatchObject({ status: 'partial', ranges: [{ startSec: 5, endSec: 6 }] });
    const hold = review.items.find((entry) => entry.kind === 'hold');
    expect(hold.mapping.ranges[0]).toMatchObject({ startSec: 6, endSec: 7.5 });
    expect(signal(hold).metric.hold).toBe('lasts');
    // The repeated join is flagged, with its window spanning both outer joins.
    const join = review.items.find((entry) => entry.kind === 'join');
    expect(join.repeat).toMatchObject({ takeFile: 'take-b.mp4', sourceStartSec: 1, sourceEndSec: 2 });
    expect(join.window).toMatchObject({ cutBeforeSec: 0, cutAfterSec: 3 });
    // Nothing is judged automatically.
    expect(review.items.every((entry) => entry.verdict === null)).toBe(true);
    expect(review.summary).toMatchObject({ observed: 0, partial: false });
    expect(review.summary.unresolved).toHaveLength(review.items.length);
  });

  it('keeps signal and listening apart: a quiet cue in a full-length track stays open', async () => {
    const muted = item(review, 'cue:s3:line-0');
    expect(muted.mapping.ranges[0]).toMatchObject({ startSec: 5, endSec: 6 });
    expect(signal(muted).metric.audio).toBe('quiet');
    expect(signal(item(review, 'cue:s2:line-0')).metric.audio).toBe('audible');
    const quiet = review.items.find((entry) => entry.kind === 'silence');
    expect(quiet.mapping.ranges[0]).toMatchObject({ startSec: 4, endSec: 7.5 });
    expect(signal(quiet).metric.audio).toBe('quiet');
    expect(review.summary.unresolved).toContain('cue:s3:line-0');
    // A listening sample is cut from the export under review, never from the source take.
    const sample = await request(app).post(`/api/export-reviews/${review.id}/items/${encodeURIComponent('cue:s2:line-0')}/listen`);
    expect(sample.body).toMatchObject({ status: 'ready', clips: [{ startSec: 0, endSec: 2, contentType: 'audio/wav' }] });
    expect((await request(app).post(`/api/export-reviews/${review.id}/items/action%3As1/listen`)).body.code).toBe('EXPORT_REVIEW_UNPLACED');

    expect((await verdict(review, 'cue:s3:line-0', { verdict: 'observed', evidenceKind: 'visual', observation: 'Lips move', startSec: 5, endSec: 6 })).body.code).toBe('EXPORT_REVIEW_MODALITY');
    const missing = await verdict(review, 'cue:s3:line-0', { verdict: 'missing', evidenceKind: 'listening', observation: 'The line is inaudible under the mix', startSec: 5, endSec: 6 });
    expect(missing.status).toBe(200);
    expect(missing.body.review.summary.unresolved).toContain('cue:s3:line-0');
    expect(missing.body.review.handoff.items.find((entry) => entry.itemId === 'cue:s3:line-0').reason).toMatch(/inaudible/);
  });

  it('refuses a pass the export cannot hold', async () => {
    const trimmed = await verdict(review, 'action:s1', { verdict: 'observed', evidenceKind: 'visual', observation: 'Saw it', startSec: 3, endSec: 4 });
    expect(trimmed.status).toBe(422);
    expect(trimmed.body.code).toBe('EXPORT_REVIEW_UNPLACED');
    const outside = await verdict(review, 'action:s2', { verdict: 'observed', evidenceKind: 'visual', observation: 'Saw it', startSec: 7, endSec: 99 });
    expect(outside.status).toBe(422);
    expect(outside.body.code).toBe('EXPORT_REVIEW_OUT_OF_BOUNDS');
    const stale = await request(app).post(`/api/export-reviews/${review.id}/items/action%3As2/verdict`)
      .send({ mediaRevision: 'f'.repeat(64), verdict: 'observed', evidenceKind: 'visual', observation: 'Saw it', startSec: 0, endSec: 2 });
    expect(stale.status).toBe(409);
    const repeat = await verdict(review, review.items.find((entry) => entry.kind === 'join').id, { verdict: 'observed', evidenceKind: 'visual', observation: 'Fine', startSec: 1, endSec: 3 });
    expect(repeat.body.code).toBe('EXPORT_REVIEW_REPEAT');
  });

  it('records timecoded verdicts, manual timing, a deliberate repeat and a partial review', async () => {
    const timed = await request(app).post(`/api/export-reviews/${review.id}/items/action%3As1/timing`)
      .send({ mediaRevision: review.mediaRevision, startSec: 3, endSec: 4, note: 'The hand-off starts the shot' });
    expect(timed.status).toBe(200);
    expect(timed.body.item.mapping).toMatchObject({ status: 'manual', mappedAs: 'trimmed-out' });
    expect((await verdict(review, 'action:s1', { verdict: 'observed', evidenceKind: 'visual', observation: 'Ben takes the key at the start', startSec: 3, endSec: 4 })).status).toBe(200);
    const joinId = review.items.find((entry) => entry.kind === 'join').id;
    const kept = await verdict(review, joinId, { verdict: 'observed', evidenceKind: 'visual', observation: 'Kept as a stutter', startSec: 1, endSec: 3, deliberate: true });
    expect(kept.status).toBe(200);
    const { review: after } = kept.body;
    expect(after.summary).toMatchObject({ observed: 2, missing: 1, partial: true });
    expect(after.summary.unresolved).not.toContain(joinId);

    // The API read resolves the same revision and intervals the UI is handed.
    const read = await request(app).get(`/api/export-reviews/${review.id}`);
    expect(read.body.mediaRevision).toBe(review.mediaRevision);
    expect(read.body.items.map((entry) => [entry.id, entry.mapping.ranges])).toEqual(after.items.map((entry) => [entry.id, entry.mapping.ranges]));
    expect(read.body.intentChanged).toBe(false);
    expect(read.body.handoff.items.find((entry) => entry.itemId === 'cue:s3:line-0').links)
      .toEqual({ shot: '/film/work-1/shot/s3', take: `/media/history?preview=${encodeURIComponent(`video:${TAKE.c}`)}`, edit: `/media/timeline/${projectId}` });

    // The cut list shows the open items of its latest render.
    const [cut] = await listFilmCuts('work-1');
    expect(cut.review).toMatchObject({ reviewId: review.id, state: 'current', observed: 2, partial: true });
    // No source project or take decision changed.
    expect(readFileSync(join(tempRoot, 'video-projects.json'), 'utf8')).toBe(projectsBefore);
    expect(h.body).toBe(SCRIPT);
  });

  it('adds a reviewer item on the export clock', async () => {
    const res = await request(app).post(`/api/export-reviews/${review.id}/items`)
      .send({ mediaRevision: review.mediaRevision, kind: 'silence', label: 'No music under the reaction', startSec: 6, endSec: 7 });
    expect(res.status).toBe(201);
    expect(res.body.item).toMatchObject({ kind: 'silence', added: true, mapping: { status: 'manual' } });
  });

  it('tells an export without an audio stream from a quiet section', async () => {
    const res = await request(app).post('/api/export-reviews').send({ historyId: SILENT_EXPORT });
    expect(res.body.hasAudio).toBe(false);
    expect(signal(item(res.body, 'cue:s2:line-0')).metric.audio).toBe('absent');
    expect(signal(res.body.items.find((entry) => entry.kind === 'silence')).metric.audio).toBe('absent');
    expect((await request(app).post(`/api/export-reviews/${res.body.id}/items/${encodeURIComponent('cue:s2:line-0')}/listen`)).body).toEqual({ status: 'absent', clips: [] });
    const heard = await verdict(res.body, 'cue:s2:line-0', { verdict: 'observed', evidenceKind: 'listening', observation: 'Heard it', startSec: 0, endSec: 2 });
    expect(heard.body.code).toBe('EXPORT_REVIEW_NO_AUDIO');
  });

  const scan = (target) => request(app).post(`/api/export-reviews/${target.id}/motion-scan`).send({ mediaRevision: target.mediaRevision });
  const motionItems = (target) => target.items.filter((entry) => entry.kind === 'motion');
  let motion;

  it('reports a scan without ffmpeg as unavailable, never as clean', async () => {
    motion = (await request(app).post('/api/export-reviews').send({ historyId: MOTION_EXPORT })).body;
    expect(motion.motionScan).toBeUndefined();
    h.noFfmpeg = true;
    const res = await scan(motion);
    h.noFfmpeg = false;
    expect(res.status).toBe(200);
    expect(res.body.review.motionScan).toMatchObject({ status: 'unavailable', reason: 'ffmpeg-missing', covered: [] });
    expect(motionItems(res.body.review)).toEqual([]);
  });

  it('flags one repeated frame and a two-frame insert, and no pan, cut, hold or fade', async () => {
    // Two calls at once share one scan.
    const [res, joined] = await Promise.all([scan(motion), scan(motion)]);
    expect(res.status).toBe(200);
    expect(joined.body.review.motionScan).toEqual(res.body.review.motionScan);
    expect(res.body.review.motionScan).toMatchObject({ status: 'complete', reason: null, covered: [{ startSec: 0, endSec: motion.durationSec }] });
    const found = motionItems(res.body.review);
    expect(found.map((entry) => entry.motion.kind)).toEqual(['repeat', 'insert']);
    expect(Math.abs(found[0].mapping.ranges[0].startSec - 1.5)).toBeLessThan(1 / 24);
    expect(Math.abs(found[1].mapping.ranges[0].startSec - 3)).toBeLessThan(1 / 24);
    expect(found[1].motion.frames.map((frame) => frame.role)).toEqual(['before', 'during', 'during', 'after']);
    // The shot comes from the take (Film) or from the edit map itself (Music Video).
    expect(found.map((entry) => entry.shotId)).toEqual(['s1', 's2']);
    expect(found[0].links.shot).toBe('/film/work-1/shot/s1');
    // The second shot plays another take than its script names: the link is the take in the edit.
    expect(found[1].links).toMatchObject({ shot: '/film/work-1/shot/s2', take: `/media/history?preview=${encodeURIComponent(`video:${TAKE.c}`)}` });
    // Candidates only: open, unjudged, in the handoff.
    expect(found.every((entry) => entry.verdict === null && entry.evidence[0].kind === 'measurement')).toBe(true);
    expect(res.body.review.handoff.items.map((entry) => entry.itemId)).toEqual(expect.arrayContaining(found.map((entry) => entry.id)));

    const stills = await request(app).post(`/api/export-reviews/${motion.id}/items/${encodeURIComponent(found[0].id)}/frames`);
    expect(stills.body).toMatchObject({ status: 'ready', frames: [{ role: 'before' }, { role: 'during' }, { role: 'after' }] });
    const files = stills.body.frames.map((frame) => readFileSync(join(tempRoot, 'video-thumbnails', decodeURIComponent(frame.url.split('/').at(-1)))));
    expect(files.every((bytes) => bytes.length > 0)).toBe(true);
    expect(files[2].equals(files[1])).toBe(false);

    const judged = await verdict(motion, found[0].id, { verdict: 'missing', evidenceKind: 'visual', observation: 'The pan stutters', startSec: 1.4, endSec: 1.6 });
    expect(judged.body.review.handoff.items.find((entry) => entry.itemId === found[0].id).reason).toBe('needs a fix: The pan stutters');
    // Scanning again keeps the verdict and the coverage, and adds nothing.
    const again = await scan(motion);
    expect(again.body.review.motionScan.covered).toEqual(res.body.review.motionScan.covered);
    expect(motionItems(again.body.review).map((entry) => entry.verdict?.value)).toEqual(['missing', undefined]);
  });

  it('bounds one scan of a long export and continues where it stopped', async () => {
    const long = (await request(app).post('/api/export-reviews').send({ historyId: LONG_EXPORT })).body;
    const first = await scan(long);
    expect(first.body.review.motionScan).toMatchObject({ status: 'partial', reason: 'scan-limit', covered: [{ startSec: 0, endSec: 600 }] });
    const second = await scan(long);
    expect(second.body.review.motionScan).toMatchObject({ status: 'complete', covered: [{ startSec: 0, endSec: long.durationSec }] });
  }, 60_000);

  it('refuses a motion scan and its stills once the file is replaced, keeping the evidence as history', async () => {
    copyFileSync(join(VIDEOS, 'take-a.mp4'), join(VIDEOS, 'motion.mp4'));
    const late = await scan(motion);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('EXPORT_REVIEW_STALE');
    const old = (await request(app).get(`/api/export-reviews/${motion.id}`)).body;
    expect(old).toMatchObject({ state: 'replaced', motionScan: { status: 'complete' } });
    const stills = await request(app).post(`/api/export-reviews/${motion.id}/items/${encodeURIComponent(motionItems(old)[0].id)}/frames`);
    expect(stills.status).toBe(409);
    const fresh = (await request(app).post('/api/export-reviews').send({ historyId: MOTION_EXPORT })).body;
    expect(fresh.motionScan).toBeUndefined();
    expect(motionItems(fresh)).toEqual([]);
  });

  it('refuses to start on an export it cannot play', async () => {
    const res = await request(app).post('/api/export-reviews').send({ historyId: MISSING_EXPORT });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EXPORT_REVIEW_UNAVAILABLE');
  });

  it('invalidates the verdicts of a re-export under the same filename and keeps them as history', async () => {
    copyFileSync(join(VIDEOS, 'export-silent.mp4'), join(VIDEOS, 'export.mp4'));
    const old = await request(app).get(`/api/export-reviews/${review.id}`);
    expect(old.body.state).toBe('replaced');
    const late = await verdict(review, 'action:s2', { verdict: 'observed', evidenceKind: 'visual', observation: 'Saw it', startSec: 0, endSec: 2 });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('EXPORT_REVIEW_STALE');

    const fresh = await request(app).post('/api/export-reviews').send({ historyId: EXPORT });
    expect(fresh.body.id).not.toBe(review.id);
    expect(fresh.body.mediaRevision).not.toBe(review.mediaRevision);
    expect(fresh.body.summary.observed).toBe(0);
    const list = await request(app).get(`/api/export-reviews?historyId=${EXPORT}`);
    expect(list.body.map((entry) => [entry.id, entry.state])).toEqual([[fresh.body.id, 'current'], [review.id, 'replaced']]);
    expect(list.body[1].summary.observed).toBe(2);

    unlinkSync(join(VIDEOS, 'export.mp4'));
    const gone = await request(app).get(`/api/export-reviews/${fresh.body.id}`);
    expect(gone.body.state).toBe('unavailable');
    expect((await verdict(fresh.body, 'action:s2', { verdict: 'missing', evidenceKind: 'visual', observation: 'x', startSec: 0, endSec: 1 })).status).toBe(409);
  });

  it('validates the query and body', async () => {
    expect((await request(app).get('/api/export-reviews')).status).toBe(400);
    expect((await request(app).post(`/api/export-reviews/${review.id}/items/action%3As2/verdict`).send({ mediaRevision: review.mediaRevision, verdict: 'observed', evidenceKind: 'measurement', observation: 'x', startSec: 0, endSec: 1 })).status).toBe(400);
  });
});
