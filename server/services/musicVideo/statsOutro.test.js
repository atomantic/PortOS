/**
 * The cutting room floor outro pass over a finished render, with the
 * composition browser, the shared encoder and ffmpeg stubbed at their
 * boundaries: what the pass stages and asks of them, that the render grows by
 * the outro only once the pass succeeds, and that nothing is left behind.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-stats-outro-'),
}));
const { seen } = vi.hoisted(() => ({ seen: { opened: [], contract: null, ffmpeg: [], encodeFail: null } }));
vi.mock('../../lib/ffmpeg.js', () => ({
  installEncodedVideo: async (tmp, target) => { const { rename: move } = await import('node:fs/promises'); await move(tmp, target); return { ok: true, outPath: target }; },
  findFfmpeg: async () => 'ffmpeg',
  probeVideoGeometry: async () => ({ width: 1920, height: 1080, fps: 24, numFrames: 480, durationSec: 20 }),
  runFfmpegProcess: async ({ args }) => {
    const { writeFile: write } = await import('node:fs/promises');
    seen.ffmpeg.push(args);
    await write(args.at(-1), 'render-with-outro');
    return { ok: true };
  },
}));
vi.mock('../../lib/image/imageThumbnail.js', () => ({ ensureImageThumbnail: async () => false }));
vi.mock('../mediaCollections.js', () => ({
  musicVideoCollectionId: (id) => `mvc-${id}`,
  getCollection: async () => ({ items: [{ kind: 'image', ref: 'floor.png' }, { kind: 'image', ref: 'photo.jpg' }, { kind: 'video', ref: 'clip-floor' }] }),
}));
vi.mock('../videoGen/history.js', () => {
  const read = async () => [{ id: 'clip-stamped', musicVideo: { projectId: 'mv-1' } }];
  return { loadHistory: read, readHistorySnapshot: read };
});
vi.mock('../htmlComposition/browser.js', () => ({
  openComposition: async (directory, options) => {
    const { readFile: read, readdir } = await import('node:fs/promises');
    const { join: joinPath } = await import('node:path');
    const { PATHS: paths } = await import('../../lib/paths.js');
    const dir = joinPath(paths.data, directory);
    seen.opened.push({ directory, options, index: await read(joinPath(dir, 'index.html'), 'utf8'), app: await read(joinPath(dir, 'app.js'), 'utf8'), fonts: await readdir(joinPath(dir, 'fonts')), media: await readdir(joinPath(dir, 'media')) });
    return { check() {}, async send() {}, async close() {} };
  },
}));
vi.mock('../htmlComposition/encode.js', () => ({
  encodeComposition: async (_page, contract, outputPath) => {
    const { writeFile: write } = await import('node:fs/promises');
    seen.contract = contract;
    if (seen.encodeFail) throw seen.encodeFail;
    await write(outputPath, 'outro-clip');
  },
}));

const { PATHS } = await import('../../lib/paths.js');
const { STATS_OUTRO_SCRATCH_DIR, appendStatsOutro, getMusicVideoOutroStats } = await import('./statsOutro.js');

const project = { id: 'mv-1', statsOutro: { enabled: true, durationSec: 6 }, scenes: [{ sceneId: 's', referenceImageId: 'kept.png' }] };
let path;
beforeEach(async () => {
  seen.opened.length = 0;
  seen.ffmpeg.length = 0;
  seen.contract = null;
  seen.encodeFail = null;
  await mkdir(PATHS.videos, { recursive: true });
  path = join(PATHS.videos, 'music-video-example.mp4');
  await writeFile(path, 'render');
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'photo.jpg'), 'jpeg');
});
afterAll(() => cleanupTempDataRoots());

describe('cutting room floor outro pass', () => {
  it('counts film outputs and stages its stills and poster fallback instead of gallery assets', async () => {
    const root = join(PATHS.data, 'music-video', project.id, 'blender');
    const save = async (file, value) => {
      const { dirname } = await import('node:path');
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
    };
    await save('manifest.json', { shots: [{ id: 'one' }, { id: 'two' }] });
    await save('renders/one/final/render.json', { complete: true, frameCount: 48, durationMs: 2500 });
    await save('renders/one/final/shot.mp4', 'video');
    await save('renders/one/stills/t123456789.png', 'still');
    await save('renders/one/stills/tm000000500.png', 'lead-in still');
    await save('renders/two/final/poster.jpg', 'poster');
    await save('renders/two/final/render.json', { complete: false, frameCount: 100, durationMs: 9000 });
    await save('renders/cuts/cuts.json', [{ file: 'final-one.mp4' }, { file: 'final-missing.mp4' }]);
    await save('renders/cuts/final-one.mp4', 'cut');
    const film = { ...project, composition: { mode: 'blender' } };
    const stats = await getMusicVideoOutroStats(film);
    expect(stats).toMatchObject({ mode: 'blender', shots: 2, framesRendered: 48, renderTimeMs: 2500, stillsRendered: 2, cutsAssembled: 1 });
    expect(stats.floorImages).toEqual([
      '/api/music-video/mv-1/blender/media?path=one%2Fstills%2Ft123456789.png',
      '/api/music-video/mv-1/blender/media?path=one%2Fstills%2Ftm000000500.png',
      '/api/music-video/mv-1/blender/media?path=two%2Ffinal%2Fposter.jpg',
    ]);
    const { statsOutroRows } = await import('../../lib/musicVideo/musicVideoStatsOutro.js');
    expect(statsOutroRows(stats).map(({ label }) => label)).toEqual(['Shots', 'Frames rendered', 'Render time (seconds)', 'Stills rendered', 'Cuts assembled']);
    expect(statsOutroRows({ mode: 'blender', shots: 1 }).map(({ label }) => label)).toEqual(['Shots']);
    await appendStatsOutro({ project: film, path, jobId: 'film-ending' });
    expect(seen.opened.at(-1).media).toEqual(['floor-0.png', 'floor-1.png', 'floor-2.jpg']);
    expect(seen.opened.at(-1).app).toContain('Frames rendered');
  });

  it('leaves a render alone, without a browser, while the outro is off', async () => {
    expect(await appendStatsOutro({ project: { ...project, statsOutro: { enabled: false } }, path, jobId: 'job-off' })).toBe(0);
    // Credits turned on with nothing to show add nothing either.
    expect(await appendStatsOutro({ project: { ...project, statsOutro: null, creditsOutro: { enabled: true } }, path, jobId: 'job-empty' })).toBe(0);
    expect(await appendStatsOutro({ project: { ...project, statsOutro: null }, path, jobId: 'job-none' })).toBe(0);
    expect(seen.opened).toEqual([]);
    expect(await readFile(path, 'utf8')).toBe('render');
  });

  it('draws the tally at the render\'s own size and joins it after the song with silence under it', async () => {
    expect(await appendStatsOutro({ project, path, jobId: 'job-on' })).toBe(6);
    const [opened] = seen.opened;
    expect(opened.directory).toBe(`${STATS_OUTRO_SCRATCH_DIR}/job-on`);
    expect(opened.options).toMatchObject({ ownedBrowser: true, initScripts: [] });
    // A JPEG still rides as itself (as the animatic shows it); a PNG with no thumbnail is a film offcut.
    expect(opened.media).toEqual(['floor-1.jpg']);
    expect(opened.fonts.sort()).toEqual(['archivo-variable.woff2', 'ibm-plex-mono-500.woff2', 'oswald-700.woff2', 'playfair-display-700.woff2']);
    expect(opened.index).toContain('<canvas id="outro">');
    // The counts the page draws are the project's: its shot, its collection and the clip stamped with it.
    expect(opened.app).toContain('"stills":{"made":3,"kept":1},"clips":{"made":2,"kept":0}');
    expect(seen.contract).toEqual({ width: 1920, height: 1080, fps: 24, durationSec: 6 });
    const [join2] = seen.ffmpeg;
    expect(join2).toEqual(expect.arrayContaining(['-i', path, '-i', `${path}.outro.mp4`, 'anullsrc=r=48000:cl=stereo']));
    expect(join2[join2.indexOf('-filter_complex') + 1]).toContain('concat=n=2:v=1:a=1');
    expect(await readFile(path, 'utf8')).toBe('render-with-outro');
    expect(existsSync(join(PATHS.data, STATS_OUTRO_SCRATCH_DIR, 'job-on'))).toBe(false);
    expect(existsSync(`${path}.outro.mp4`)).toBe(false);
  });

  it('plays the credits after the floor, and alone without counting anything when the floor is off', async () => {
    const creditsOutro = {
      enabled: true, durationSec: 10, title: 'Example Song', artist: 'Example Artist', quoteTitle: false, showPerformer: false,
      titleFont: 'condensed', bodyFont: 'mono', textColor: '#ffbe72', lines: [{ role: 'Starring', name: 'Name one\nName two' }],
    };
    expect(await appendStatsOutro({ project: { ...project, creditsOutro }, path, jobId: 'job-both' })).toBe(16);
    expect(seen.contract.durationSec).toBe(16);
    expect(seen.opened[0].app).toContain('"kind":"floor","startSec":0,"durationSec":6');
    expect(seen.opened[0].app).toContain('"kind":"credits","startSec":6,"durationSec":10');
    expect(seen.opened[0].index).toContain('font-family: "MV Credits Serif"');
    expect(seen.opened[0].index).toContain('font-family: "MV Credits Condensed"');
    expect(seen.opened[0].app).toContain('"showPerformer":false');
    expect(seen.opened[0].app).toContain('Name one\\nName two');
    await writeFile(path, 'render');
    seen.opened.length = 0;
    expect(await appendStatsOutro({ project: { ...project, statsOutro: null, creditsOutro }, path, jobId: 'job-credits' })).toBe(10);
    expect(seen.opened[0].media).toEqual([]);
    expect(seen.opened[0].app).toContain('const STATS = {"floorImages":[]};');
    expect(await readFile(path, 'utf8')).toBe('render-with-outro');
  });

  it('draws the film look in the outro page for a render that has no later look pass', async () => {
    await appendStatsOutro({ project: { ...project, filmLook: { preset: 'super8', grain: 0.5 } }, path, jobId: 'job-look', withFilmLook: true });
    expect(seen.opened[0].options.initScripts).toHaveLength(1);
    expect(seen.opened[0].options.initScripts[0]).toContain('__portosFilmLook');
  });

  it('keeps the render as it was when the capture fails, and cleans up', async () => {
    seen.encodeFail = new Error('browser died');
    await expect(appendStatsOutro({ project, path, jobId: 'job-fail' })).rejects.toThrow('browser died');
    expect(await readFile(path, 'utf8')).toBe('render');
    expect(seen.ffmpeg).toEqual([]);
    expect(existsSync(join(PATHS.data, STATS_OUTRO_SCRATCH_DIR, 'job-fail'))).toBe(false);
  });
});
