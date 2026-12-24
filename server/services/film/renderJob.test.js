import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { basename, join } from 'node:path';
import { compositeFilmStill, renderFilmCodeFrames } from './codeRender.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { requireBlenderFilmTool, runBlenderDriver } from './driver.js';
import { encodeBlenderPoster, encodeBlenderSheet, encodeBlenderShot } from './encode.js';
import { __resetBlenderJobsForTests, createBlenderJob } from './jobs.js';
import { planBlenderCut, planBlenderFinal, planBlenderWindow, readBlenderFilm } from './film.js';
import { readBlenderManifest, writeBlenderManifest } from './manifest.js';
import { runBlenderShotRender } from './renderJob.js';
import { blenderRendersDir } from './workspace.js';
import { blenderCompositedHandlesDir, blenderFramesDir, blenderLayerFramesDir, blenderRenderFile, readBlenderRenders } from './renderIndex.js';

vi.mock('./driver.js', async (load) => ({
  ...await load(),
  requireBlenderFilmTool: vi.fn(),
  runBlenderDriver: vi.fn(),
}));
vi.mock('./encode.js', () => ({
  encodeBlenderPoster: vi.fn(async () => {}),
  encodeBlenderSheet: vi.fn(),
  encodeBlenderShot: vi.fn(async ({ output }) => writeFile(output, 'encoded shot')),
}));
vi.mock('./codeRender.js', () => ({
  compositeFilmStill: vi.fn(),
  renderFilmCodeFrames: vi.fn(),
}));

const fps = 24;
const quality = 'final';
const shotId = 'shot-a';
const frame24 = 'frame_000024.png';
const frame25 = 'frame_000025.png';
let owner;
let settings;
let durationSec;
let shot;

const frames = () => blenderFramesDir(owner, shotId, quality);
const renderMeta = async () => JSON.parse(await readFile(blenderRenderFile(owner, shotId, quality), 'utf8'));
const saveManifest = () => writeBlenderManifest(owner, {
  fps, syncedAt: '2026-01-01T00:00:00.000Z', shots: [shot],
  options: [{ key: 'bloom', type: 'boolean', default: false }],
});
const writeSource = (name, content) => writeFile(join(owner.workspaceDir, 'src', name), content);

beforeEach(async () => {
  vi.resetAllMocks();
  const workspaceDir = await mkdtemp(join(tmpdir(), 'portos-render-job-'));
  settings = { fps };
  durationSec = 3;
  shot = { id: shotId, start: 1, end: 26 / fps, deps: ['film.py'] };
  owner = {
    kind: 'standalone-test', id: basename(workspaceDir), workspaceDir,
    readRecord: async () => ({ settings }),
    timeline: async () => ({ durationSec }),
    song: async () => null,
    emit: vi.fn(),
  };
  await mkdir(join(workspaceDir, 'src'));
  await writeSource('film.py', '# sample film');
  await writeSource('support.py', '# imported by the driver');
  await saveManifest();
  requireBlenderFilmTool.mockResolvedValue({ version: '4.0-fixture' });
});

afterEach(async () => {
  __resetBlenderJobsForTests();
  if (owner) await rm(owner.workspaceDir, { recursive: true, force: true });
});

function render(options = {}) {
  const entry = createBlenderJob(owner, { kind: 'render', shotId, quality });
  return runBlenderShotRender(entry, { owner, shotId, quality, ...options });
}

async function leaveInterruptedFrame() {
  runBlenderDriver.mockImplementationOnce(async ({ job }) => {
    expect(job.resume).toBe(false);
    await writeFile(join(frames(), frame24), 'retained first frame');
    return { ok: false, canceled: true, events: { done: { imports: ['support.py'] } } };
  });
  await expect(render()).rejects.toMatchObject({ canceled: true });
  expect(encodeBlenderShot).not.toHaveBeenCalled();
  const partial = await renderMeta();
  expect(partial).toMatchObject({ complete: false, imports: { 'support.py': expect.any(String) } });
  return partial;
}

it('reuses finished partial frames and keeps imports from callbacks the resumed driver skipped', async () => {
  const partial = await leaveInterruptedFrame();
  runBlenderDriver.mockImplementationOnce(async ({ job }) => {
    expect(job.resume).toBe(true);
    expect(await readFile(join(frames(), frame24), 'utf8')).toBe('retained first frame');
    await writeFile(join(frames(), frame25), 'new second frame');
    return { ok: true, events: { done: { imports: [] } } };
  });

  await render();

  expect(encodeBlenderShot).toHaveBeenCalledOnce();
  expect(await renderMeta()).toMatchObject({ complete: true, imports: partial.imports, srcHash: partial.srcHash });
});

it.each([
  ['declared source', () => writeSource('film.py', '# changed film')],
  ['import outside declared dependencies', () => writeSource('support.py', '# changed imported support')],
  ['render settings', () => { settings.finalSamples = 16; }],
  ['film options', () => { settings.options = { bloom: true }; }],
  ['song context', () => { durationSec = 4; }],
  ['forced render', null, { force: true }],
])('clears interrupted frames before rendering with changed %s', async (_reason, change, request) => {
  await leaveInterruptedFrame();
  await change?.();
  runBlenderDriver.mockImplementationOnce(async ({ job }) => {
    expect(job.resume).toBe(false);
    expect(await readdir(frames())).toEqual([]);
    await writeFile(join(frames(), frame24), 'new first frame');
    await writeFile(join(frames(), frame25), 'new second frame');
    return { ok: true, events: {} };
  });

  await render(request);

  expect(await readFile(join(frames(), frame24), 'utf8')).toBe('new first frame');
  expect(await renderMeta()).toMatchObject({ complete: true });
});

it('reuses the main and overlapping handle frames when shrinking handles and rebuilds their composites', async () => {
  const layer = { entry: 'overlay.js', place: 'over', blend: 'add' };
  shot = { ...shot, renderer: 'code', entry: 'plate.js', layers: [layer], handles: { in: 2 / fps, out: 2 / fps } };
  await writeSource('plate.js', 'export const plate = true;');
  await writeSource('overlay.js', 'export const overlay = true;');
  await saveManifest();
  renderFilmCodeFrames.mockImplementation(async ({ entry, frames: requested, reuseExisting }) => {
    for (const frame of requested) {
      await writeFile(frame.file, entry, { flag: reuseExisting ? 'wx' : 'w' }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  });
  compositeFilmStill.mockImplementation(async (plate, [overlay], output) => {
    await writeFile(output, `${await readFile(plate, 'utf8')} + ${await readFile(overlay.file, 'utf8')}`);
  });
  await render();

  const layerDir = blenderLayerFramesDir(owner, shotId, quality, 0);
  const handleDir = blenderCompositedHandlesDir(owner, shotId, quality);
  const overlap = 'handle_in_000023.png';
  expect((await readdir(handleDir)).sort()).toEqual(['handle_in_000022.png', overlap, 'handle_out_000026.png', 'handle_out_000027.png']);
  await writeFile(join(frames(), frame24), 'retained main plate');
  await writeFile(join(layerDir, overlap), 'retained overlay');
  shot.handles = { in: 1 / fps, out: 0 };
  await saveManifest();
  compositeFilmStill.mockClear();

  await render();

  const remaining = [frame24, frame25, overlap];
  expect((await readdir(frames())).sort()).toEqual(remaining);
  expect((await readdir(layerDir)).sort()).toEqual(remaining);
  expect(await readdir(handleDir)).toEqual([overlap]);
  expect(await readFile(join(frames(), frame24), 'utf8')).toBe('retained main plate');
  expect(await readFile(join(handleDir, overlap), 'utf8')).toBe('plate.js + retained overlay');
  expect(compositeFilmStill).toHaveBeenCalledWith(
    join(frames(), overlap), [{ file: join(layerDir, overlap), place: 'over', blend: 'add' }], join(handleDir, overlap),
  );
  expect(await renderMeta()).toMatchObject({ complete: true, handles: shot.handles });
});

const scratchDirs = async () => (await readdir(blenderRendersDir(owner))).filter((name) => name.startsWith('.scratch-'));

async function layeredCodeShot() {
  shot = { ...shot, renderer: 'code', entry: 'plate.js', layers: [{ entry: 'overlay.js', place: 'over', blend: 'add' }] };
  await writeSource('plate.js', 'export const plate = true;');
  await writeSource('overlay.js', 'export const overlay = true;');
  await saveManifest();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } }).png().toBuffer();
  renderFilmCodeFrames.mockImplementation(async ({ frames: requested }) => {
    for (const frame of requested) await writeFile(frame.file, png);
  });
}

it.each([
  ['succeeds', async () => {}, undefined],
  ['fails to composite', async () => { throw new Error('composite broke'); }, { message: 'composite broke' }],
])('leaves no scratch directory when a layered still %s', async (_name, composite, failure) => {
  await layeredCodeShot();
  compositeFilmStill.mockImplementation(composite);
  const run = render({ quality: 'still', times: [shot.start] });
  if (failure) await expect(run).rejects.toMatchObject(failure);
  else await run;
  expect(renderFilmCodeFrames).toHaveBeenCalledTimes(2);
  expect(await scratchDirs()).toEqual([]);
});

it('leaves no scratch directory when a layered render is canceled while drawing the still layer', async () => {
  await layeredCodeShot();
  renderFilmCodeFrames.mockImplementation(async ({ entry, frames: requested }) => {
    for (const frame of requested) await writeFile(frame.file, 'frame');
    if (entry === 'overlay.js') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  });
  await expect(render({ quality: 'still', times: [shot.start] })).rejects.toMatchObject({ canceled: true });
  expect(await scratchDirs()).toEqual([]);
});

it.each([
  ['the poster composite fails', false],
  ['the poster encode is canceled', true],
])('leaves no poster scratch directory when %s', async (_name, cancel) => {
  await layeredCodeShot();
  const entry = createBlenderJob(owner, { kind: 'render', shotId, quality });
  compositeFilmStill.mockImplementation(async (_plate, _layers, output) => {
    if (!output) return;
    await writeFile(output, 'poster');
    if (!cancel) throw new Error('poster composite broke');
  });
  encodeBlenderPoster.mockImplementation(async () => { entry.abort.abort(); throw new Error('killed'); });
  await expect(runBlenderShotRender(entry, { owner, shotId, quality })).rejects.toThrow(cancel ? 'Canceled' : 'poster composite broke');
  expect(await scratchDirs()).toEqual([]);
});

// A film bundle from someone else brings its own lists.
it.each([
  ['stills', 'still', (n) => `t${String(n).padStart(9, '0')}.png`, 't000001000.png'],
  ['sheets', 'sheet', (n) => `sheet-${n}-${n}-e1.jpg`, 'sheet-24-25-e1.jpg'],
])('prunes old %s, and never deletes a file that the list names in another folder', async (folder, kind, nameOf, freshName) => {
  const directory = join(blenderRendersDir(owner), shotId, folder);
  await mkdir(directory, { recursive: true });
  const listFile = join(directory, `${folder}.json`);
  const names = Array.from({ length: 24 }, (_, index) => nameOf(index + 100));
  const oldest = names.at(-1);
  const oldFiles = kind === 'still' ? [oldest, oldest.replace('.png', '.thumb.jpg')] : [oldest];
  for (const name of oldFiles) await writeFile(join(directory, name), 'old');
  const outside = join(owner.workspaceDir, 'src', 'keep.json');
  await writeFile(outside, '{}');
  await writeFile(listFile, JSON.stringify([...names, '../../../src/keep.json'].map((file) => ({ file }))));
  const picture = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer();
  runBlenderDriver.mockImplementationOnce(async ({ job }) => {
    if (kind === 'still') await writeFile(join(directory, freshName), picture);
    else for (const frame of job.frames) await writeFile(join(directory, job.framesDir, `frame_${String(frame).padStart(6, '0')}.jpg`), picture);
    return { ok: true, canceled: false, events: {} };
  });
  encodeBlenderSheet.mockImplementation(({ output }) => writeFile(output, 'sheet'));
  compositeFilmStill.mockResolvedValue();

  await render({ quality: kind, ...(kind === 'still' ? { times: [shot.start] } : { sheet: { every: 1 } }) });

  expect(await readFile(outside, 'utf8')).toBe('{}');
  expect(JSON.parse(await readFile(listFile, 'utf8')).map(({ file }) => file)).toEqual([freshName, ...names.slice(0, -1)]);
  const left = await readdir(directory);
  expect(left).toContain(freshName);
  for (const name of oldFiles) expect(left).not.toContain(name);
});

// EEVEE keeps rendering when its shadow pool is full, so the frames exist but lack shadows.
const SHADOW_LINE = 'EEVEE: Shadow buffer full, may result in missing shadows';
const finalRender = async () => {
  const { settings: current } = normalizeBlenderRecord(await owner.readRecord());
  return (await readBlenderRenders(owner, await readBlenderManifest(owner), { settings: current }))[shotId].final;
};

function renderFrames({ log = [], pool = 1024, ok = true, canceled = false } = {}) {
  runBlenderDriver.mockImplementationOnce(async ({ onLog, onEvent }) => {
    onEvent({ event: 'built', shot: shotId, sec: 1, shadowPool: pool });
    for (const line of log) onLog(line);
    await writeFile(join(frames(), frame24), 'frame');
    await writeFile(join(frames(), frame25), 'frame');
    return { ok, canceled, events: {} };
  });
}

it('records a shadow pool overflow on the render and leaves the shot out of date, while a clean log stays current', async () => {
  renderFrames({ log: ['Fra:24 Mem:12M', SHADOW_LINE] });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await render();

  expect(await renderMeta()).toMatchObject({ complete: true, warnings: ['shadow-pool-overflow'], shadowPoolMb: 1024 });
  expect(await finalRender()).toMatchObject({
    complete: true, stale: true, staleReasons: ['shadows'], warnings: ['shadow-pool-overflow'], shadowPoolMb: 1024,
  });
  expect(log).toHaveBeenCalledWith(expect.stringContaining(`⚠️ Blender film shot ${shotId}`));
  log.mockRestore();

  // The re-render starts clean and, with no overflow this time, is current again.
  renderFrames({ log: ['Fra:24 Mem:12M'] });
  await render();
  expect(await renderMeta()).not.toHaveProperty('warnings');
  expect(await finalRender()).toMatchObject({ complete: true, stale: false, staleReasons: [] });
});

it('keeps the warning when the re-render overflows again at the larger pool', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  renderFrames({ log: [SHADOW_LINE], pool: null });
  await render();
  expect(await finalRender()).toMatchObject({ stale: true, shadowPoolMb: null });

  renderFrames({ log: [SHADOW_LINE], pool: 1024 });
  await render();
  expect(await finalRender()).toMatchObject({ stale: true, staleReasons: ['shadows'], shadowPoolMb: 1024 });
  log.mockRestore();
});

it('carries an overflow seen before a cancel into the resumed render', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  renderFrames({ log: [SHADOW_LINE], ok: false, canceled: true });
  await expect(render()).rejects.toMatchObject({ canceled: true });
  expect(await renderMeta()).toMatchObject({ complete: false, warnings: ['shadow-pool-overflow'] });

  renderFrames({ log: [] });
  await render();
  expect(await finalRender()).toMatchObject({ complete: true, stale: true, staleReasons: ['shadows'] });
  log.mockRestore();
});

// A re-render replaces render.json at once but shot.mp4 only when the new video is ready.
const cutOf = async () => planBlenderCut(await readBlenderFilm(owner), quality);
const shotSegment = (plan) => plan.segments.find((segment) => segment.shotId === shotId);
const videoOf = async () => (await readBlenderFilm(owner)).renders[shotId][quality].lastFinished;
const expectLastVideoUsed = async () => {
  const film = await readBlenderFilm(owner);
  const cut = planBlenderCut(film, quality);
  expect(cut).toMatchObject({ missing: [], stale: [shotId] });
  expect(shotSegment(cut).source).toContain('shot.mp4');
  const excerpt = planBlenderWindow(film, { startSec: shot.start, endSec: shot.end });
  expect(shotSegment(excerpt).source).toBe(shotSegment(cut).source);
  expect(() => planBlenderFinal(film)).toThrow(/1 whose last render did not finish/);
};

it('keeps the last finished video in cuts while a re-render runs, fails or is canceled', async () => {
  renderFrames();
  await render();
  const { finishedAt } = await renderMeta();
  expect(shotSegment(await cutOf()).direct).toBe(true);

  await writeSource('support.py', '# a broken import');
  runBlenderDriver.mockImplementationOnce(async () => {
    await expectLastVideoUsed();
    return { ok: false, error: 'no module', events: {} };
  });
  await expect(render()).rejects.toThrow('no module');
  await expectLastVideoUsed();
  renderFrames({ ok: false, canceled: true });
  await expect(render({ force: true })).rejects.toMatchObject({ canceled: true });
  await expectLastVideoUsed();
  expect(await videoOf()).toMatchObject({ width: 1920, height: 1080, fps, frames: 2, finishedAt });

  // A video at another size than the film's is conformed, never stream-copied.
  settings.width = 1280;
  settings.height = 720;
  expect(shotSegment(await cutOf()).direct).toBe(false);

  renderFrames();
  await render();
  expect(await renderMeta()).not.toHaveProperty('lastFinished');
  expect(await cutOf()).toMatchObject({ missing: [], stale: [] });
});

it('describes the new video when a re-render stops after replacing shot.mp4', async () => {
  renderFrames();
  await render();
  const first = await renderMeta();

  settings.width = 1280;
  settings.height = 720;
  renderFrames();
  encodeBlenderShot.mockImplementationOnce(async ({ output }) => writeFile(output, 'a second, longer encoded shot'));
  const entry = createBlenderJob(owner, { kind: 'render', shotId, quality });
  encodeBlenderPoster.mockImplementationOnce(async () => { entry.abort.abort(); throw new Error('killed'); });
  await expect(runBlenderShotRender(entry, { owner, shotId, quality })).rejects.toMatchObject({ canceled: true });

  const replaced = await videoOf();
  expect(replaced).toMatchObject({ width: 1280, height: 720 });
  expect(replaced.finishedAt).not.toBe(first.finishedAt);

  // The next attempt carries that over, not the video that is gone.
  settings.width = 640;
  settings.height = 360;
  renderFrames({ ok: false });
  await expect(render()).rejects.toThrow();
  expect(await videoOf()).toEqual(replaced);
});

it.each([
  ['never finished a render', async () => {}],
  ['has a record from before lastFinished was kept', async () => {
    await writeFile(join(frames(), '..', 'shot.mp4'), 'an older video');
  }],
])('leaves a shot that %s black in a cut and refused in an excerpt', async (_name, arrange) => {
  await leaveInterruptedFrame();
  await arrange();
  renderFrames({ ok: false });
  await expect(render()).rejects.toThrow();
  const film = await readBlenderFilm(owner);
  expect(planBlenderCut(film, quality)).toMatchObject({ missing: [shotId], stale: [] });
  expect(() => planBlenderWindow(film, { startSec: shot.start, endSec: shot.end })).toThrow(/no video/);
});

// The job list is lost at a restart; the log is what is left to say why a render failed.
const jobLog = async (options) => {
  const entry = createBlenderJob(owner, { kind: 'render', shotId, quality });
  const error = await runBlenderShotRender(entry, { owner, shotId, quality, ...options }).then(() => null, (failure) => failure);
  return { error, lines: (await readFile(join(blenderRendersDir(owner), entry.job.logFile), 'utf8')).trim().split('\n') };
};

it.each([
  ['a code shot throws', 'the shot has no hero', async () => {
    await layeredCodeShot();
    renderFilmCodeFrames.mockRejectedValue(new Error('the shot has no hero'));
  }],
  ['a code layer cannot be composited', 'the layer is damaged', async () => {
    await layeredCodeShot();
    shot.handles = { in: 1 / fps, out: 0 };
    await saveManifest();
    compositeFilmStill.mockRejectedValue(new Error('the layer is damaged'));
  }],
  ['frames are missing', 'The shot finished, but 2 of 2 frames are missing', async () => {
    runBlenderDriver.mockResolvedValue({ ok: true, canceled: false, events: {} });
  }],
  ['the video cannot be encoded', 'the disk is full', async () => {
    renderFrames();
    encodeBlenderShot.mockRejectedValue(new Error('the disk is full'));
  }],
])('ends the log with the reason when %s', async (_name, reason, arrange) => {
  await arrange();
  const { error, lines } = await jobLog();
  expect(error.message).toBe(reason);
  expect(lines.at(-1)).toBe(`PortOS: ${reason}`);
});

it('logs the traceback and then the reason of a failed Blender run, and no error for a canceled one', async () => {
  runBlenderDriver.mockResolvedValueOnce({ ok: false, canceled: false, error: 'NameError: hero', traceback: 'Traceback (most recent call last):\n  shot.py, line 3', events: {} });
  expect((await jobLog()).lines.slice(1)).toEqual(['Traceback (most recent call last):', '  shot.py, line 3', 'PortOS: NameError: hero']);

  runBlenderDriver.mockResolvedValueOnce({ ok: false, canceled: true, events: {} });
  const canceled = await jobLog();
  expect(canceled.error).toMatchObject({ canceled: true });
  expect(canceled.lines).toEqual([expect.stringMatching(/^PortOS: final of shot shot-a/)]);
});
