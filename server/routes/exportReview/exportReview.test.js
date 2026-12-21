import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { copyFileSync, mkdirSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

// The real route, service, edit map and ffmpeg measurements over a small rendered fixture. Only the
// data root, the Media History store and the Film's script are doubled; the fixture is rendered by the
// real Video Timeline resolver and filter graph, the same path a Film cut's render takes.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'export-review-' });

vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

const h = vi.hoisted(() => ({ history: [], body: '' }));
vi.mock('../../services/videoGen/history.js', () => ({
  loadHistory: async () => h.history,
  getHistoryItem: async (id) => h.history.find((entry) => entry.id === id) ?? null,
  mutateVideoHistory: async () => { throw new Error('a review must never write Media History'); },
}));
vi.mock('../../services/writersRoom/local.js', () => ({
  getWorkWithBody: async () => ({
    manifest: { activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', finishing: { shots: {} } }] },
    body: h.body,
  }),
}));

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
