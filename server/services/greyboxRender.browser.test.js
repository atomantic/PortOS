import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { startOwnedBrowserFixture } from '../test/browserFixture.js';
import { createOwnedFixtureSetup } from '../test/ownedFixtureSetup.js';
import { startRecordedViteServer } from '../../scripts/lib/browserServedFiles.js';
import { browserSuiteCanRun, resolveClientBundler, resolveTestChrome } from '../lib/browserSuiteGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { greyboxSceneSchema } from '../lib/greyboxScene.js';
import { greyboxCaptureSettings } from '../lib/greyboxCapture.js';
import { motionGuideFrames, motionGuidePlan, sampleMotionGuide } from '../lib/musicVideo/musicVideoGreyboxMotion.js';

vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-greybox-render-') }));
vi.mock('./browserService.js', () => ({ loadConfig: async () => ({ chromePath: resolveTestChrome() }) }));

const root = fileURLToPath(new URL('../../', import.meta.url));
const client = join(root, 'client');
const clientBundler = resolveClientBundler(root);
const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Greybox capture parity', { Chrome: chrome, clientBundler });
// As with previewIsolation.egress.test.js, the real OS-jail proof runs only on
// hosts providing its mechanism. Other hosts still run browser pixel parity.
// test-memo: never — OS-jail availability also changes the pixel parity path.
const isolatedHost = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')
  || process.platform === 'linux' && existsSync('/usr/bin/bwrap');
const { getGreyboxCapturePage } = await import('./greyboxCapturePage.js');
const { renderGreyboxPng } = await import('./greyboxRender.js');
const { renderGreyboxFrames } = await import('./greyboxRender.js');
const { findFfmpeg, probeVideoGeometry } = await import('../lib/ffmpeg.js');
const canEncode = browserSuiteCanRun('Greybox sequence encoding', { ffmpeg: await findFfmpeg({ requiredEncoder: 'libx264' }) });
// GreyboxCapture.jsx mounts GreyboxViewer.jsx through Vite's staged bundle;
// these source references keep both client entry points in CI's selection contract.
const scene = greyboxSceneSchema.parse({
  parts: [
    { id: 'floor', type: 'box', size: [12, 0.1, 10], position: [0, -0.05, 0] },
    { id: 'column', type: 'cylinder', radius: 0.6, height: 3, position: [-2, 1.5, 0] },
    { id: 'stage', type: 'extrude', outline: [[-2, -2], [2, -2], [1, 1], [-1, 1]], height: 0.8, position: [2, 0, -2] },
  ],
  anchors: [
    { id: 'figure', label: 'Example figure', kind: 'figure', position: [1, 0, 2] },
    { id: 'excluded', label: 'Excluded prop', kind: 'prop', position: [-1, 0, 2] },
  ],
  landmarks: [{ id: 'pin', label: 'Hidden helper', position: [0, 2, 0] }],
  shots: [{ id: 'wide', label: 'Wide', position: [8, 6, 12], target: [0, 1, 0], focalLengthMm: 28, aspect: '16:9', figures: [{ anchorId: 'figure' }] }],
});

describe.skipIf(!canRun)('greybox captures in real Chrome', () => {
  let fixture;
  let server;
  let script;
  let html;
  const setup = createOwnedFixtureSetup({ cleanup: async () => {
    try {
      const outcomes = await Promise.allSettled([fixture?.close(), server?.close()]);
      const failures = outcomes.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (failures.length) throw new AggregateError(failures, 'Greybox fixture cleanup failed');
    } finally { cleanupTempDataRoots(); }
  } });
  beforeAll(() => setup.run(async (phase) => {
    ({ html, script } = await phase('bundle', getGreyboxCapturePage));
    const { createServer, react } = await import('../../client/src/test/greyboxVite.js');
    await phase('vite', async () => {
      const cacheDir = join(lazyTempDataRoot('portos-greybox-render-'), 'vite-cache');
      server = await startRecordedViteServer({
        createServer,
        temp: cacheDir,
        config: {
          configFile: false, root: client, cacheDir,
          optimizeDeps: { entries: ['src/components/catalog/GreyboxCapture.jsx'], include: ['react', 'react-dom/client', 'three'] },
          plugins: [react(), { name: 'greybox-fixture', configureServer(viteServer) {
            viteServer.middlewares.use('/greybox-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await viteServer.transformIndexHtml('/greybox-test', html.replace('<script src="/viewer.js"></script>', '<script type="module" src="/src/components/catalog/GreyboxCapture.jsx"></script>')));
            });
          } }],
          server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
        },
      });
    });
    await phase('browser', async () => { fixture = await startOwnedBrowserFixture({ chromium, launchOptions: { executablePath: chrome, headless: true } }); });
  }));
  afterAll(() => setup.close());

  it('matches interactive source and standalone capture pixels across lenses and landscape/portrait frames', async () => {
    expect(script).not.toContain(root);
    const captures = [];
    const staticViews = [['16:9', 28], ['9:16', 50], ['21:9', 18]]
      .map(([aspect, focalLengthMm]) => ({ scene, shot: { ...scene.shots[0], aspect, focalLengthMm } }));
    const end = { ...scene.shots[0], id: 'end', position: [0, 3, 10], target: [1, 1, 0], focalLengthMm: 55 };
    const guide = motionGuidePlan({ ...scene, shots: [...scene.shots, end] }, {
      startShotId: 'wide', endShotId: 'end', durationSec: 0.25,
      anchorTrack: { anchorId: 'figure', endPosition: [-2, 0, 0], endFacingDegrees: 45 },
    }, '9:16');
    const frames = motionGuideFrames(guide);
    const endpoints = [frames[0], frames.at(-1)].map((frame) => sampleMotionGuide(guide, frame));
    for (const { scene: layout, shot } of [...staticViews, ...endpoints]) {
      const tab = await fixture.browser.newPage({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 });
      const standalone = isolatedHost ? null : await fixture.browser.newPage({ viewport: { width: 600, height: 500 } });
      try {
        await tab.goto(`${server.resolvedUrls.local[0]}greybox-test`);
        await tab.waitForFunction(() => typeof globalThis.captureGreybox === 'function');
        const inTab = await tab.evaluate(({ scene, shot }) => globalThis.captureGreybox(scene, shot), { scene: layout, shot });
        if (standalone) {
          await standalone.setContent(html.replace('<script src="/viewer.js"></script>', ''));
          await standalone.addScriptTag({ content: script });
        }
        const headless = isolatedHost ? `data:image/png;base64,${await renderGreyboxPng(layout, shot)}`
          : await standalone.evaluate(({ scene, shot }) => globalThis.captureGreybox(scene, shot), { scene: layout, shot });
        const reference = await sharp(Buffer.from(inTab.split(',')[1], 'base64')).raw().toBuffer({ resolveWithObject: true });
        const actual = await sharp(Buffer.from(headless.split(',')[1], 'base64')).raw().toBuffer({ resolveWithObject: true });
        const { width, height } = greyboxCaptureSettings(shot);
        expect({ width: actual.info.width, height: actual.info.height }).toEqual({ width, height });
        expect(actual.info).toEqual(reference.info);
        const meanError = actual.data.reduce((sum, value, index) => sum + Math.abs(value - reference.data[index]), 0) / actual.data.length;
        // Allow GPU antialias rounding: mean absolute channel error <= 1/255.
        expect(meanError).toBeLessThanOrEqual(1);
        const colors = new Set();
        for (let i = 0; i < actual.data.length; i += actual.info.channels) colors.add(actual.data.subarray(i, i + 3).toString('hex'));
        expect(colors.size).toBeGreaterThan(20);
        captures.push(headless);
      } finally { await tab.close(); await standalone?.close(); }
    }
    expect(new Set(captures).size).toBe(staticViews.length + endpoints.length);
  });

  it.skipIf(!isolatedHost)('renders with the production OS jail and no Greybox tab, then removes its scratch files', async () => {
    const data = await renderGreyboxPng(scene, scene.shots[0]);
    const { width, height } = await sharp(Buffer.from(data, 'base64')).metadata();
    expect({ width, height }).toEqual({ width: 1280, height: 720 });
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(join(lazyTempDataRoot('portos-greybox-render-'), 'greybox-renders'))).toEqual([]);
  });

  it('reuses a capture page without leaking the previous frame camera or blocking', async () => {
    const moved = { ...scene, anchors: scene.anchors.map((anchor) => ({ ...anchor, position: [-3, 0, 1] })) };
    const shot = scene.shots[0];
    const samples = [{ scene, shot }, { scene: moved, shot: { ...shot, position: [-8, 4, 12] } }, { scene, shot }];
    const captures = [];
    if (isolatedHost) {
      await renderGreyboxFrames(samples, async (png) => { captures.push(png); });
    } else {
      const tab = await fixture.browser.newPage();
      try {
        await tab.setContent(html.replace('<script src="/viewer.js"></script>', ''));
        await tab.addScriptTag({ content: script });
        for (const sample of samples) captures.push((await tab.evaluate(({ scene, shot }) => globalThis.captureGreybox(scene, shot), sample)).split(',')[1]);
      } finally { await tab.close(); }
    }
    expect(captures).toHaveLength(3);
    expect(captures[0]).toEqual(captures[2]);
    expect(captures[1]).not.toEqual(captures[0]);
  });

  it.skipIf(!isolatedHost || !canEncode)('exports ultrawide clips with portable directories through the real CLI', async () => {
    const install = join(lazyTempDataRoot('portos-greybox-render-'), 'cli-install');
    await mkdir(join(install, 'data'), { recursive: true });
    await writeFile(join(install, 'data/browser-config.json'), JSON.stringify({ chromePath: chrome }));
    const input = join(install, 'sequence.json');
    const output = join(install, 'export');
    const plan = {
      version: 1, durationSec: 3 / 24, fps: 24,
      scene: { ...scene, shots: [{ ...scene.shots[0], aspect: '21:9' }] },
      shots: ['Take', 'take', 'CON'].map((id, index) => ({ id, shotId: 'wide', startSec: index / 24, endSec: (index + 1) / 24 })),
    };
    await writeFile(input, JSON.stringify(plan));
    await promisify(execFile)(process.execPath, [join(root, 'scripts/greybox-sequence.js'), '--input', input, '--output', output], {
      cwd: root, env: { ...process.env, PORTOS_DATA_ROOT: install }, timeout: 20000,
    });
    const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
    expect(manifest.status).toBe('complete');
    expect(manifest.clips.map((clip) => clip.directory)).toEqual(['clip-0001-Take', 'clip-0002-take', 'clip-0003-CON']);
    for (const clip of manifest.clips) {
      const directory = join(output, clip.directory);
      const png = await sharp(join(directory, 'start.png')).metadata();
      expect({ width: png.width, height: png.height }).toEqual({ width: 1280, height: 549 });
      expect(await probeVideoGeometry(join(directory, 'reference.mp4'))).toMatchObject({ width: 1280, height: 550, fps: 24, numFrames: 1 });
    }
  });
});
