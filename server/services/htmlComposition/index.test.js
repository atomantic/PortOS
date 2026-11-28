import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { findFfmpeg, probeVideoDuration, probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { loadHistory } from '../videoGen/history.js';
import { videoGenEvents } from '../videoGen/events.js';
import { renderComposition, cancel } from './index.js';
import { installMotionKit } from './motionKit.js';
import { _cleanupTestBrowser, _createTestArtifactsRoot, _waitForTestChrome, _testChromeCaptureArgs } from './testBrowserCleanup.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';

vi.mock('./encode.js', async importOriginal => {
  const actual = await importOriginal();
  const { _withTestCaptureDiagnostics } = await import('./testBrowserCleanup.js');
  const encode = async (page, contract, ...args) => {
    let capture = 0;
    const observed = contract.motionBlur === 4 ? { ...page, send: async (method, ...params) => {
      const result = await page.send(method, ...params);
      if (method === 'Page.captureScreenshot') {
        if (capture >= 24 && capture < 28) motionBlurCaptures.push(Buffer.from(result.data, 'base64'));
        capture++;
      }
      return result;
    } } : page;
    return actual.encodeComposition(observed, contract, ...args);
  };
  return { ...actual, encodeComposition: _withTestCaptureDiagnostics(encode, { getTestSignal: () => testSignal }) };
});

let testSignal;
let motionBlurCaptures;
beforeEach(({ signal }) => { testSignal = signal; motionBlurCaptures = []; });

let endpoint;
vi.mock('../browserService.js', () => ({ cdpRequest: path => fetch(`${endpoint}${path}`) }));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-html-composition-'),
}));

vi.mock('../apps.js', () => ({
  getAppById: async id => id === 'example' ? { id, repoPath: join(PATHS.data, 'fixture-repo') } : null,
}));

const chrome = resolveTestChrome();
const ffmpeg = await findFfmpeg();
let proc;
let browser;
let artifacts;
let browserSession;
const detachedChromeProcessGroupId = () => process.platform === 'win32' ? undefined : proc?.pid;

// The delayed paint is intentional test input: a screenshot before the seek
// promise settles MUST see the previous position, even on a fast machine.
const fixture = (extra = '', contract = '') => `<!doctype html><html><head>
<link rel="icon" href="/pixel.svg"><style>body { margin: 0; background: white; } #block { position:absolute; top:100px; width:40px; height:40px; background:rgb(255,0,0); }</style>
</head><body><div id="block"></div><script>
globalThis.portosComposition = { durationSec:1, fps:12, width:1280, height:720,
  async seek(t) { await new Promise(resolve => setTimeout(resolve, 150)); document.getElementById('block').style.left = (40 + t * 480) + 'px'; }, ${contract} };
${extra}</script></body></html>`;

async function composition(html = fixture(), directory = `compositions/${randomUUID()}`) {
  await mkdir(join(PATHS.data, directory), { recursive: true });
  await writeFile(join(PATHS.data, directory, 'index.html'), html);
  await writeFile(join(PATHS.data, directory, 'pixel.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return { directory, jobId: randomUUID() };
}

const captureAvailable = browserSuiteCanRun('HTML composition capture', { Chrome: chrome, ffmpeg });

describe.skipIf(!captureAvailable)('HTML composition with real Chrome and ffmpeg', () => {
  beforeAll(async () => {
    const profile = join(PATHS.data, 'chrome-test-profile');
    proc = spawn(chrome, _testChromeCaptureArgs(profile), { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
    const ws = await _waitForTestChrome(proc);
    endpoint = new URL(ws).origin.replace('ws:', 'http:');
    artifacts = _createTestArtifactsRoot();
    browser = await chromium.connectOverCDP(endpoint, { artifactsDir: artifacts.path });
    browserSession = await browser.newBrowserCDPSession();
  }, 30000);

  beforeEach(async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await mkdir(PATHS.videoThumbnails, { recursive: true });
  });

  // Each render writes its composition dir, MP4 and thumbnail under the data
  // root; dropping them per test keeps the run root's peak size (and what a
  // killed run strands) small (#9113). The Chrome profile must survive.
  afterEach(async () => {
    await rm(join(PATHS.data, 'compositions'), { recursive: true, force: true });
    // Empty (not remove) the output dirs: later tests readdir them.
    for (const dir of [PATHS.videos, PATHS.videoThumbnails]) {
      for (const name of await readdir(dir).catch(() => [])) await rm(join(dir, name), { recursive: true, force: true });
    }
  });

  afterAll(() => _cleanupTestBrowser({ browser, proc, artifacts, cleanup: cleanupTempDataRoots, detachedProcessGroupId: detachedChromeProcessGroupId() }), 25000);

  it('awaits every seek, encodes exactly 12 frames, disposes its private target and registers a thumbnail', async () => {
    const input = await composition(fixture("if (globalThis.__portosTextProbe) throw new Error('unexpected text probe');"));
    const before = await browserSession.send('Target.getTargets');
    const observed = [];
    const onProgress = event => {
      if (event.generationId !== input.jobId) return;
      observed.push(browserSession.send('Target.getTargets'));
    };
    videoGenEvents.on('progress', onProgress);
    let result;
    try { result = await renderComposition(input); } finally { videoGenEvents.off('progress', onProgress); }
    const output = join(PATHS.videos, result.filename);
    const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 40 * 1024 * 1024 });
    const frameBytes = 1280 * 720 * 3;
    expect(pixels.length / frameBytes).toBe(12);
    // Frame six is t=.5: block left=280, not the preceding seek's 240.
    const redAt = x => pixels.subarray(6 * frameBytes + (110 * 1280 + x) * 3, 6 * frameBytes + (110 * 1280 + x) * 3 + 3);
    expect(redAt(290)[0]).toBeGreaterThan(220);
    expect(redAt(290)[1]).toBeLessThan(30);
    expect(redAt(250)[1]).toBeGreaterThan(220);
    // Chrome creates its own browser_ui/component-extension targets in the
    // default context asynchronously. Pin OUR context plus visible pages,
    // rather than requiring the browser's unrelated internal targets to freeze.
    const extraTargets = (await Promise.all(observed)).flatMap(snapshot => snapshot.targetInfos).filter(info => info.url === 'https://composition.invalid/index.html');
    expect(extraTargets.length).toBeGreaterThan(0);
    // This suite owns a headless browser: its compositor needs a page target,
    // while headed managed browsers continue using a hidden target.
    expect(extraTargets.every(info => info.type === 'page')).toBe(true);
    const renderContexts = new Set(extraTargets.map(info => info.browserContextId));
    expect(before.targetInfos.every(info => !renderContexts.has(info.browserContextId))).toBe(true);
    const after = await browserSession.send('Target.getTargets');
    expect(after.targetInfos.some(info => renderContexts.has(info.browserContextId))).toBe(false);
    expect(after.targetInfos.filter(info => info.type === 'page').map(info => info.targetId).sort()).toEqual(before.targetInfos.filter(info => info.type === 'page').map(info => info.targetId).sort());
    expect(await loadHistory()).toContainEqual(expect.objectContaining({ id: input.jobId, numFrames: 12, thumbnail: result.thumbnail, modelId: 'html-composition' }));
    expect((await readFile(join(PATHS.videoThumbnails, result.thumbnail))).length).toBeGreaterThan(0);
  }, 30000);

  it('renders motionBlur:1 byte-identical to the default, and motionBlur:4 blends subframes into a smoothed leading edge', async () => {
    const baseline = await renderComposition(await composition());
    const explicit = await renderComposition(await composition(fixture('', 'motionBlur:1')));
    expect(await readFile(join(PATHS.videos, explicit.filename))).toEqual(await readFile(join(PATHS.videos, baseline.filename)));

    const blurred = await renderComposition(await composition(fixture('', 'motionBlur:4')));
    // Observe the renderer's actual PNG inputs before blaming tmix: a frozen
    // compositor must name the capture failure instead of a decoded pixel.
    const greens = await Promise.all(motionBlurCaptures.map(async png => {
      const rgb = await sharp(png).extract({ left: 345, top: 110, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
      return rgb[1];
    }));
    expect(greens, 'Browser capture did not paint the requested subframe times (t=0.5..0.5625): check the capture environment clock/compositor').toEqual([255, 255, 255, 0]);
    const output = join(PATHS.videos, blurred.filename);
    expect(await probeVideoStreamInfo(output)).toMatchObject({ fps: 12, frameCount: 12 });
    expect(await probeVideoDuration(output)).toBeCloseTo(1, 1);
    const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 40 * 1024 * 1024 });
    const frameBytes = 1280 * 720 * 3;
    expect(pixels.length / frameBytes).toBe(12); // frame count still durationSec * fps, unaffected by motionBlur
    // Frame six spans t=0.5..0.5625s across 4 subframes. The block's trailing
    // edge (px 345) is only inside the block on the later subframes, so the
    // blended average lands strictly between pure red and pure white.
    const at = x => pixels.subarray(6 * frameBytes + (110 * 1280 + x) * 3, 6 * frameBytes + (110 * 1280 + x) * 3 + 3);
    const blended = at(345);
    expect(blended[1]).toBeGreaterThan(30);
    expect(blended[1]).toBeLessThan(220);
  }, 60000);

  // A 20px square crossing the 1280px frame in three frames (#9077).
  const whip = motionBlur => `<!doctype html><html><head><style>body { margin: 0; background: white; } #block { position:absolute; top:100px; width:20px; height:20px; background:rgb(255,0,0); }</style>
</head><body><div id="block"></div><script>
globalThis.portosComposition = { durationSec:1, fps:12, width:1280, height:720, motionBlur:${motionBlur},
  seek(t) { document.getElementById('block').style.left = Math.round(t * 5120) + 'px'; } };
</script></body></html>`;
  const frameRow = (filename, frame) => {
    const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', join(PATHS.videos, filename), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 40 * 1024 * 1024 });
    const frameBytes = 1280 * 720 * 3;
    return x => pixels[frame * frameBytes + (110 * 1280 + x) * 3 + 1]; // green: 255 on white, low on red
  };

  it('streaks a whip continuously with an auto shutter where integer motionBlur leaves separated copies', async () => {
    // Frame one (t=1/12) centres the square at x≈427. Integer 4 samples
    // t..t+3/48 → copies at 427/533/640/747 with white gaps between them.
    const stepped = await renderComposition(await composition(whip(4)));
    const steppedGreen = frameRow(stepped.filename, 1);
    const steppedProfile = Array.from({ length: 300 }, (_, i) => steppedGreen(445 + i));
    expect(Math.max(...steppedProfile)).toBeGreaterThan(252);
    expect(Math.min(...steppedProfile)).toBeLessThan(200);
    // A full shutter centred on the frame spans x≈213..640: an unbroken streak.
    const streaked = await renderComposition(await composition(whip("{ shutter: 1, samples: 'auto' }")));
    const streakGreen = frameRow(streaked.filename, 1);
    const profile = Array.from({ length: 380 }, (_, i) => streakGreen(240 + i));
    // Each pixel sees the square for ~1/20 of the shutter, so the streak is
    // faint but even: no white gap and no brighter copy anywhere along it.
    expect(Math.max(...profile)).toBeLessThan(252);
    expect(Math.max(...profile) - Math.min(...profile)).toBeLessThanOrEqual(4);
    expect(Object.keys(streaked.sampleHistogram).map(Number).some(count => count >= 9)).toBe(true);
  }, 120000);

  it('stops a still composition at one capture per frame with an auto shutter', async () => {
    const html = fixture('', "motionBlur:{ samples: 'auto' }").replace("(40 + t * 480) + 'px'", "'40px'");
    const result = await renderComposition(await composition(html));
    expect(result.sampleHistogram).toEqual({ 1: 12 });
  }, 60000);

  it('applies a render-time motionBlur choice over a page that declares none, and omitting it keeps the page value (#9080)', async () => {
    const still = contract => fixture('', contract).replace("(40 + t * 480) + 'px'", "'40px'");
    const film = await renderComposition({ ...(await composition(still())), motionBlur: 'film' });
    expect(film.sampleHistogram).toEqual({ 1: 12 });
    const kept = await renderComposition(await composition(still('motionBlur:1')));
    expect(kept.sampleHistogram).toBeUndefined();
  }, 60000);

  it('renders a revised legacy launch composition and uses its declared poster beat', async () => {
    const html = `<!doctype html><html><body><script>
      globalThis.portosComposition = { durationSec:15, fps:12, width:1280, height:720,
        async seek(t) { document.body.style.background = t >= 10 ? 'rgb(255,0,0)' : 'rgb(0,0,255)'; }
      };</script></body></html>`;
    const runId = randomUUID();
    const input = await composition(html, `launch-videos/example/${runId}/composition`);
    await writeFile(join(PATHS.data, input.directory, 'plan.md'), 'A fictional product demonstration.');
    await writeFile(join(PATHS.data, input.directory, 'caption.txt'), 'Make a clear plan.');
    await writeFile(join(PATHS.data, input.directory, 'storyboard.json'), JSON.stringify({
      posterSec: 11, scenes: [{ durationSec: 15, lines: [] }],
    }));
    const result = await renderComposition({ ...input, launchVideo: { targetDurationSec: 15, appId: 'example', runId, sourceVideoId: 'parent-take' } });
    const runRoot = join(PATHS.data, 'launch-videos', 'example', runId);
    expect(await readdir(runRoot)).toEqual(expect.arrayContaining(['composition', 'plan.md', 'storyboard.json', 'caption.txt', 'video.mp4', 'poster.jpg']));
    expect(await readFile(join(runRoot, 'video.mp4'))).toEqual(await readFile(join(PATHS.videos, result.filename)));
    expect(await loadHistory()).toContainEqual(expect.objectContaining({ id: input.jobId, appId: 'example', launchVideo: { appId: 'example', runId, sourceVideoId: 'parent-take', musicTrack: null, synthesizeMusic: false, caption: 'Make a clear plan.', posterSec: 11, scenes: [{}] } }));
    const pixel = execFileSync(ffmpeg, ['-v', 'error', '-i', join(PATHS.videoThumbnails, result.thumbnail),
      '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    expect(pixel[0]).toBeGreaterThan(220);
    expect(pixel[2]).toBeLessThan(30);
    // Exclusive delivery cannot replace an earlier successful run on retry.
    const retryId = randomUUID();
    await expect(renderComposition({ ...input, jobId: retryId, launchVideo: { targetDurationSec: 15, appId: 'example', runId, sourceVideoId: 'parent-take' } })).rejects.toThrow(/EEXIST/);
    expect(await readFile(join(runRoot, 'video.mp4'))).toEqual(await readFile(join(PATHS.videos, result.filename)));
    expect((await readdir(PATHS.videos)).some(name => name.includes(retryId))).toBe(false);
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: retryId }));
    // One capture (180 frames) plus a refused, capture-free retry: about a
    // third of the three-format test's budget below, which renders three
    // 180-frame targets from one timeline.
  }, 40000);

  it('renders one launch timeline in three declared formats, each reframed by layout, as one take', async () => {
    // layout() recolors the frame per orientation, so each poster proves the
    // hook ran at that format's size before its seeks were captured.
    const html = `<!doctype html><html><body style="margin:0">
      <canvas id="caption" width="480" height="100" style="position:absolute;left:300px"></canvas><script>
      const caption = document.getElementById('caption');
      const ctx = caption.getContext('2d');
      let fill = 'rgb(0,0,0)';
      globalThis.portosComposition = { durationSec:15, fps:12, width:1920, height:1080,
        formats: ['1920x1080', '1080x1920', '1080x1080'],
        async layout({ width, height }) {
          if (innerWidth !== width || innerHeight !== height) throw new Error('layout ran before the viewport resized');
          caption.style.top = width < height ? '1500px' : '300px';
          fill = width === height ? 'rgb(0,0,255)' : width < height ? 'rgb(0,255,0)' : 'rgb(255,0,0)';
        },
        async seek(t) {
          document.body.style.background = fill;
          ctx.clearRect(0, 0, 480, 100);
          ctx.font = '64px sans-serif';
          ctx.fillStyle = 'white';
          ctx.fillText('Make a plan', 5, 75);
        },
      };</script></body></html>`;
    const runId = randomUUID();
    const input = await composition(html, `launch-videos/example/${runId}/composition`);
    await writeFile(join(PATHS.data, input.directory, 'plan.md'), '## Style sheet\nA fictional product demonstration.');
    await writeFile(join(PATHS.data, input.directory, 'caption.txt'), 'Make a clear plan.');
    await mkdir(join(PATHS.data, 'fixture-repo'), { recursive: true });
    await writeFile(join(PATHS.data, 'fixture-repo', 'view.js'), 'Example view.');
    await writeFile(join(PATHS.data, input.directory, 'storyboard.json'), JSON.stringify({ posterSec: 5, scenes: [{
      kind: 'brand', evidence: ['view.js'], durationSec: 15, lines: [{ text: 'Make a plan', wordCount: 3, holdSec: 15 }],
    }] }));
    const launchVideo = { targetDurationSec: 15, appId: 'example', runId };
    const runRoot = join(PATHS.data, 'launch-videos', 'example', runId);

    // A proof checks one framing at a time: vertical gets phone-width 240px tiles.
    const proof = await renderComposition({ ...input, launchVideo, proof: { everySec: 5, format: 'vertical' } });
    expect(proof.proof).toMatchObject({ format: 'vertical', width: 1080, height: 1920, columns: 3, times: [0, 5, 10] });
    expect(proof.proof.text.findings).toContainEqual({
      kind: 'margin', severity: 'warning', texts: ['Make a plan'], times: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75], scene: 1, line: 1,
    });
    expect((await readFile(join(PATHS.data, proof.proof.file))).readUInt32BE(16)).toBe(3 * 240 + 2 * 4);

    // Requested out of order; rendered and delivered in the canonical order.
    const jobId = randomUUID();
    const result = await renderComposition({ ...input, jobId, launchVideo, formats: ['square', 'landscape', 'vertical'] });
    const expected = [['landscape', 1920, 1080, [255, 0, 0]], ['vertical', 1080, 1920, [0, 255, 0]], ['square', 1080, 1080, [0, 0, 255]]];
    expect(result.videos.map(video => video.format)).toEqual(expected.map(([format]) => format));
    expect(result).toMatchObject({ generationId: jobId, id: `${jobId}-landscape`, appId: 'example', filename: `composition-${jobId}-landscape.mp4` });
    const history = await loadHistory();
    for (const [format, width, height, rgb] of expected) {
      const video = result.videos.find(item => item.format === format);
      expect(video).toMatchObject({ id: `${jobId}-${format}`, filename: `composition-${jobId}-${format}.mp4`, thumbnail: `${jobId}-${format}.jpg` });
      // Same timeline: every format carries all 180 frames of the 15s storyboard.
      expect(await probeVideoStreamInfo(join(PATHS.videos, video.filename))).toMatchObject({ width, height, frameCount: 180 });
      expect(await readFile(join(runRoot, `video-${format}.mp4`))).toEqual(await readFile(join(PATHS.videos, video.filename)));
      const poster = join(runRoot, `poster-${format}.jpg`);
      const { data, info } = await sharp(poster).extract({ left: 300, top: format === 'vertical' ? 1500 : 300, width: 480, height: 100 })
        .raw().toBuffer({ resolveWithObject: true });
      // Text must still paint in every format after the preceding audit hid it.
      expect(data.some((value, i) => i % info.channels === 0 && value > 240 && data[i + 1] > 240 && data[i + 2] > 240)).toBe(true);
      const pixel = execFileSync(ffmpeg, ['-v', 'error', '-i', poster, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
      rgb.forEach((value, channel) => expect(Math.abs(pixel[channel] - value)).toBeLessThan(40));
      expect(history).toContainEqual(expect.objectContaining({ id: video.id, width, height, durationSec: 15, numFrames: 180,
        launchVideo: expect.objectContaining({ appId: 'example', runId, caption: 'Make a clear plan.',
          scenes: [{ kind: 'brand', evidence: ['view.js'] }] }) }));
    }
    // The storyboard, plan and caption are delivered once for the whole run.
    expect((await readdir(runRoot)).sort()).toEqual(['caption.txt', 'composition', 'plan.md', 'poster-landscape.jpg', 'poster-square.jpg',
      'poster-vertical.jpg', 'proofs', 'storyboard.json', 'video-landscape.mp4', 'video-square.mp4', 'video-vertical.mp4']);
    expect(history.filter(item => item.launchVideo?.runId === runId)).toHaveLength(3);
  }, 120000);

  it('reports a short rendered hold and a swap collision in proof, then discards the failed final', async () => {
    const html = `<!doctype html><html><head><style>
      body { background:#141414; color:white }
      div { position:absolute; left:320px; top:250px; font:64px sans-serif }
      #next { left:365px }
      </style></head><body><canvas id="title" width="420" height="105" style="position:absolute;left:320px;top:245px"></canvas><div id="old">Old view</div><div id="next">New view</div><script>
      const title = document.getElementById('title');
      const ctx = title.getContext('2d');
      ctx.font = '64px sans-serif';
      ctx.fillStyle = 'white';
      const old = document.getElementById('old');
      const next = document.getElementById('next');
      globalThis.portosComposition = { durationSec:15, fps:12, width:1280, height:720,
        async seek(t) {
          ctx.clearRect(0, 0, 420, 105);
          ctx.fillText('Make a plan', 5, 80);
          title.style.opacity = t >= 3 && t < 3.5 ? '1' : '0';
          old.hidden = next.hidden = t < 6 || t >= 6.25;
        },
      };</script></body></html>`;
    const runId = randomUUID();
    const runRoot = join(PATHS.data, 'launch-videos', 'example', runId);
    const input = await composition(html, `launch-videos/example/${runId}/composition`);
    await writeFile(join(PATHS.data, input.directory, 'plan.md'), '## Style sheet\nA fictional product demonstration.');
    await writeFile(join(PATHS.data, input.directory, 'caption.txt'), 'Make a clear plan.');
    await writeFile(join(PATHS.data, input.directory, 'storyboard.json'), JSON.stringify({ posterSec: 3, scenes: [
      { kind: 'type', durationSec: 3, lines: [] }, { kind: 'brand', durationSec: 12, lines: [{ text: 'Make a plan', wordCount: 3, holdSec: 2 }] },
    ] }));
    const launchVideo = { targetDurationSec: 15, appId: 'example', runId };
    const result = await renderComposition({ ...input, launchVideo, proof: { everySec: 3 } });
    expect(result.proof.text.findings).toEqual([
      { kind: 'hold', severity: 'error', texts: ['Make a plan'], times: [3], scene: 2, line: 1 },
      { kind: 'overlap', severity: 'error', texts: ['Old view', 'New view'], times: [6], scene: 2, line: null },
    ]);
    expect((await readFile(join(PATHS.data, result.proof.file))).length).toBeGreaterThan(0);

    const jobId = randomUUID();
    const failure = await renderComposition({ ...input, jobId, launchVideo }).catch(error => error);
    expect(failure.message).toMatch(/hold: scene 2 line 1 visible 0\.50s of 2\.00s at 3s/);
    expect(failure.message).toContain('overlap: scene 2 at 6s');
    expect(failure.message).not.toMatch(/Old view|New view/);
    expect((await readdir(runRoot)).sort()).toEqual(['composition', 'proofs']);
    expect(await readdir(PATHS.videos)).not.toContain(`composition-${jobId}.mp4`);
    expect(await readdir(PATHS.videoThumbnails)).not.toContain(`${jobId}.jpg`);
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: jobId }));
  }, 60000);

  it('labels launch cut tiles and rejects a proof whose frames change when revisited', async () => {
    const html = paint => `<!doctype html><html><body><script>
      let seeks = 0;
      globalThis.portosComposition = { durationSec:20, fps:24, width:1280, height:720,
        seek(t) { document.body.style.background = 'rgb(' + (${paint}) + ',0,0)'; },
      };</script></body></html>`;
    const runId = randomUUID();
    const input = await composition(html('Math.round(t * 10)'), `launch-videos/example/${runId}/composition`);
    const directory = join(PATHS.data, input.directory);
    await writeFile(join(directory, 'plan.md'), '## Style sheet\nA fictional product demonstration.');
    await writeFile(join(directory, 'caption.txt'), 'Make a clear plan.');
    await writeFile(join(directory, 'storyboard.json'), JSON.stringify({
      posterSec: 2.51, scenes: ['type', 'type', 'brand'].map((kind, index) => ({ kind, durationSec: index === 2 ? 10 : 5, lines: [] })),
    }));
    const request = { ...input, launchVideo: { targetDurationSec: 20, appId: 'example', runId }, proof: { everySec: 5 } };
    const { proof } = await renderComposition(request);
    expect(proof.boundaries).toEqual([5, 10]);
    expect(proof.boundaryTiles.map(i => proof.times[i] * 24)).toEqual([119, 123, 129, 239, 243, 249]);
    expect(proof.times).toContain(2.5);

    await writeFile(join(directory, 'index.html'), html('++seeks * 12'));
    const jobId = randomUUID();
    await expect(renderComposition({ ...request, jobId })).rejects.toThrow(
      'seek(t) is not deterministic: frame at 10.375s differs when revisited');
    expect(await readdir(join(directory, '..', 'proofs'))).toEqual([`contact-${input.jobId}.png`]);
  }, 30000);

  it('refuses a format the composition did not declare, before writing any output', async () => {
    const input = await composition();
    await expect(renderComposition({ ...input, formats: ['landscape', 'vertical'] })).rejects.toThrow('portosComposition.formats must include 1920x1080 to render landscape');
    await expect(renderComposition({ ...input, jobId: randomUUID(), proof: { format: 'square' } })).rejects.toThrow('1080x1080');
    expect((await readdir(PATHS.videos).catch(() => [])).some(name => name.includes(input.jobId))).toBe(false);
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: expect.stringContaining(input.jobId) }));
  });

  it('proofs a motion-kit launch composition as a contact sheet, then renders its synthesized cues', async () => {
    const html = `<!doctype html><html><body><script src="portos-motion.js"></script><script>
      const { spring, beats, renderCues } = globalThis.PortosMotion;
      const grid = beats(120);
      globalThis.portosComposition = { durationSec:15, fps:12, width:1280, height:720,
        async seek(t) { document.body.style.background = \`rgb(\${Math.round(255 * spring(t - 10))},0,0)\`; },
        async renderAudio({ sampleRate, durationSec }) {
          return renderCues({ sampleRate, durationSec, cues: grid.list(durationSec).map(t => ({ t, type: 'click' })) });
        },
      };</script></body></html>`;
    const runId = randomUUID();
    const input = await composition(html, `launch-videos/example/${runId}/composition`);
    await installMotionKit(join(PATHS.data, input.directory));
    await writeFile(join(PATHS.data, input.directory, 'plan.md'), '## Style sheet\nA fictional product demonstration.');
    await writeFile(join(PATHS.data, input.directory, 'caption.txt'), 'Make a clear plan.');
    await writeFile(join(PATHS.data, input.directory, 'storyboard.json'), JSON.stringify({ posterSec: 11, scenes: [{ kind: 'brand', durationSec: 15, lines: [] }] }));
    const launchVideo = { targetDurationSec: 15, appId: 'example', runId };
    const runRoot = join(PATHS.data, 'launch-videos', 'example', runId);
    await expect(renderComposition({ ...input, launchVideo, synthesizeMusic: true, proof: { everySec: 1 } })).rejects
      .toMatchObject({ context: { details: [expect.objectContaining({ message: expect.stringContaining('A proof is silent') })] } });
    const proof = await renderComposition({ ...input, launchVideo, proof: { everySec: 1 } });
    expect(proof.proof).toMatchObject({ file: `launch-videos/example/${runId}/proofs/contact-${input.jobId}.png`, url: `/data/launch-videos/example/${runId}/proofs/contact-${input.jobId}.png`, columns: 6, width: 1280, height: 720, text: { findings: [] } });
    expect(proof.proof.times).toEqual(Array.from({ length: 15 }, (_, n) => n));
    const png = await readFile(join(PATHS.data, proof.proof.file));
    // IHDR: six phone-width (360px) tiles with 4px gutters, three rows of ~16:9 tiles.
    expect(png.readUInt32BE(16)).toBe(6 * 360 + 5 * 4);
    expect((png.readUInt32BE(20) - 2 * 4) / 3).toBeCloseTo(360 * 9 / 16, -1);
    // A proof is a review pass: nothing is delivered or registered.
    expect(await readdir(runRoot)).toEqual(expect.arrayContaining(['composition', 'proofs']));
    expect(await readdir(runRoot)).not.toContain('video.mp4');
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: input.jobId }));
    const result = await renderComposition({ ...input, jobId: randomUUID(), launchVideo, synthesizeMusic: true });
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', join(PATHS.videos, result.filename), '-vn', '-f', 'f32le', '-ac', '1', '-ar', '24000', '-'], { maxBuffer: 8 * 1024 * 1024 });
    const peak = (from, to) => Math.max(...Array.from({ length: (to - from) * 24 }, (_, n) => Math.abs(pcm.readFloatLE((from * 24 + n) * 4))));
    // Clicks land on the 120 BPM grid (every 500ms) and decay well before the next beat.
    expect(peak(0, 20)).toBeGreaterThan(0.1);
    expect(peak(200, 450)).toBeLessThan(0.02);
    expect(peak(500, 520)).toBeGreaterThan(0.1);
  }, 90000);

  it('refuses a remote request by its full URL and removes partial artifacts', async () => {
    const url = 'https://example.com/forbidden.png';
    const input = await composition(fixture(`new Image().src = '${url}';`));
    await expect(renderComposition(input)).rejects.toThrow(url);
    expect((await readdir(PATHS.videos)).some(name => name.includes(input.jobId))).toBe(false);
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: input.jobId }));
  });

  it('muxes agent-composed PCM without a music engine and refuses missing or invalid scores', async () => {
    const input = await composition(fixture('', `renderAudio: async ({ sampleRate, durationSec }) =>
      Array.from({ length: Math.round(sampleRate * durationSec) }, (_, n) => 0.2 * Math.sin(2 * Math.PI * 440 * n / sampleRate)),`));
    const result = await renderComposition({ ...input, synthesizeMusic: true });
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', join(PATHS.videos, result.filename), '-vn', '-f', 'f32le', '-ac', '1', '-ar', '24000', '-']);
    expect(pcm.length).toBeGreaterThanOrEqual(24000 * 4);
    expect(Array.from({ length: 1000 }, (_, n) => Math.abs(pcm.readFloatLE(n * 4))).some(value => value > 0.05)).toBe(true);
    await expect(renderComposition({ ...await composition(), synthesizeMusic: true })).rejects.toThrow('renderAudio is required');
    await expect(renderComposition({ ...await composition(fixture('', 'renderAudio: async () => Array(24000).fill(2),')), synthesizeMusic: true })).rejects.toThrow('finite mono PCM');
  }, 30000);

  it.each(['musicTrack', 'audioUpload'])('loops and trims %s to the video with a half-second tail fade', async source => {
    const root = source === 'musicTrack' ? PATHS.music : PATHS.uploads;
    await mkdir(root, { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-y', join(root, 'example.wav')]);
    const result = await renderComposition({ ...await composition(), [source]: 'example.wav' });
    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', join(PATHS.videos, result.filename), '-vn', '-f', 'f32le', '-ac', '1', '-ar', '48000', '-']);
    expect(pcm.length / 4 / 48000).toBeGreaterThanOrEqual(1);
    expect(pcm.length / 4 / 48000).toBeLessThan(1.05); // AAC packet padding
    const rms = (start, end) => {
      let sum = 0;
      for (let n = start; n < end; n++) sum += pcm.readFloatLE(n * 4) ** 2;
      return Math.sqrt(sum / (end - start));
    };
    expect(rms(5000, 10000)).toBeGreaterThan(0.01);
    expect(rms(45000, 47500)).toBeLessThan(rms(5000, 10000) * 0.2);
  }, 30000);

  it.each([
    ["new WebSocket('wss://example.com/socket')", 'wss://example.com/socket'],
    ['new RTCPeerConnection()', 'RTCPeerConnection'],
    ["try { new Worker('/worker.js'); } catch {}", '/worker.js'],
  ])('refuses non-HTTP escape paths: %s', async (script, error) => {
    await expect(renderComposition(await composition(fixture(script)))).rejects.toThrow(error);
  });

  it.each([
    ['durationSec', 'durationSec:0'], ['fps', 'fps:12.5'], ['width', 'width:123'],
    ['durationSec', 'durationSec:1.01'], ['seek', 'seek:null'],
    ['motionBlur', 'motionBlur:0'], ['motionBlur', 'motionBlur:5'], ['motionBlur', 'motionBlur:2.5'],
    ['motionBlur', 'motionBlur:{shutter:2}'], ['motionBlur', 'motionBlur:{samples:200}'], ['motionBlur', "motionBlur:{samples:'auto',frames:4}"],
  ])('names the invalid %s before capture', async (field, contract) => {
    const input = await composition(fixture('', contract));
    await expect(renderComposition(input)).rejects.toThrow(field);
  });

  it('cancels during capture and deletes partial video without publishing history', async () => {
    const input = await composition();
    const onProgress = event => { if (event.generationId === input.jobId) expect(cancel(input.jobId)).toBe(true); };
    videoGenEvents.on('progress', onProgress);
    try { await expect(renderComposition(input)).rejects.toThrow(/cancel/i); }
    finally { videoGenEvents.off('progress', onProgress); }
    expect((await readdir(PATHS.videos)).some(name => name.includes(input.jobId))).toBe(false);
    expect(await loadHistory()).not.toContainEqual(expect.objectContaining({ id: input.jobId }));
  });

  it('rejects symlinked assets and directory traversal before opening a target', async () => {
    const input = await composition();
    await symlink(join(PATHS.data, 'video-history.json'), join(PATHS.data, input.directory, 'outside.json'));
    await expect(renderComposition(input)).rejects.toThrow(/symlink/);
    await expect(renderComposition({ ...input, directory: '../outside' })).rejects.toThrow(/Validation/);
  });

  it('settles and removes partial output after the browser target disappears', async () => {
    const input = await composition();
    let closed;
    const onProgress = event => {
      if (event.generationId !== input.jobId || closed) return;
      closed = browserSession.send('Target.getTargets').then(({ targetInfos }) => {
        const target = targetInfos.find(info => info.url === 'https://composition.invalid/index.html');
        return browserSession.send('Target.closeTarget', { targetId: target.targetId });
      });
    };
    videoGenEvents.on('progress', onProgress);
    try { await expect(renderComposition(input)).rejects.toThrow(/closed|target|session|context/i); }
    finally { videoGenEvents.off('progress', onProgress); await closed; }
    expect((await readdir(PATHS.videos)).some(name => name.includes(input.jobId))).toBe(false);
  });
});
