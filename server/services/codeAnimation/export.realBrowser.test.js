// Real-browser acceptance for the frame-exact Code Animation export (#9083):
// the staged document runs in real Chrome, renderComposition encodes it with
// real ffmpeg, and the MP4 is compared to direct renderFrame(t) screenshots.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, ownTestBodies } from '../../lib/mockPathsDataRoot.js';
import { findFfmpeg, findFfprobe } from '../../lib/ffmpeg.js';
import { _cleanupTestBrowser, _createTestArtifactsRoot, _waitForTestChrome } from '../htmlComposition/testBrowserCleanup.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';

const state = vi.hoisted(() => ({ html: '' }));
let endpoint;
vi.mock('../browserService.js', async importOriginal => ({
  ...await importOriginal(),
  cdpRequest: path => fetch(`${endpoint}${path}`),
}));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-code-animation-export-'),
}));
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-code-animation-export-'),
}));
vi.mock('./jobStore.js', () => ({
  isCodeAnimationJobId: () => true,
  getCodeAnimationJobRecord: async () => ({ id: 'job', status: 'completed', frame: { width: 1280, height: 720, fps: 12, durationSeconds: 1 } }),
  readCodeAnimationHtml: async () => state.html,
}));

vi.mock('../mediaJobQueue/index.js', async importOriginal => ({
  ...await importOriginal(),
  enqueueJob: vi.fn(async ({ params }) => ({ jobId: 'ascii-loop-render', position: 1, status: 'queued', directory: params.directory })),
}));
const { enqueueJob } = await import('../mediaJobQueue/index.js');
const { default: presetRoutes } = await import('../../routes/codeAnimationPresets.js');
const { default: uploadRoutes } = await import('../../routes/uploads.js');
const { loadHistory } = await import('../videoGen/history.js');
const { startCodeAnimationExport } = await import('./export.js');
const { renderComposition } = await import('../htmlComposition/index.js');
const { openComposition } = await import('../htmlComposition/browser.js');
const { PATHS } = await import('../../lib/paths.js');

const chrome = resolveTestChrome();
const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
const canRun = browserSuiteCanRun('Code Animation frame-exact export', { Chrome: chrome, ffmpeg, ffprobe }, { onUnavailable: cleanupTempDataRoots });

const asciiWork = ownTestBodies(it);
const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 12;
const FRAMES = 12;
const FRAME_BYTES = WIDTH * HEIGHT * 3;

// A film whose every frame differs (moving square over a shifting background,
// so a duplicated or skipped frame cannot hide) and whose renderFrame blocks
// the page for ~200ms. The controls overlay sits ON TOP of the canvas: the
// export must hide it, while the reference screenshot below hides it the same way.
const FIXTURE = `<!doctype html><html><head><style>
body { margin: 0; background: #222; } canvas { display: block; }
#controls { position: fixed; left: 0; top: 0; width: 400px; height: 200px; background: rgb(0,255,0); z-index: 2147483647; }
</style></head><body>
<canvas id="film" width="${WIDTH}" height="${HEIGHT}"></canvas>
<div id="controls">controls</div>
<script>
window.ANIMATION_META = { title: 'Acceptance', duration: 1, fps: ${FPS}, width: ${WIDTH}, height: ${HEIGHT} };
window.renderFrame = (t) => {
  const end = performance.now() + 200;
  while (performance.now() < end) { /* slow frame on purpose */ }
  const ctx = document.getElementById('film').getContext('2d');
  ctx.fillStyle = 'hsl(' + Math.round(t * 300) + ', 60%, 30%)';
  ctx.fillRect(0, 0, ${WIDTH}, ${HEIGHT});
  ctx.fillStyle = 'rgb(255,255,255)';
  ctx.fillRect(40 + t * 1000, 300, 120, 120);
};
</script></body></html>`;

// A three-renderer film (#10464): imports three and addons by bare name and
// never writes an import map, so the host's map and the vendored modules are the
// only way it can run. The post stack is the bloom + OutputPass finish the prompt teaches.
const THREE_FIXTURE = `<!doctype html><html><head><style>body { margin: 0; background: #000; }</style></head><body>
<canvas id="film" width="${WIDTH}" height="${HEIGHT}"></canvas>
<script type="module">
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
window.ANIMATION_META = { title: 'Three', duration: 1, fps: ${FPS}, width: ${WIDTH}, height: ${HEIGHT} };
const film = document.getElementById('film');
const renderer = new THREE.WebGLRenderer({ canvas: film, antialias: false, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(${WIDTH}, ${HEIGHT}, false);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101820);
const camera = new THREE.PerspectiveCamera(45, ${WIDTH} / ${HEIGHT}, 0.1, 50);
camera.position.set(0, 1, 6);
scene.add(new THREE.HemisphereLight(0xaaccff, 0x222233, 1.2));
const box = new THREE.Mesh(new RoundedBoxGeometry(1.6, 1.6, 1.6, 4, 0.2), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: new THREE.Color(3, 1.6, 0.8), emissiveIntensity: 0.6 }));
scene.add(box);
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new UnrealBloomPass(new THREE.Vector2(${WIDTH}, ${HEIGHT}), 0.6, 0.4, 1.2));
composer.addPass(new OutputPass());
window.renderFrame = (t) => {
  box.rotation.set(t * 3, t * 5, 0);
  box.position.x = Math.sin(t * 4) * 1.5;
  composer.render();
};
</script></body></html>`;

const asciiRequest = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/code-animation/presets', presetRoutes);
  app.use(errorMiddleware);
  return request(app);
};

// A short stripe sample has the gradient and marker the test needs, while the
// preset still exports the full 1280 × 720 canvas and all 96 frames.
const STRIPE_ROWS = 15;
const GLYPH_SIZE = 16;

async function stripeTexture() {
  const width = WIDTH / GLYPH_SIZE;
  const height = STRIPE_ROWS;
  const rgb = Buffer.alloc(width * height * 3);
  // Cyan and orange vertical bands give a known luminance gradient in x.
  for (let x = 0; x < width; x++) {
    const color = x % 16 < 8 ? [36, 235, 224] : [244, 103, 24];
    for (let y = 0; y < height; y++) rgb.set(color, (y * width + x) * 3);
  }
  // One saturated cyan cell lets the test measure a single glyph without
  // clipping it at neighboring cell boundaries.
  rgb.set([0, 255, 255], (5 * width + 1) * 3);
  return sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

const markerCentroid = async (png) => {
  const centeredTop = (HEIGHT - STRIPE_ROWS * GLYPH_SIZE) / 2;
  const { data, info } = await sharp(png).removeAlpha()
    .extract({ left: GLYPH_SIZE, top: centeredTop + 4 * GLYPH_SIZE, width: GLYPH_SIZE, height: 3 * GLYPH_SIZE }).raw().toBuffer({ resolveWithObject: true });
  let weight = 0;
  let x = 0;
  let y = 0;
  for (let index = 0; index < info.width * info.height; index++) {
    const cyan = Math.max(0, data[index * 3 + 1] - data[index * 3] - 200);
    weight += cyan;
    x += cyan * (index % info.width);
    y += cyan * Math.floor(index / info.width);
  }
  return { x: x / weight, y: y / weight };
};

let proc;
let browser;
let artifacts;
const detachedChromeProcessGroupId = () => process.platform === 'win32' ? undefined : proc?.pid;
const decodeRaw = (input, extra = []) => execFileSync(ffmpeg, ['-v', 'error', '-i', input, ...extra, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 80 * 1024 * 1024 });
const meanAbsDiff = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

describe.skipIf(!canRun)('Code Animation frame-exact export with real Chrome and ffmpeg', () => {
  beforeAll(async () => {
    const profile = join(lazyTempDataRoot('portos-code-animation-export-'), 'chrome-test-profile');
    proc = spawn(chrome, ['--headless=new', '--mute-audio', '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
    try {
      const ws = await _waitForTestChrome(proc);
      endpoint = new URL(ws).origin.replace('ws:', 'http:');
      artifacts = _createTestArtifactsRoot();
      browser = await chromium.connectOverCDP(endpoint, { artifactsDir: artifacts.path });
    } catch (error) {
      // Retain the owned handle for afterAll if termination itself fails.
      await _cleanupTestBrowser({ browser, proc, artifacts, cleanup: cleanupTempDataRoots, startupError: error, detachedProcessGroupId: detachedChromeProcessGroupId() });
    }
    // Enclose the existing startup (20s), disconnect (5s) and owned-child
    // termination (10s) budgets without cutting off evidence.
  }, 45000);

  afterAll(async () => {
    try { await asciiWork.drain(); }
    finally { await _cleanupTestBrowser({ browser, proc, artifacts, cleanup: cleanupTempDataRoots, detachedProcessGroupId: detachedChromeProcessGroupId() }); }
  }, 25000);

  it('exports duration × fps unique frames from a slow renderFrame, matching direct screenshots, as BT.709 H.264 with the controls hidden', async () => {
    state.html = FIXTURE;
    const { directory } = await startCodeAnimationExport('11111111-2222-4333-8444-555555555555', {
      // Echo the staged directory back so the real renderer can be pointed at it.
      enqueueJob: async ({ params }) => ({ jobId: 'acceptance', directory: params.directory }),
    });
    expect(directory).toMatch(/^code-animation-exports\//);
    const result = await renderComposition({ directory, jobId: 'acceptance-render' });
    const video = join(PATHS.videos, result.filename);

    const pixels = decodeRaw(video);
    expect(pixels.length / FRAME_BYTES).toBe(FRAMES);
    const frames = Array.from({ length: FRAMES }, (_, i) => pixels.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES));
    expect(new Set(frames.map(frame => createHash('sha256').update(frame).digest('hex'))).size).toBe(FRAMES);

    const streams = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,color_primaries,color_transfer,color_space', '-of', 'json', video]));
    expect(streams.streams[0]).toMatchObject({ codec_name: 'h264', color_primaries: 'bt709', color_transfer: 'bt709', color_space: 'bt709' });

    // Reference: the ORIGINAL page (no shim), renderFrame(t) called directly,
    // with the controls hidden the way the export hides them.
    const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
    try {
      const page = await context.newPage();
      await page.setContent(FIXTURE);
      await page.addStyleTag({ content: '#controls { display: none !important; }' });
      for (const frame of [0, 6, 11]) {
        await page.evaluate(t => window.renderFrame(t), frame / FPS);
        const shot = join(PATHS.data, `reference-${frame}.png`);
        await page.locator('#film').screenshot({ path: shot });
        // H.264 is lossy: allow small per-channel error, but a visible overlay
        // (a 400×200 green block, ~9% of the frame) or a wrong frame is far above it.
        expect(meanAbsDiff(frames[frame], decodeRaw(shot))).toBeLessThan(4);
      }
    } finally {
      await context.close();
    }
  }, 120000);

  it('runs a three.js film from the vendored modules alone: repeated renderFrame(t) is pixel-identical, the render is network-free, and the files are hashed', async () => {
    state.html = THREE_FIXTURE;
    const { directory } = await startCodeAnimationExport('11111111-2222-4333-8444-555555555556', {
      enqueueJob: async ({ params }) => ({ jobId: 'three', directory: params.directory }),
    });
    const manifest = JSON.parse(readFileSync(join(PATHS.data, directory, 'dependencies.json'), 'utf8'));
    expect(manifest).toMatchObject({ network: false, packages: [{ name: 'three' }] });
    for (const { path, sha256 } of manifest.packages[0].files) {
      expect(createHash('sha256').update(readFileSync(join(PATHS.data, directory, path))).digest('hex')).toBe(sha256);
    }

    const page = await openComposition(directory);
    const shots = [];
    try {
      const contract = await page.evaluate('(() => { const c = globalThis.portosComposition; return { width: c.width, height: c.height }; })()');
      await page.send('Emulation.setDeviceMetricsOverride', { width: contract.width, height: contract.height, deviceScaleFactor: 1, mobile: false });
      // 0.25, 0.75, then 0.25 again on the same page and the same persistent scene.
      for (const t of [0.25, 0.75, 0.25]) {
        await page.evaluate(`globalThis.portosComposition.seek(${t})`);
        const shot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
        shots.push(createHash('sha256').update(Buffer.from(shot.data, 'base64')).digest('hex'));
      }
      // close({ verify }) rejects when the page tried a refused (non-vendored) request.
      await page.close({ verify: true });
    } catch (error) {
      await page.close();
      throw error;
    }
    expect(shots[0]).toBe(shots[2]);
    expect(shots[0]).not.toBe(shots[1]);
  }, 120000);
  // Three.js throws nothing for either fault, so an export used to finish with black frames (#26309).
  describe('a three.js film that cannot be drawn', () => {
    const RED = "new THREE.MeshBasicMaterial({ color: '#ff0000' })";
    const BROKEN = "new THREE.ShaderMaterial({ fragmentShader: 'void main() { gl_FragColor = vec4(uTime, 0.0, 0.0, 1.0); }' })";
    // One second of a plane that covers the picture. `setup` ends before the first frame, `draw` runs in each one.
    const stageFilm = async ({ material = RED, setup = '', draw = '' }) => {
      state.html = `<!doctype html><html><head><style>body { margin: 0; background: #000; }</style></head><body>
<canvas id="film" width="${WIDTH}" height="${HEIGHT}"></canvas>
<script type="module">
import * as THREE from 'three';
window.ANIMATION_META = { title: 'Fault', duration: 1, fps: ${FPS}, width: ${WIDTH}, height: ${HEIGHT} };
const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('film'), preserveDrawingBuffer: true });
const context = renderer.getContext().getExtension('WEBGL_lose_context');
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), ${material}));
const ready = (async () => { ${setup} })();
window.renderFrame = async (t) => { await ready; const frame = Math.round(t * ${FPS}); ${draw}; renderer.render(scene, camera); };
</script></body></html>`;
      return (await startCodeAnimationExport('11111111-2222-4333-8444-555555555557', {
        enqueueJob: async ({ params }) => ({ jobId: 'fault', directory: params.directory }),
      })).directory;
    };
    const exportFilm = async (film) => renderComposition({ directory: await stageFilm(film), jobId: 'fault-render' });

    it('fails the export of a shader that does not compile, and names its line', async () => {
      await expect(exportFilm({ material: BROKEN })).rejects.toThrow(
        /at frame 0: A Three\.js shader did not compile.* 'uTime' : undeclared identifier in "void main\(\) \{ gl_FragColor = vec4\(uTime/,
      );
    }, 60000);

    it('fails the export at the frame that lost the graphics context', async () => {
      await expect(exportFilm({ draw: 'if (frame === 3) context.loseContext()' })).rejects.toThrow(/at frame 3 .*lost its graphics context.*Render it again/);
    }, 60000);

    it('finishes a film that logs other errors and restored or dropped a context before the first frame', async () => {
      const result = await exportFilm({ setup: `
console.error('THREE.WebGLRenderer: an unrelated message');
const probe = document.body.appendChild(document.createElement('canvas'));
probe.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
probe.remove();
context.loseContext();
await new Promise((resolve) => setTimeout(resolve, 50));
context.restoreContext();
await new Promise((resolve) => renderer.domElement.addEventListener('webglcontextrestored', resolve, { once: true }));` });
      const colors = [...decodeRaw(join(PATHS.videos, result.filename), ['-vf', 'scale=1:1'])];
      expect(colors).toHaveLength(FRAMES * 3);
      for (let frame = 0; frame < FRAMES; frame++) {
        expect(colors[frame * 3]).toBeGreaterThan(240);
        expect(colors[frame * 3 + 1]).toBeLessThan(10);
      }
    }, 60000);

    it('keeps a preview of either film running and reports the reason once', async () => {
      const preview = async (film) => {
        const messages = [];
        const page = await openComposition(await stageFilm(film), {
          previewBridge: true, refuseUnknown: 'empty', onEvent: ({ method, params }) => { if (method === 'Portos.pageError') messages.push(params.message); },
        });
        try {
          for (let frame = 0; frame < FRAMES; frame++) {
            await page.evaluate(`globalThis.portosComposition.seek(${frame / FPS})`);
            expect((await page.send('Page.captureScreenshot', { format: 'jpeg' })).data).toBeTruthy();
          }
          await page.close({ verify: true });
        } finally { await page.close(); }
        return messages;
      };
      expect(await preview({ material: BROKEN })).toEqual([expect.stringMatching(/'uTime' : undeclared identifier in "void main/)]);
      expect(await preview({ draw: 'if (frame === 3) context.loseContext()' })).toEqual([expect.stringMatching(/lost its graphics context/)]);
    }, 60000);
  });

  asciiWork.it('uploads and renders an offline ASCII image loop with directional glyph motion, source colors and a seamless MP4', async ({ signal }) => {
    const api = asciiRequest();
    const input = await stripeTexture();
    const upload = await api.post('/api/uploads').send({ filename: 'stripes.png', data: input.toString('base64') });
    expect(upload.status).toBe(200);
    const start = await api.post('/api/code-animation/presets/ascii-image-loop').send({ filename: upload.body.filename });
    expect(start).toMatchObject({ status: 202, body: { jobId: 'ascii-loop-render', status: 'queued' } });
    const { directory } = start.body;
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'html-composition', params: { directory } });

    const page = await openComposition(directory, { signal });
    try {
      const stillAt = async (time) => Buffer.from(await page.evaluate(`(() => {
        globalThis.portosComposition.seek(${time});
        return document.querySelector('canvas').toDataURL().split(',')[1];
      })()`), 'base64');
      const first = await stillAt(0);
      const halfway = await stillAt(2);
      const repeated = await stillAt(0);
      expect(repeated.equals(first)).toBe(true);
      expect((await stillAt(4)).equals(first)).toBe(true);

      const before = await markerCentroid(first);
      const after = await markerCentroid(halfway);
      expect(after.y - before.y).toBeGreaterThan(6);
      expect(Math.abs(after.x - before.x)).toBeLessThan(1);

      const colors = await sharp(first).removeAlpha().raw().toBuffer();
      let cyan = 0;
      let orange = 0;
      for (let offset = 0; offset < colors.length; offset += 3) {
        const r = colors[offset];
        const g = colors[offset + 1];
        const b = colors[offset + 2];
        if (r === 36 && g === 235 && b === 224) cyan++;
        if (r === 244 && g === 103 && b === 24) orange++;
      }
      expect(cyan).toBeGreaterThan(1000);
      expect(orange).toBeGreaterThan(1000);

      // Verifies the document attempted no request the offline renderer refused.
      await page.close({ verify: true });
    } catch (error) {
      await page.close();
      throw error;
    }

    const result = await renderComposition({ directory, jobId: start.body.jobId, signal });
    const video = join(PATHS.videos, result.filename);
    const { streams } = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', video]));
    expect(streams).toEqual([expect.objectContaining({ codec_name: 'h264', width: WIDTH, height: HEIGHT, r_frame_rate: '24/1', nb_frames: '96' })]);
    // ffprobe verifies the full stream length. Pipe just the seam samples.
    const bytes = decodeRaw(video, ['-vf', "select='eq(n,0)+eq(n,1)+eq(n,95)',scale=320:180:flags=area", '-fps_mode', 'passthrough']);
    const previewFrameBytes = 320 * 180 * 3;
    expect(bytes.length / previewFrameBytes).toBe(3);
    const first = bytes.subarray(0, previewFrameBytes);
    const second = bytes.subarray(previewFrameBytes, 2 * previewFrameBytes);
    const last = bytes.subarray(2 * previewFrameBytes);
    // The final encoded frame advances to the first like a normal step.
    const seam = meanAbsDiff(first, last);
    const firstStep = meanAbsDiff(first, second);
    expect(seam).toBeGreaterThan(firstStep * 0.5);
    expect(seam).toBeLessThan(firstStep * 1.6);
    expect(await loadHistory()).toContainEqual(expect.objectContaining({
      id: result.id, filename: result.filename, thumbnail: result.thumbnail, numFrames: 96,
    }));
  }, 120000);

});
