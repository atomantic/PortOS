import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from '../lib/childProcess.js';
import { findFfmpeg, findFfprobe, probeFrameCount } from '../lib/ffmpeg.js';
import { cleanupTempDataRoots, lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import { closeLoopbackServer, request, resolveTestPython, startLoopbackServer } from '../lib/testHelper.js';
import { hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import delivery from './musicVideoDelivery.js';

const mocks = vi.hoisted(() => ({ project: vi.fn(), history: vi.fn(), tmpdir: vi.fn(), access: vi.fn() }));
vi.mock('../lib/fileUtils.js', async (original) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await original(), { dataRoot: lazyTempDataRoot });
});
vi.mock('../services/musicVideo/requireProject.js', () => ({ requireProject: mocks.project }));
vi.mock('../services/videoGen/history.js', async (original) => ({ ...await original(), loadHistory: mocks.history }));
vi.mock('../services/auth.js', async (original) => ({ ...await original(), isAuthEnabled: async () => false }));
vi.mock('node:os', async (original) => {
  const os = await original();
  return { ...os, tmpdir: () => mocks.tmpdir() || os.tmpdir() };
});

vi.mock('node:fs/promises', async (original) => {
  const fs = await original();
  return { ...fs, access: async (path, mode) => {
    await fs.access(path, mode);
    await mocks.access(path);
  } };
});

const execute = promisify(execFile);
const prefix = '/api/music-video/example-project/otio';
const mounts = [['/api/music-video', delivery]];
const python = resolveTestPython();
const [ffmpeg, ffprobe] = await Promise.all([findFfmpeg(), findFfprobe()]);

beforeEach(() => vi.clearAllMocks());
afterAll(cleanupTempDataRoots);

describe('editable music video export', () => {
  it('gates media inspection, progress and downloads before resolving a project', async () => {
    const app = await hostControlApp('192.0.2.10', mounts);
    for (const path of ['preflight', 'example-job/events', 'example-job/download']) {
      for (const method of ['get', 'head']) {
        expect((await request(app)[method](`${prefix}/${path}`)).status).toBe(403);
      }
    }
    expect((await request(app).post(`${prefix}/export`).send({})).status).toBe(403);
    expect(mocks.project).not.toHaveBeenCalled();
  });

  it.skipIf(!python || !ffmpeg || !ffprobe)('exports the editable ranges and media through the delivery routes, without changing sources', async () => {
    const root = lazyTempDataRoot();
    mocks.tmpdir.mockReturnValue(root);
    const videos = join(root, 'videos');
    const images = join(root, 'images');
    const music = join(root, 'music');
    await Promise.all([videos, images, music].map(dir => mkdir(dir, { recursive: true })));
    const source = join(videos, 'private-source-name.mp4');
    const still = join(images, 'private-reference-name.jpg');
    const second = join(images, 'private-second-reference.jpg');
    const master = join(music, 'private-song-name.wav');
    const media = [source, still, second, master];
    const readPhotoLast = (name) => {
      const ready = Promise.withResolvers();
      mocks.access.mockImplementation(async path => {
        if (path.endsWith(name)) {
          await ready.promise;
          await new Promise(resolve => setImmediate(resolve));
        } else if (path.endsWith('private-reference-name.jpg') || path.endsWith('private-second-reference.jpg')) {
          ready.resolve();
        }
      });
    };
    readPhotoLast('private-reference-name.jpg');
    await Promise.all([
      execute(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=r=24:s=160x90:d=4', '-metadata', 'comment=private-fixture-tag', '-c:v', 'libx264', '-threads', '1', '-y', source]),
      execute(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=160x90', '-frames:v', '1', '-threads', '1', '-y', still]),
      execute(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5', '-y', master]),
    ]);
    await writeFile(second, await readFile(still));
    const originalBytes = await Promise.all(media.map(path => readFile(path)));
    const project = {
      name: 'private project name',
      uploadedAudioFilename: 'private-song-name.wav',
      composition: { mode: 'composed' },
      scenes: [
        { sceneId: 'cold', order: 0, preMusic: { durationSec: 0.5 } },
        { sceneId: 'native', order: 1, startSec: 0, endSec: 1, beatAligned: true, videoHistoryId: 'source', offsetFrames: 12, loop: false, transitionOut: 'vhs-glitch' },
        { sceneId: 'retime', order: 2, startSec: 1, endSec: 2.5, beatAligned: true, sourceTake: { sceneId: 'native', offsetSec: 0.5 }, offsetFrames: 6, speedFps: 12, loop: false },
        { sceneId: 'still', order: 3, startSec: 2.5, endSec: 3.5, visualLayer: 'still', photoSequence: { imageIds: ['private-reference-name.jpg', 'private-second-reference.jpg'], intervalFrames: 12 } },
        { sceneId: 'missing', order: 4, startSec: 3.5, endSec: 4.5, videoHistoryId: 'remote' },
        { sceneId: 'card', order: 5, startSec: 4.5, endSec: 5, visualLayer: 'card', cardText: 'Fixture title' },
      ],
    };
    const history = [{ id: 'source', filename: 'private-source-name.mp4' }, { id: 'remote', filename: 'peer-only.mp4' }];
    const snapshot = structuredClone({ project, history });
    mocks.project.mockResolvedValue(project);
    mocks.history.mockResolvedValue(history);
    const app = await hostControlApp('127.0.0.1', mounts);
    const server = await startLoopbackServer(app);
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const preflight = await (await fetch(url + prefix + '/preflight')).json();
      expect(preflight.blocking).toEqual([]);
      expect(preflight.hardCuts).toEqual([{ frame: 36, effects: ['vhs-glitch'] }]);
      expect(preflight.warnings).toEqual([
        { label: 'Shot 1', frame: 0, reason: 'unrendered-take' },
        { label: 'Shot 5', frame: 96, reason: 'missing-clip' },
      ]);
      expect(preflight.segments.map(({ mode, startFrame, frames }) => [mode, startFrame, frames])).toEqual([
        ['gap', 0, 12], ['native', 12, 24], ['baked', 36, 36], ['baked', 72, 24], ['gap', 96, 24], ['baked', 120, 12],
      ]);
      const start = inspection => fetch(url + prefix + '/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inspection }),
      });
      expect((await start('0'.repeat(64))).status).toBe(409);
      readPhotoLast('private-second-reference.jpg');
      const accepted = await start(preflight.inspection);
      expect(accepted.status).toBe(202);
      const { jobId } = await accepted.json();
      expect((await fetch(`${url}/api/music-video/another-project/otio/${jobId}/download`)).status).toBe(404);
      const events = await (await fetch(`${url}${prefix}/${jobId}/events`)).text();
      expect(events).toContain('"type":"complete"');
      const download = await fetch(`${url}${prefix}/${jobId}/download`);
      expect(download.status).toBe(200);
      expect(download.headers.get('content-disposition')).toContain('editable-cut.zip');
      const archive = join(root, 'download.zip');
      await writeFile(archive, Buffer.from(await download.arrayBuffer()));
      const relocated = await mkdtemp(join(root, 'relocated-'));
      await execute(python, ['-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])', archive, relocated]);
      const json = await readFile(join(relocated, 'content.otio'), 'utf8');
      const reportJson = await readFile(join(relocated, 'export-report.json'), 'utf8');
      for (const privateText of [root, 'private-', 'private project name', 'peer-only']) {
        expect(json + reportJson).not.toContain(privateText);
      }
      const timeline = JSON.parse(json);
      expect(timeline.OTIO_SCHEMA).toBe('Timeline.1');
      expect(timeline.tracks.OTIO_SCHEMA).toBe('Stack.1');
      const [picture, audio] = timeline.tracks.children;
      expect([picture.name, picture.kind, audio.name, audio.kind]).toEqual(['V1', 'Video', 'A1', 'Audio']);
      const native = picture.children[1];
      const framesAt24 = value => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
      expect(native.source_range).toEqual({ OTIO_SCHEMA: 'TimeRange.1', start_time: framesAt24(12), duration: framesAt24(24) });
      expect(native.media_reference.available_range.duration).toEqual(framesAt24(96));
      expect(audio.children.map(child => child.OTIO_SCHEMA)).toEqual(['Gap.1', 'Clip.1']);
      expect(audio.children.map(child => child.source_range.duration)).toEqual([framesAt24(12), framesAt24(120)]);
      expect(picture.markers.map(marker => marker.marked_range.start_time)).toContainEqual(framesAt24(36));
      for (const child of [...picture.children, ...audio.children]) {
        if (child.OTIO_SCHEMA === 'Gap.1') continue;
        const { target_url: target, OTIO_SCHEMA: schema } = child.media_reference;
        expect(schema).toBe('ExternalReference.1');
        expect(target).toMatch(/^media\/[a-z0-9-]+\.(mp4|wav)$/);
        expect((await readFile(join(relocated, target))).length).toBeGreaterThan(0);
      }
      const baked = picture.children.slice(2, 4).map(child => child.media_reference.target_url);
      expect(await Promise.all(baked.map(target => probeFrameCount(join(relocated, target))))).toEqual([36, 24]);
      const song = join(relocated, audio.children[1].media_reference.target_url);
      const { stdout } = await execute(ffprobe, ['-v', 'error', '-show_entries', 'stream=channels', '-of', 'csv=p=0', song]);
      expect(stdout.trim()).toBe('2');
      const nativeFile = await readFile(join(relocated, native.media_reference.target_url));
      expect(nativeFile.toString()).not.toContain('private-fixture-tag');
      expect({ project, history }).toEqual(snapshot);
      expect(await Promise.all(media.map(path => readFile(path)))).toEqual(originalBytes);
    } finally {
      await closeLoopbackServer(server);
      await rm(join(root, 'download.zip'), { force: true });
    }
  }, 30000);
});
