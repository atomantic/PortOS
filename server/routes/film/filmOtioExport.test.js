import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-film-otio-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
// Real ffprobe is not needed: every fixture file is a stub of a known length.
// Per-test stand-ins for a missing or slow tool; unset, the real ones run.
const tools = vi.hoisted(() => ({ findFfmpeg: null, noFfprobe: false, runs: [] }));
vi.mock('../../lib/ffmpeg.js', async importOriginal => {
  const real = await importOriginal();
  return {
  ...real,
  runFfmpegProcess: async options => { tools.runs.push(options.args); return real.runFfmpegProcess(options); },
  findFfmpeg: async () => (tools.findFfmpeg ? tools.findFfmpeg(real.findFfmpeg) : real.findFfmpeg()),
  findFfprobe: async () => (tools.noFfprobe ? null : real.findFfprobe()),
  probeFrameCount: async path => (tools.noFfprobe ? null : real.probeFrameCount(path)),
  probeVideoDuration: async path => (path.endsWith('three.mp4') ? 6 : path.endsWith('short.wav') ? 3 : path.endsWith('brief.wav') ? 1 : path.endsWith('.wav') ? 20 : 10),
  hasAudioStream: async () => false,
  // A stub has no readable tags, which a real export refuses.
  withoutLocationTag: async (path, ...rest) => (await real.probeMediaTags(path) ? real.withoutLocationTag(path, ...rest) : path),
  };
});
vi.mock('../../services/videoGen/history.js', async importOriginal => {
  const readHistory = async () => [
    { id: 'upload-aaaa1111', filename: 'one.mp4', numFrames: 240, fps: 24 },
    { id: 'upload-bbbb2222', filename: 'two.mp4', numFrames: 240, fps: 24 },
    // Media History says 10 s; the file on disk is only 6 s.
    { id: 'upload-cccc3333', filename: 'three.mp4', numFrames: 240, fps: 24 },
  ];
  return { ...await importOriginal(), loadHistory: readHistory, readHistorySnapshot: readHistory };
});

const { default: router } = await import('../writersRoom.js');
const { getProject } = await import('../../services/videoTimeline/local.js');
const { filmOtioPlan } = await import('../../services/writersRoom/filmOtioExport.js');
const { filmShotSourceWindow } = await import('../../lib/film/retime/shotSourceWindow.js');
const { findFfmpeg, probeFrameCount, probeMediaTags, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
const { withSeekableStoredZip64 } = await import('../../lib/projectBundles/seekableStoredZip64.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
const scratch = await mkdtemp(join(tmpdir(), 'portos-film-otio-zip-'));
const ffmpeg = await findFfmpeg();
afterAll(async () => { await cleanupTempDataRoots(); await rm(scratch, { recursive: true, force: true }); });

// The zip is a binary stream, so read it over a real socket.
const download = async (base, input) => {
  const server = await startLoopbackServer(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${base}/film-otio-export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
  } finally { await closeLoopbackServer(server); }
};

const body = '[[CHAPTER one | One]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n'
  + '[[CHAPTER two | Two]]\nEXT. FIELD\n[[SHOT b 3s]]\n[[TAKE one.mp4]]\nRun.\n[[SHOT c 1s]]\n[[TAKE two.mp4]]\nStop.';

const phonePhoto = () => sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
  .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }).png().toBuffer();

async function setup(title, files, script = body) {
  const work = (await request(app).post('/api/writers-room/works').send({ title, kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = await request(app).put(`${base}/draft`).send({ body: script });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  for (const [dir, name] of files) {
    await mkdir(join(ROOT(), dir), { recursive: true });
    await writeFile(join(ROOT(), dir, name), dir === 'images' ? await phonePhoto() : 'fixture');
  }
  return { base, revision };
}

it('exports a three-shot film as a zip of timeline.otio and media, with soundtrack offsets and markers', async () => {
  const { base, revision } = await setup('Example Film', [['images', 'a.png'], ['videos', 'one.mp4'], ['videos', 'two.mp4'], ['music', 'score.wav'], ['music', 'voice.wav']]);
  const soundtrack = await request(app).put(`${base}/versions/${revision.id}/soundtrack`).send({
    baseRevision: null,
    tracks: [{ role: 'score', filename: 'score.wav', label: 'Main theme', offsetSec: 0, gain: 0.5, muted: false },
      { role: 'dialogue', filename: 'voice.wav', label: 'Voice lines', offsetSec: 1, gain: 1, muted: false }],
  });
  expect(soundtrack.status).toBe(200);
  const input = { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: soundtrack.body.revision ?? soundtrack.body.soundtrack?.revision };
  const res = await download(base, input);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/zip');
  expect(res.headers.get('content-disposition')).toContain('film-timeline.zip');
  const archive = join(scratch, 'film.zip');
  await writeFile(archive, res.body);
  await withSeekableStoredZip64(archive, async reader => {
    expect(reader.entries.map(entry => entry.name).sort()).toEqual([
      'media/audio-4.wav', 'media/audio-5.wav', 'media/image-1.png', 'media/video-2.mp4', 'media/video-3.mp4', 'timeline.otio',
    ].sort());
    // The still is a phone photo: the package leaves out where it was taken.
    expect((await sharp(join(ROOT(), 'images', 'a.png')).metadata()).exif).toBeDefined();
    expect((await sharp(await reader.readSmall('media/image-1.png', 1024 * 1024)).metadata()).exif).toBeUndefined();
    const otio = JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString());
    expect(otio).toMatchObject({ OTIO_SCHEMA: 'Timeline.1', name: 'Example Film · Draft 1', tracks: { OTIO_SCHEMA: 'Stack.1' } });
    const [picture, ...audio] = otio.tracks.children;
    const frames = value => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
    expect([picture.name, picture.kind, ...audio.map(track => `${track.name}/${track.kind}`)]).toEqual(['V1', 'Video', 'Score/Audio', 'Dialogue/Audio']);
    expect(picture.children.map(child => [child.OTIO_SCHEMA, child.source_range.duration])).toEqual([
      ['Clip.1', frames(48)], ['Clip.1', frames(72)], ['Clip.1', frames(24)],
    ]);
    expect(picture.children.map(child => child.media_reference.target_url)).toEqual(['media/image-1.png', 'media/video-2.mp4', 'media/video-3.mp4']);
    expect(picture.markers.map(marker => [marker.name, marker.marked_range.start_time.value])).toEqual([
      ['One', 0], ['a', 0], ['Two', 48], ['b', 48], ['c', 120],
    ]);
    // The music track starts with the cut; the Dialogue track is placed one second in.
    expect(audio[0].children.map(child => child.OTIO_SCHEMA)).toEqual(['Clip.1']);
    expect(audio[1].children.map(child => [child.OTIO_SCHEMA, child.source_range.duration])).toEqual([
      ['Gap.1', frames(24)], ['Clip.1', frames(120)],
    ]);
    for (const child of [...picture.children, ...audio.flatMap(track => track.children)].filter(entry => entry.media_reference)) {
      expect(child.media_reference).toMatchObject({ OTIO_SCHEMA: 'ExternalReference.1' });
      expect(reader.entries.some(entry => `${entry.name}` === child.media_reference.target_url)).toBe(true);
    }
  });
});

it.skipIf(!ffmpeg)('bakes a voiceover boost into the editable export while keeping the source untouched', async () => {
  const { base, revision } = await setup('Spoken', [['images', 'a.png'], ['music', 'mic.wav']]);
  const source = join(ROOT(), 'music', 'mic.wav');
  const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', source] });
  expect(made.ok).toBe(true);
  const saved = await request(app).put(`${base}/versions/${revision.id}/soundtrack`).send({
    baseRevision: null, tracks: [{ id: 'line', role: 'voiceover', filename: 'mic.wav', gain: 3 }],
  });
  const result = await download(base, { target: 'chapter', chapterId: 'one', draftId: revision.id,
    contentHash: revision.contentHash, soundtrackRevision: saved.body.revision });
  expect(result.status).toBe(200);
  const zip = join(scratch, 'spoken.zip');
  await writeFile(zip, result.body);
  const copy = join(scratch, 'copy.wav');
  await withSeekableStoredZip64(zip, async reader => {
    const otio = JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString());
    const cue = otio.tracks.children[1].children[0];
    expect(cue.metadata.portos.bakedGain).toBe(3);
    await writeFile(copy, await reader.readSmall(cue.media_reference.target_url, 1024 * 1024));
  });
  const peak = async path => {
    const chunks = [];
    const read = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-i', path, '-t', '0.1', '-f', 'f32le', 'pipe:1'], onStdout: chunk => chunks.push(chunk) });
    expect(read.ok).toBe(true);
    const pcm = Buffer.concat(chunks);
    let value = 0;
    for (let at = 0; at < pcm.length; at += 4) value = Math.max(value, Math.abs(pcm.readFloatLE(at)));
    return value;
  };
  const original = await peak(source);
  expect(original).toBeGreaterThan(0);
  expect(await peak(copy)).toBeCloseTo(3 * original, 4);
});

it('exports one chapter and refuses a shot with no usable take with the Prepare cut message', async () => {
  const { base, revision } = await setup('Chapter Film', [['images', 'a.png'], ['videos', 'one.mp4']], body.replace('[[TAKE two.mp4]]', '[[TAKE gone.mp4]]'));
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  // Shot c's take is not in the library yet, so the chapter that holds it is refused exactly as Prepare cut refuses it.
  const refused = await request(app).post(`${base}/film-otio-export`).send({ ...input, target: 'chapter', chapterId: 'two' });
  const prepared = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'chapter', chapterId: 'two' });
  expect(refused.status).toBe(422);
  expect(refused.body.error).toBe(prepared.body.error);
  const stale = await request(app).post(`${base}/film-otio-export`).send({ ...input, target: 'film', contentHash: '0'.repeat(64) });
  expect(stale.status).toBe(409);
  const ok = await download(base, { ...input, target: 'chapter', chapterId: 'one' });
  expect(ok.status).toBe(200);
});

it('clamps audio to its probed length and omits a track a later chapter starts past', async () => {
  const { base, revision } = await setup('Short Audio Film', [['images', 'a.png'], ['videos', 'one.mp4'], ['videos', 'two.mp4'], ['music', 'short.wav'], ['music', 'brief.wav']]);
  const soundtrack = await request(app).put(`${base}/versions/${revision.id}/soundtrack`).send({
    baseRevision: null, tracks: [{ role: 'score', filename: 'short.wav', label: 'Sting', offsetSec: 0, gain: 1, muted: false },
      { role: 'dialogue', filename: 'brief.wav', label: 'Blip', offsetSec: 0, gain: 1, muted: false }],
  });
  expect(soundtrack.status).toBe(200);
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: soundtrack.body.revision ?? soundtrack.body.soundtrack?.revision };
  const read = async (target, extra = {}) => {
    const res = await download(base, { ...input, target, ...extra });
    expect(res.status).toBe(200);
    const archive = join(scratch, `${target}-short.zip`);
    await writeFile(archive, res.body);
    return withSeekableStoredZip64(archive, async reader => ({
      names: reader.entries.map(entry => entry.name),
      otio: JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString()),
    }));
  };
  const film = await read('film');
  const clip = film.otio.tracks.children[1].children[0];
  expect(clip.source_range.duration.value).toBe(72);
  expect(clip.media_reference.available_range.duration.value).toBe(72);
  // Chapter two starts at 2s; the 3s track still has a second left there, so it is clamped rather than omitted.
  const later = await read('chapter', { chapterId: 'two' });
  expect(later.otio.tracks.children.map(track => track.name)).toEqual(['V1', 'Score']);
  expect(later.otio.tracks.children[1].children[0].source_range.duration.value).toBe(24);
  expect(later.names.filter(name => name.includes('audio-'))).toEqual(['media/audio-3.wav']);
  expect(film.otio.tracks.children).toHaveLength(3);
});

it('refuses short shots by shot id, then holds their last frame once ticked, in the cut and the OTIO export', async () => {
  const script = '[[CHAPTER one | One]]\nINT. ROOM\n[[SHOT a 12s]]\n[[TAKE one.mp4]]\nWait.\n[[SHOT b 8s]]\n[[TAKE three.mp4]]\nRun.\n[[SHOT c 2s]]\n[[TAKE two.mp4]]\nStop.';
  const { base, revision } = await setup('Held Film', [['videos', 'one.mp4'], ['videos', 'two.mp4'], ['videos', 'three.mp4']], script);
  const input = { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  // Shot a is 2 s past its 10 s take (known from Media History); shot b is short only on disk.
  const refused = await request(app).post(`${base}/film-chapter-cut`).send(input);
  expect(refused.status).toBe(422);
  expect(refused.body.error).toBe("Shot a's clip is 2 s short (starts at 0 s, take is 10 s, shot is 12 s). Tick Hold last frame, move Start clip at earlier, shorten the shot or choose a longer take.");
  expect(refused.body.context).toEqual({ shortShotIds: ['a'] });
  const probeOnly = await request(app).post(`${base}/film-otio-export`).send({ ...input, target: 'film' });
  expect(probeOnly.status).toBe(422);
  // Tick Hold last frame on shot a: shot b, short only on disk, is then the one named.
  const hold = await request(app).put(`${base}/versions/${revision.id}/finishing`).send({ baseRevision: null, shots: { a: { holdLastFrame: true } } });
  expect(hold.status).toBe(200);
  const withA = { ...input, finishingRevision: hold.body.revision };
  const second = await request(app).post(`${base}/film-chapter-cut`).send(withA);
  expect(second.status).toBe(422);
  expect(second.body.error).toMatch(/^Shot b's clip is 2 s short \(starts at 0 s, take is 6 s, shot is 8 s\)\./);
  expect(second.body.context).toEqual({ shortShotIds: ['b'] });
  const both = await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: hold.body.revision, shots: { a: { holdLastFrame: true }, b: { holdLastFrame: true } } });
  expect(both.status).toBe(200);
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, finishingRevision: both.body.revision });
  expect(cut.status).toBe(201);
  const project = await getProject(cut.body.id);
  expect(project.segments).toMatchObject([
    { clipId: 'upload-aaaa1111', inSec: 0, outSec: 10, holdSec: 2 },
    // The file is shorter than Media History said, so the hold covers what the file lacks.
    { clipId: 'upload-cccc3333', inSec: 0, outSec: 6, holdSec: 2 },
    { clipId: 'upload-bbbb2222', inSec: 0, outSec: 2 },
  ]);
  expect(project.segments[2]).not.toHaveProperty('holdSec');
  const res = await download(base, { ...input, finishingRevision: both.body.revision });
  expect(res.status).toBe(200);
  const archive = join(scratch, 'held.zip');
  await writeFile(archive, res.body);
  await withSeekableStoredZip64(archive, async reader => {
    const otio = JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString());
    const picture = otio.tracks.children[0];
    expect(picture.children.map(child => [child.OTIO_SCHEMA, child.source_range.duration.value])).toEqual([
      ['Clip.1', 240], ['Gap.1', 48], ['Clip.1', 144], ['Gap.1', 48], ['Clip.1', 48],
    ]);
    expect(picture.markers.map(marker => [marker.name, marker.marked_range.start_time.value])).toEqual([
      ['One', 0], ['a', 0], ['Shot 1: hold last frame', 240], ['b', 288], ['Shot 2: hold last frame', 432], ['c', 480],
    ]);
  });
});

it('plans a baked clip of the exact timeline length for retimed, reversed and mirrored shots', () => {
  const clip = (name, extra = {}) => ({ type: 'clip', videoPath: `/takes/${name}.mp4`, fps: 24, inSec: 1, outSec: 3, duration: 2, ...extra });
  const resolved = {
    fps: 24, audioTracks: [], segments: [
      clip('plain'),
      clip('fast', { speedFps: 24, outSec: 5 }),
      clip('back', { reverse: true }),
      clip('held', { speedFps: 24, outSec: 5, holdSec: 1, duration: 3 }),
      { type: 'still', assetPath: '/takes/flip.png', duration: 2, mirror: true },
    ],
  };
  const { timeline, files, bakes } = filmOtioPlan({ lanes: { name: 'Cut' }, resolved, durations: new Map(), markers: [], audioNames: [] });
  expect(bakes.map(bake => [bake.target, bake.frames])).toEqual([
    ['media/baked-shot-2.mp4', 48], ['media/baked-shot-3.mp4', 48], ['media/baked-shot-4.mp4', 48], ['media/baked-shot-5.mp4', 48],
  ]);
  // Only the untouched shot still points at its take.
  expect([...files]).toEqual([['/takes/plain.mp4', 'media/video-1.mp4']]);
  const [picture] = timeline.tracks.children;
  expect(picture.children.map(child => [child.OTIO_SCHEMA, child.media_reference?.target_url, child.source_range.start_time.value, child.source_range.duration.value])).toEqual([
    ['Clip.1', 'media/video-1.mp4', 24, 48],
    ['Clip.1', 'media/baked-shot-2.mp4', 0, 48],
    ['Clip.1', 'media/baked-shot-3.mp4', 0, 48],
    ['Clip.1', 'media/baked-shot-4.mp4', 0, 48],
    ['Gap.1', undefined, 0, 24],
    ['Clip.1', 'media/baked-shot-5.mp4', 0, 48],
  ]);
  expect(picture.markers.map(marker => [marker.name, marker.marked_range.start_time.value])).toEqual([['Shot 4: hold last frame', 192]]);
});

it('bakes the held frame into the file of a shot whose crop moves, because the move goes on over it', () => {
  const held = { type: 'clip', videoPath: '/takes/held.mp4', fps: 24, inSec: 0, outSec: 2, holdSec: 1, duration: 3 };
  const planFor = (crop) => filmOtioPlan({
    lanes: { name: 'Cut' }, resolved: { fps: 24, audioTracks: [], segments: [{ ...held, crop }] }, durations: new Map(), markers: [], audioNames: [],
  });
  const still = planFor({ x: 50, y: 50, zoom: 1.5 });
  expect(still.bakes.map(bake => bake.frames)).toEqual([48]);
  expect(still.timeline.tracks.children[0].children.map(child => child.OTIO_SCHEMA)).toEqual(['Clip.1', 'Gap.1']);
  const moving = planFor({ x: 50, y: 50, to: { x: 50, y: 50, zoom: 1.5 } });
  expect(moving.bakes.map(bake => bake.frames)).toEqual([72]);
  expect(moving.timeline.tracks.children[0].children.map(child => child.OTIO_SCHEMA)).toEqual(['Clip.1']);
  expect(moving.timeline.tracks.children[0].markers ?? []).toEqual([]);
});

it.skipIf(!ffmpeg)('packages an uploaded take without the place it was filmed, and leaves the library file as it is', async () => {
  const { base, revision } = await setup('Located Film', [], '[[CHAPTER one | One]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE one.mp4]]\nRun.');
  const take = join(ROOT(), 'videos', 'one.mp4');
  await mkdir(join(ROOT(), 'videos'), { recursive: true });
  const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24', '-t', '10',
    '-pix_fmt', 'yuv420p', '-metadata', 'location=+12.3456-045.6789/', take] });
  expect(made.ok, made.reason).toBe(true);
  const res = await download(base, { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null });
  expect(res.status, res.body.toString().slice(0, 500)).toBe(200);
  const archive = join(scratch, 'located.zip');
  await writeFile(archive, res.body);
  await withSeekableStoredZip64(archive, async reader => {
    expect(reader.entries.map(entry => entry.name).sort()).toEqual(['media/video-1.mp4', 'timeline.otio']);
    const path = join(scratch, 'located.mp4');
    await writeFile(path, await reader.readSmall('media/video-1.mp4', 20 * 1024 * 1024));
    expect(await probeMediaTags(path)).not.toHaveProperty('location');
    expect(await probeFrameCount(path)).toBe(240);
  });
  expect(await probeMediaTags(take)).toHaveProperty('location');
}, 60_000);

// Small grayscale frames, so encodes of one source frame compare as nearly equal.
const grayFrames = async (path, filter = '') => {
  const chunks = [];
  const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-loglevel', 'error', '-i', path, '-vf', `${filter}scale=80:45,format=gray`, '-f', 'rawvideo', 'pipe:1'], onStdout: chunk => chunks.push(chunk) });
  expect(made.ok, made.reason).toBe(true);
  const raw = Buffer.concat(chunks);
  return Array.from({ length: raw.length / 3600 }, (_, index) => raw.subarray(index * 3600, (index + 1) * 3600));
};
const difference = (frame, other) => other.reduce((sum, value, index) => sum + Math.abs(value - frame[index]), 0);
const nearest = (frame, frames) => {
  const scores = frames.map(other => difference(frame, other));
  return scores.indexOf(Math.min(...scores));
};

it.skipIf(!ffmpeg)('packages the right side of a wide still while the next shot opts out of cropping', async () => {
  const script = 'INT. ROOM\n[[SHOT right 1s]]\n[[TAKE wide.png]]\nWait.\n[[SHOT full 1s]]\n[[TAKE wide.png]]\nRun.';
  const { base, revision } = await setup('Viewport', [['images', 'wide.png']], script);
  const wide = join(ROOT(), 'images', 'wide.png');
  await sharp({ create: { width: 80, height: 90, channels: 3, background: 'black' } })
    .extend({ right: 80, background: 'white' }).png().toFile(wide);
  const settings = await request(app).put(`${base}/versions/${revision.id}/finishing`).send({
    baseRevision: null, frame: { aspect: '9:16', height: 1280, sourceAspect: '16:9', fit: 'crop' },
    shots: { right: { framing: { fit: 'crop', x: 100, y: 50 } }, full: { framing: { fit: 'fit' } } },
  });
  expect(settings.status).toBe(200);
  const input = { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null, finishingRevision: settings.body.revision };
  const cut = await request(app).post(`${base}/film-chapter-cut`).send(input);
  expect(cut.status).toBe(201);
  const project = await getProject(cut.body.id);
  expect(project.canvas).toEqual({ width: 720, height: 1280 });
  expect(project.segments.map(segment => segment.crop)).toEqual([{ x: 100, y: 50 }, undefined]);
  const res = await download(base, input);
  expect(res.status, res.body.toString().slice(0, 500)).toBe(200);
  const archive = join(scratch, 'cropped.zip');
  await writeFile(archive, res.body);
  await withSeekableStoredZip64(archive, async reader => {
    const path = join(scratch, 'cropped.mp4');
    await writeFile(path, await reader.readSmall('media/baked-shot-1.mp4', 1024 * 1024));
    const [frame] = await grayFrames(path);
    expect(Math.min(...frame)).toBeGreaterThan(240);
    expect(reader.entries.map(entry => entry.name)).toContain('media/image-1.png');
  });
}, 60_000);

it.skipIf(!ffmpeg)('renders each retimed shot into the package at its played length', async () => {
  const script = '[[CHAPTER one | One]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE one.mp4]]\nRun.\n[[SHOT b 2s]]\n[[TAKE two.mp4]]\nBack.\n[[SHOT c 1s]]\n[[TAKE a.png]]\nStop.';
  const { base, revision } = await setup('Retimed Film', [], script);
  for (const [dir, name, seconds] of [['videos', 'one.mp4', 10], ['videos', 'two.mp4', 10], ['images', 'a.png', 0]]) {
    await mkdir(join(ROOT(), dir), { recursive: true });
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24',
      ...(seconds ? ['-t', String(seconds), '-pix_fmt', 'yuv420p'] : ['-frames:v', '1']), join(ROOT(), dir, name)] });
    expect(made.ok, made.reason).toBe(true);
  }
  const finishing = await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: null, shots: { a: { speedFps: 24 }, b: { clipStartSec: 1, speedFps: 24, reverse: true }, c: { mirror: true } } });
  expect(finishing.status).toBe(200);
  const res = await download(base, { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null, finishingRevision: finishing.body.revision });
  expect(res.status, res.body.toString().slice(0, 500)).toBe(200);
  const archive = join(scratch, 'retimed.zip');
  await writeFile(archive, res.body);
  await withSeekableStoredZip64(archive, async reader => {
    expect(reader.entries.map(entry => entry.name).sort()).toEqual(['media/baked-shot-1.mp4', 'media/baked-shot-2.mp4', 'media/baked-shot-3.mp4', 'timeline.otio']);
    for (const [index, frames] of [48, 48, 24].entries()) {
      const name = `media/baked-shot-${index + 1}.mp4`;
      const path = join(scratch, `baked-${index + 1}.mp4`);
      await writeFile(path, await reader.readSmall(name, 20 * 1024 * 1024));
      expect(await probeFrameCount(path)).toBe(frames);
    }
    // The mirrored still is flipped, not a plain copy.
    const still = join(ROOT(), 'images', 'a.png');
    const [mirrored] = await grayFrames(join(scratch, 'baked-3.mp4'));
    const [upright] = await grayFrames(still);
    const [flipped] = await grayFrames(still, 'hflip,');
    expect(difference(mirrored, flipped)).toBeLessThan(difference(mirrored, upright));
    // The 2x and reversed bakes open and close on the take frames the cut's source window names.
    const source = await grayFrames(join(ROOT(), 'videos', 'one.mp4'));
    for (const [index, settings] of [{ speedFps: 24 }, { clipStartSec: 1, speedFps: 24, reverse: true }].entries()) {
      // Both takes are the same test pattern.
      const baked = await grayFrames(join(scratch, `baked-${index + 1}.mp4`));
      const window = filmShotSourceWindow({ startSec: 0, endSec: 2 }, settings, { durationSec: 10, fps: 24 });
      expect([nearest(baked[0], source), nearest(baked.at(-1), source)])
        .toEqual([Math.round(window.firstFrameSec * 24), Math.round(window.lastFrameSec * 24)]);
    }
  });
}, 120_000);

// A stills-only film whose one shot is mirrored: the smallest export that has to bake.
async function mirroredStill(title) {
  const { base, revision } = await setup(title, [['images', 'a.png']], '[[CHAPTER one | One]]\nINT. ROOM\n[[SHOT c 1s]]\n[[TAKE a.png]]\nStop.');
  const finishing = await request(app).put(`${base}/versions/${revision.id}/finishing`).send({ baseRevision: null, shots: { c: { mirror: true } } });
  expect(finishing.status).toBe(200);
  return { base, input: { target: 'film', draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null, finishingRevision: finishing.body.revision } };
}

it('refuses a film that needs a bake when FFmpeg is missing, before any zip byte', async () => {
  const { base, input } = await mirroredStill('No FFmpeg Film');
  tools.findFfmpeg = () => null;
  try {
    const res = await request(app).post(`${base}/film-otio-export`).send(input);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('ffmpeg is not installed. Install it in Settings → Software, then try again.');
  } finally { tools.findFfmpeg = null; }
});

it.skipIf(!ffmpeg)('bakes a mirrored still when only ffprobe is missing', async () => {
  const { base, input } = await mirroredStill('No FFprobe Film');
  const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90', '-frames:v', '1', join(ROOT(), 'images', 'a.png')] });
  expect(made.ok, made.reason).toBe(true);
  tools.noFfprobe = true;
  tools.runs.length = 0;
  try {
    const res = await download(base, input);
    expect(res.status, res.body.toString().slice(0, 500)).toBe(200);
    // A progress report on stderr would hide why a bake failed.
    expect(tools.runs).toHaveLength(1);
    expect(tools.runs[0]).not.toContain('-progress');
  } finally { tools.noFfprobe = false; }
}, 60_000);

it('ends quietly when the client disconnects during a bake', async () => {
  const { base, input } = await mirroredStill('Closed Page Film');
  const log = vi.spyOn(console, 'log');
  const error = vi.spyOn(console, 'error');
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  // Hold the export just before its bake; the binary never runs once the signal is aborted.
  tools.findFfmpeg = async () => { reached.resolve(); await release.promise; return 'ffmpeg-never-runs'; };
  const server = await startLoopbackServer(app);
  server.on('request', (req, res) => res.once('close', closed.resolve));
  try {
    const client = new AbortController();
    const pending = fetch(`http://127.0.0.1:${server.address().port}${base}/film-otio-export`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: client.signal,
    }).catch(err => err.name);
    await reached.promise;
    client.abort();
    expect(await pending).toBe('AbortError');
    await closed.promise;
    release.resolve();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`🛑 Request canceled [POST ${base}/film-otio-export]: the client disconnected`));
    expect(error).not.toHaveBeenCalled();
  } finally {
    tools.findFfmpeg = null;
    await closeLoopbackServer(server);
    log.mockRestore();
    error.mockRestore();
  }
});
