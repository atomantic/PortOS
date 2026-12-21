import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
vi.mock('../../lib/ffmpeg.js', async importOriginal => ({
  ...await importOriginal(),
  probeVideoDuration: async path => (path.endsWith('short.wav') ? 3 : path.endsWith('brief.wav') ? 1 : path.endsWith('.wav') ? 20 : 10),
  hasAudioStream: async () => false,
}));
vi.mock('../../services/videoGen/history.js', async importOriginal => ({
  ...await importOriginal(),
  loadHistory: async () => [
    { id: 'upload-aaaa1111', filename: 'one.mp4', numFrames: 240, fps: 24 },
    { id: 'upload-bbbb2222', filename: 'two.mp4', numFrames: 240, fps: 24 },
  ],
}));

const { default: router } = await import('../writersRoom.js');
const { withSeekableStoredZip64 } = await import('../../lib/projectBundles/seekableStoredZip64.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
const scratch = await mkdtemp(join(tmpdir(), 'portos-film-otio-zip-'));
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

async function setup(title, files, script = body) {
  const work = (await request(app).post('/api/writers-room/works').send({ title, kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = await request(app).put(`${base}/draft`).send({ body: script });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  for (const [dir, name] of files) {
    await mkdir(join(ROOT(), dir), { recursive: true });
    await writeFile(join(ROOT(), dir, name), 'fixture');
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
    const otio = JSON.parse((await reader.readSmall('timeline.otio', 1024 * 1024)).toString());
    expect(otio).toMatchObject({ OTIO_SCHEMA: 'Timeline.1', name: 'Example Film · Full film', tracks: { OTIO_SCHEMA: 'Stack.1' } });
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
