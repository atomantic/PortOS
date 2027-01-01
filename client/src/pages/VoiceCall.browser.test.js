// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_PHASE_MS, BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';
import { TEST_TIMEOUT_MS } from '../test/timeouts.js';
import { RECOMMENDED_FAST_VOICE_MODEL } from '../../../server/lib/voice/modelCatalog.js';
import { buildProceduralHumanoidGlb } from '../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../../../server/lib/humanoidAvatars/glbContainer.js';
import { DEFAULT_AVATAR_SPEC, AVATAR_PRESETS } from '../../../server/lib/humanoidAvatars/humanoidAvatarSpec.js';
import { RIG_MOUTH_TARGETS } from '../../../server/lib/voice/riggedAvatar.js';

const chrome = resolveTestChrome();
// Optional developer smoke against a running runtime on a separate loopback test server.
const avatarTarget = /^\d{1,5}$/.test(process.env.PORTOS_TEST_AVATAR_PORT ?? '')
  ? 'http://127.0.0.1:' + process.env.PORTOS_TEST_AVATAR_PORT : null;
const avatarWav = avatarTarget && process.env.PORTOS_TEST_AVATAR_WAV ? readFileSync(process.env.PORTOS_TEST_AVATAR_WAV) : null;
const root = join(import.meta.dirname, '../..');
const config = {
  // Trigger-tier navigation answers a typed "open voice call" locally with spoken TTS, which
  // drives the speech avatar path without the server voice pipeline.
  enabled: true, stt: { engine: 'whisper' },
  llm: { provider: 'fixture', model: 'fixture-model', fastPath: { enabled: true, triggers: true } },
  tts: { engine: 'piper', piper: { voice: 'fixture-voice' } },
};
function sampleWave({ articulation = false } = {}) {
  const rate = 16_000;
  // Must outlast the phase that waits on a speaking reply. Interrupt unmounts when audio
  // drains naturally, so a slow render wait followed by a click would hang.
  const count = 60 * rate;
  const wave = Buffer.alloc(44 + count * 2);
  wave.write('RIFF');
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(count * 2, 40);
  // Alternate equal-level tones so an amplitude-only driver cannot pass
  // the rendered lip-contact and open-vowel checks.
  for (let i = 0; i < count; i++) {
    const frequency = articulation && i % rate < rate / 2 ? 740 : 220;
    wave.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * frequency / rate) * 8192), 44 + i * 2);
  }
  return wave;
}


// Minimal synthetic DCC material layout. Exercise texture decoding, the
// studio shaders and the original-material path without shipping a likeness.
function withPortraitMaps(glb) {
  const { doc, bin } = parseGlb(glb);
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64');
  // GLTFLoader keys distinct textures on the buffer view, even with a shared pixel.
  doc.images = ['Head_Basecolor', 'Eyes_Color', 'Eyelashes_Color', 'Teeth_Color']
    .map(name => ({ name, mimeType: 'image/png', bufferView: doc.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: pixel.length }) - 1 }));
  doc.textures = doc.images.map((_, source) => ({ source }));
  const parts = [['Head', 'head', 0], ['EyeSclera', 'eyeLeft', 1], ['EyeIris', 'eyeRight', 1], ['Lashes', 'eyelashes', 2], ['Teeth', 'teeth', 3]];
  const chunks = [bin, pixel, Buffer.alloc(2)];
  let byteOffset = bin.length + pixel.length + 2;
  for (const [name, slot, index] of parts) {
    const p = doc.meshes.find(m => m.name === name).primitives[0];
    const count = doc.accessors[p.attributes.POSITION].count;
    const uv = new Float32Array(count * 2).fill(.5);
    chunks.push(Buffer.from(uv.buffer));
    const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset, byteLength: uv.byteLength }) - 1;
    byteOffset += uv.byteLength;
    p.attributes.TEXCOORD_0 = doc.accessors.push({ bufferView, count, componentType: 5126, type: 'VEC2' }) - 1;
    p.material = doc.materials.push({ name: slot + '_shader', pbrMetallicRoughness: { baseColorTexture: { index } } }) - 1;
  }
  return serializeGlb(doc, Buffer.concat(chunks));
}

function rigFixtureGlb() {
  const names = [...RIG_MOUTH_TARGETS];
  const pos = new Float32Array([-.35,-.4,0,.35,-.4,0,0,.45,0]);
  const delta = new Float32Array([0,-.04,0,0,-.04,0,0,0,0]);
  const binary = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(delta.buffer)]);
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [{ buffer: 0, byteLength: pos.byteLength, target: 34962 }, { buffer: 0, byteOffset: pos.byteLength, byteLength: delta.byteLength, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: 3, min: [-.35,-.4,0], max: [.35,.45,0] },
      { bufferView: 1, componentType: 5126, type: 'VEC3', count: 3, min: [0,-.04,0], max: [0,0,0] }],
    meshes: [{ extras: { targetNames: names }, weights: names.map(() => 0), primitives: [{ attributes: { POSITION: 0 }, targets: names.map(() => ({ POSITION: 1 })), material: 0 }] }],
    materials: [{ doubleSided: true, extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [1,.4,.2,1] } }],
    extensionsUsed: ['KHR_materials_unlit'],
  };
  const text = JSON.stringify(doc);
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, ' '));
  const header = Buffer.alloc(20);
  header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(20 + json.length + 8 + binary.length, 8);
  header.writeUInt32LE(json.length, 12); header.write('JSON', 16);
  const binHeader = Buffer.alloc(8); binHeader.writeUInt32LE(binary.length, 0); binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, binary]);
}

function stubApi(page, enabled = true, avatar = {}) {
  return page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/voice/public/synthesize') return route.fulfill({ body: avatar.wav || avatarWav || sampleWave(), contentType: 'audio/wav' });
    if (path.startsWith('/api/voice/avatar/') && avatarTarget) return route.continue();
    if (path === '/api/voice/avatar/runtime') {
      const { action } = route.request().postDataJSON();
      if (action === 'install') avatar.status = avatar.installStatus ?? { supported: true, installed: true, phase: 'stopped' };
      else if (action === 'start') avatar.status = { ...(avatar.status ?? { supported: true, installed: true }), phase: 'running' };
      else if (action === 'stop') avatar.status = { ...(avatar.status ?? { supported: true, installed: true }), phase: 'stopped' };
      else return route.fulfill({ status: 400 });
      return route.fulfill({ json: avatar.status });
    }
    if (path === '/api/voice/avatar/frames' || path === '/api/voice/avatar/idle') {
      const { jpeg, idleJpeg = jpeg } = avatar;
      const frame = path === '/api/voice/avatar/idle' ? idleJpeg : jpeg;
      if (!frame) return route.fulfill({ status: 503, json: { error: 'Renderer unavailable' } });
      const count = path === '/api/voice/avatar/idle' ? 10 : 50;
      const body = Array.from({ length: count }, (_, index) => JSON.stringify({ index, timeMs: index * 40, jpeg: frame })).join('\n');
      return route.fulfill({ body: body + '\n', contentType: 'application/x-ndjson' });
    }
    if (path === '/api/voice/config' && route.request().method() === 'PUT') {
      return route.fulfill({ json: { config: route.request().postDataJSON(), reconciliation: {} } });
    }
    const responses = {
      '/api/notifications': { notifications: [], count: 0 },
      '/api/voice/config': { ...config, enabled },
      '/api/voice/avatar/status': avatar.status ?? { supported: true, installed: true, phase: 'running' },
      '/api/voice/avatar/library': {
        collectionId: 'avatars', collectionName: 'Avatars', avatars: [], active: 0,
        channels: avatar.channels ?? Array.from({ length: 6 }, () => ({ label: '', avatar: null })),
      },
      '/api/palette/manifest': { nav: [{ id: 'nav.settings.voice-call', path: '/voice/call', label: 'Voice Call' }] },
      '/api/voice/status': { services: {} },
      '/api/local-llm/conversational-gemma/status': { supported: true, llamaInstalled: false, ggufExists: false, running: false, phase: 'idle' },
      '/api/providers': { providers: [{ id: 'fixture', name: 'Test provider', type: 'api', models: ['fixture-model', 'fixture-alternate'] }] },
      '/api/settings/features': { features: [] },
    };
    return route.fulfill({ json: responses[path] || {} });
  });
}

// Speak one assistant line: a typed navigation turn the trigger tier answers out loud.
async function speakLine(page) {
  await page.getByRole('textbox', { name: 'Message to the voice assistant' }).fill('open voice call');
  await page.getByRole('button', { name: 'Send text' }).click();
}

// Leave time for the test's finally block to close the page after a phase fails.
const VOICE_INTERACTION_MS = TEST_TIMEOUT_MS - 2500;

function voiceCallSteps(timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  return (name, run) => voiceCallPhase(name, deadline - performance.now(), run);
}

async function voiceCallPhase(name, timeoutMs, run) {
  const failure = new Error(`Voice Call timed out waiting for ${name}`);
  if (timeoutMs <= 0) throw failure;
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => { timer = setTimeout(() => reject(failure), timeoutMs); }),
      run(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function preparePlaybackPage(fixture, avatar) {
  const deadline = performance.now() + BROWSER_FIXTURE_PHASE_MS.warmup;
  const prepare = (name, run) => voiceCallPhase(name, deadline - performance.now(), run);
  let page;
  let abandoned = false;
  try {
    await prepare('the playback page to open', async () => {
      const opened = await fixture.browser.newPage({
        viewport: { width: 390, height: 800 }, reducedMotion: 'no-preference',
      });
      // The page may arrive after setup timed out.
      if (abandoned) await opened.close();
      else page = opened;
    });
    await prepare('the playback API routes to be installed', () => stubApi(page, true, avatar));
    await prepare('the playback page to load', () => page.goto(`${fixture.origin}voice-console-test`));
    await prepare('the AvatarForcing live status during playback readiness', () =>
      page.getByText('AvatarForcing live', { exact: true }).waitFor());
    return page;
  } catch (error) {
    abandoned = true;
    await page?.close();
    throw error;
  }
}

describe.skipIf(!chrome)('Voice Call console in Chrome', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'voice-console', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: async (page, origin) => {
        await stubApi(page);
        await page.goto(`${origin}voice-console-test`);
        await page.getByRole('region', { name: 'PortOS call console' }).waitFor();
      },
      viteConfig: temp => ({
        configFile: false, root, define: { __APP_VERSION__: JSON.stringify("0.0.0-test") }, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/pages/VoiceCall.jsx', 'src/components/voice/VoiceWidget.jsx', 'src/pages/HumanoidAvatarEditor.jsx', 'src/components/media/GlbViewer.jsx'],
          include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
        },
        plugins: [react(), {
          name: 'voice-console-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/voice-console-fixture.jsx') return '\0voice-console-fixture';
            if (/\/services\/socket(?:\.js)?$/.test(id) || id === './socket') return '\0voice-console-socket';
          },
          load(id) {
            if (id === '\0voice-console-socket') return `
              const listeners = new Map();
              export const onSocketReconnect = () => () => {};
              window.emitFixtureSocket = (event, frame) => {
                for (const handler of listeners.get(event) || []) handler(frame);
              };
              export default {
                connected: false,
                on(event, handler) {
                  if (!listeners.has(event)) listeners.set(event, new Set());
                  listeners.get(event).add(handler);
                },
                off(event, handler) { listeners.get(event)?.delete(handler); },
                emit() {},
              };
            `;
            if (id !== '\0voice-console-fixture') return;
            return `
              import { SkinnedMesh } from 'three';
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Route, Routes, useParams } from '/src/lib/router/index.js';
              import ThreeDRoutes from '/src/routes/ThreeDRoutes.jsx';
              import VoiceCall from '/src/pages/VoiceCall.jsx';
              import Layout from '/src/components/Layout.jsx';
              import { ThemeProvider } from '/src/components/ThemeContext.jsx';
              import '/src/index.css';
              if (new URLSearchParams(location.search).has('measureRig')) {
                const metrics = window.fixtureRigMetrics = { blink: 0, jaw: 0, contact: false, tongue: 0, height: 0 };
                SkinnedMesh.prototype.onBeforeRender = function(_renderer, _scene, camera) {
                  const indices = this.morphTargetDictionary;
                  const weights = this.morphTargetInfluences;
                  if (!indices || !weights) return;
                  metrics.height = camera.top - camera.bottom;
                  if (this.name === 'EyeIris') metrics.blink = Math.max(metrics.blink, Math.min(weights[indices.eyes_closed_l], weights[indices.eyes_closed_r]));
                  if (this.name === 'Lips') {
                    const jaw = weights[indices.jaw_drop];
                    metrics.jaw = Math.max(metrics.jaw, jaw);
                    if (jaw < .03 && weights[indices.lip_pressor_l] > .15) metrics.contact = true;
                  }
                  if (this.name === 'Tongue') metrics.tongue = Math.max(metrics.tongue, weights[indices.tongue_out], weights[indices.tongue_up]);
                };
              }
              const h = React.createElement;
              function Goal() { return h('h1', null, 'Opened goal ' + useParams().goalId); }
              const params = new URLSearchParams(location.search);
              const editorPath = params.get('editor') === 'library' ? '/3d/avatars' : '/3d/avatars/fixture-avatar?channel=2';
              const start = params.has('editor') ? editorPath : params.has('home') ? '/' : '/voice/call';
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: [start] },
                  h(ThemeProvider, null,
                    h(Routes, null, h(Route, { path: '/', element: h(Layout) },
                      h(Route, { index: true, element: h('main', null, 'Home') }),
                      h(Route, { path: '3d/*', element: h(React.Suspense, null, h(ThreeDRoutes)) }),
                      h(Route, { path: 'voice/call', element: h(VoiceCall) }),
                      h(Route, { path: 'goals/list/:goalId', element: h(Goal) }))))));

            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/voice-console-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/voice-console-test', '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root" style="height:100dvh"></div><script type="module" src="/voice-console-fixture.jsx"></script>'));
            });
          },
        }], server: { host: '127.0.0.1', port: 0, ...(avatarTarget && { proxy: { '/api/voice/avatar': avatarTarget } }) },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('keeps the mobile Voice Call link reachable with voice disabled and does not request the mic', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 320, height: 800 }, hasTouch: true });
    try {
      await page.addInitScript(() => {
        window.testMicRequests = 0;
        navigator.mediaDevices.getUserMedia = () => {
          window.testMicRequests += 1;
          return Promise.reject(new Error('Unexpected microphone request'));
        };
      });
      await stubApi(page, false);
      await page.goto(`${fixture.origin}voice-console-test?home`);
      const link = page.getByRole('banner').getByRole('link', { name: 'Open Voice Call' });
      await link.waitFor();
      expect(await link.evaluate(element => {
        const { left, right, width, height } = element.getBoundingClientRect();
        const bar = element.closest('header');
        return left >= 0 && right <= innerWidth && width >= 44 && height >= 44 && bar.scrollWidth <= bar.clientWidth;
      })).toBe(true);
      await link.tap();
      await page.getByText('Enable Voice in', { exact: false }).waitFor();
      expect(await page.evaluate(() => window.testMicRequests)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('truncates long source cards on a phone and opens the exact goal with the keyboard', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 320, height: 800 }, hasTouch: true });
    try {
      await stubApi(page);
      await page.goto(`${fixture.origin}voice-console-test`);
      const console = page.getByRole('region', { name: 'PortOS call console' });
      await console.getByRole('textbox', { name: 'Message to the voice assistant' }).waitFor();
      const title = 'LongGoalName'.repeat(10);
      await page.evaluate(cardTitle => {
        const turnId = 'fixture-turn';
        window.emitFixtureSocket('voice:transcript', { turnId, text: 'List my goals' });
        window.emitFixtureSocket('voice:tool', { turnId, sourceCards: [
          { id: 'goal-example', kind: 'goal', title: cardTitle, href: '/goals/list/goal-example' },
        ] });
        window.emitFixtureSocket('voice:llm:delta', { turnId, delta: 'I found one goal.' });
      }, title);
      const link = console.getByRole('link', { name: title, exact: true });
      await link.waitFor();
      expect(await link.evaluate(element => {
        const label = element.firstElementChild;
        const rect = element.getBoundingClientRect();
        const log = element.closest('[role="log"]');
        return {
          fits: rect.left >= 0 && rect.right <= innerWidth && log.scrollWidth === log.clientWidth,
          touchHeight: rect.height >= 44,
          truncates: label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis',
        };
      })).toEqual({ fits: true, touchHeight: true, truncates: true });
      await link.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('heading', { name: 'Opened goal goal-example' }).waitFor();
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('shows install and start at the call, with a still portrait before setup', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'no-preference' });
    try {
      await stubApi(page, true, { status: { supported: true, installed: false, phase: 'stopped' } });
      await page.goto(`${fixture.origin}voice-console-test`);
      const setup = page.getByRole('region', { name: 'Voice avatar model' });
      await setup.getByRole('heading', { name: /Avatar setup/ }).waitFor();
      await setup.getByRole('link', { name: 'checkpoint terms' }).waitFor();
      const installButton = setup.getByRole('button', { name: 'Install AvatarForcing' });
      expect(await installButton.isEnabled()).toBe(true);

      const face = page.getByRole('img', { name: 'Radio operator portrait' });
      await face.waitFor();
      const faceBounds = await face.boundingBox();
      expect(faceBounds.width).toBeGreaterThan(180);
      expect(faceBounds.width).toBeCloseTo(faceBounds.height);
      expect(await face.evaluate(async element => {
        await element.decode();
        return [element.naturalWidth, element.naturalHeight];
      })).toEqual([640, 640]);
      const requests = [];
      page.on('request', req => {
        if (req.url().endsWith('/api/voice/avatar/frames') || req.url().endsWith('/api/voice/avatar/idle')) requests.push(req.url());
      });
      const speech = page.waitForRequest(req => req.url().endsWith('/api/voice/public/synthesize'));
      await speakLine(page);
      expect((await speech).postDataJSON().text).toContain('Opening Voice Call');
      await page.getByText('Speaking', { exact: true }).waitFor();
      expect(requests).toEqual([]);
      expect(await page.locator('canvas[width="512"]').isVisible()).toBe(false);
      await page.getByRole('button', { name: 'Interrupt' }).click();

      const install = page.waitForRequest(req => req.url().endsWith('/api/voice/avatar/runtime'));
      await installButton.click();
      expect((await install).postDataJSON()).toEqual({ action: 'install' });
      await setup.getByRole('button', { name: 'Start AvatarForcing' }).click();
      await page.getByText('AvatarForcing live', { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  it.skipIf(avatarTarget)('recovers AvatarForcing and Gemma install progress when switching station tabs', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 } });
    const avatar = {
      status: { supported: true, installed: false, phase: 'stopped' },
      installStatus: { supported: true, installed: false, phase: 'installing', detail: 'Preparing model install…' },
    };
    const gemmaId = RECOMMENDED_FAST_VOICE_MODEL.id;
    page.setDefaultTimeout(6000);
    let pulls = 0;
    let downloadDetail = 'downloading 42%';
    let finishPull;
    const pull = new Promise(resolve => { finishPull = resolve; });
    try {
      await stubApi(page, true, avatar);
      const providers = { providers: [{ id: 'ollama', name: 'Ollama', type: 'api', models: [] }] };
      await page.route('**/api/providers', route => route.fulfill({ json: providers }));
      await page.route('**/api/local-llm/install', async route => {
        pulls++;
        await pull;
        await route.fulfill({ json: { canceled: true } });
      });
      await page.route('**/api/local-llm/install/status', route => route.fulfill({
        json: { installs: pulls ? [{ backend: 'ollama', modelId: gemmaId, detail: downloadDetail }] : [] },
      }));
      await page.goto(`${fixture.origin}voice-console-test`);
      const setup = page.getByRole('region', { name: 'Voice avatar model' });
      const brain = page.getByRole('button', { name: /Voice brain/ });
      const video = page.getByRole('button', { name: /Video feed/ });
      await setup.getByRole('button', { name: 'Install AvatarForcing' }).click();
      await setup.getByRole('button', { name: 'Cancel install' }).waitFor();
      await brain.click();
      await page.getByRole('button', { name: /^Pull Gemma 4/ }).click();
      await page.getByRole('button', { name: /^Pulling Gemma 4/ }).waitFor();
      avatar.status = { ...avatar.installStatus, detail: 'Downloading model weights · 2 files verified' };
      await video.click();
      await setup.getByRole('button', { name: 'Cancel install' }).waitFor();
      await setup.getByText('Downloading model weights · 2 files verified').waitFor();
      await brain.click();
      await page.getByText('downloading 42%', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: /^Pulling Gemma 4/ }).isDisabled()).toBe(true);
      expect(await page.getByRole('button', { name: /^Pull Gemma 4/ }).count()).toBe(0);
      downloadDetail = 'downloading 58%';
      await page.evaluate(modelId => window.emitFixtureSocket('localLlm:progress', {
        scope: 'model-install', backend: 'ollama', modelId,
      }), gemmaId);
      await page.getByText('downloading 58%', { exact: true }).waitFor();
      expect(pulls).toBe(1);
    } finally {
      finishPull();
      await page.close();
    }
  });

  it('streams continuous idle and speech frames when running, and stops on reduced motion', async () => {
    // Serve speech first so an idle retry cannot satisfy the speech canvas assertion.
    const avatar = { idleJpeg: null };
    const page = await preparePlaybackPage(fixture, avatar);
    // Keep a shared playback deadline so slow steps still leave time to report the active one.
    const deadline = performance.now() + TEST_TIMEOUT_MS - 2500;
    const step = (name, run) => voiceCallPhase(name, Math.min(4000, deadline - performance.now()), run);

    const waitForPost = (path, phase) => step(`POST ${path} ${phase}`, () =>
      page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith(path)));
    const button = name => page.getByRole('button', { name, exact: true });
    const status = text => page.getByText(text, { exact: true });
    async function clickAndWaitForPost(name, path, phase) {
      const [request] = await Promise.all([
        waitForPost(path, phase),
        step(`the ${name} click ${phase}`, () => button(name).click()),
      ]);
      return request;
    }
    async function speakAndWaitForPost(path, phase) {
      const [request] = await Promise.all([
        waitForPost(path, phase),
        step(`a spoken reply ${phase}`, () => speakLine(page)),
      ]);
      return request;
    }
    async function speakWithoutAvatar(phase) {
      const requests = [];
      const recordAvatarRequest = req => {
        if (req.url().endsWith('/api/voice/avatar/frames') || req.url().endsWith('/api/voice/avatar/idle')) requests.push(req.url());
      };
      page.on('request', recordAvatarRequest);
      try {
        await step(`Speaking ${phase} with the canvas hidden`, async () => {
          await speakLine(page);
          await status('Speaking').waitFor();
          expect(requests).toEqual([]);
          expect(await canvas.isVisible()).toBe(false);
        });
      } finally {
        page.off('request', recordAvatarRequest);
      }
      await step(`Interrupt to end the reply ${phase}`, () => button('Interrupt').click());
    }
    const canvas = page.locator('canvas[width="512"]');
    try {
      await step('the initially hidden avatar canvas', async () => {
        expect(await canvas.count()).toBe(1);
        expect(await canvas.isVisible()).toBe(false);
      });
      const noFrames = page.getByText('No avatar frames arrived.', { exact: false });
      if (!avatarTarget) {
        await speakAndWaitForPost('/api/voice/avatar/frames', 'with the renderer unavailable');
        await step('the No avatar frames arrived warning', () => noFrames.waitFor());
        await step('Interrupt to end the unavailable-renderer reply', async () => {
          await button('Interrupt').click();
          expect(await canvas.isVisible()).toBe(false);
        });
      }
      avatar.jpeg = await step('the synthetic speech JPEG', () => page.evaluate(() => {
        const tile = document.createElement('canvas');
        tile.width = tile.height = 2;
        const ctx = tile.getContext('2d');
        ctx.fillStyle = 'red';
        ctx.fillRect(0, 0, 2, 2);
        return tile.toDataURL('image/jpeg').split(',')[1];
      }));
      const request = await speakAndWaitForPost('/api/voice/avatar/frames', 'with speech frames available');
      expect(request.postDataBuffer().subarray(0, 4).toString()).toBe('RIFF');
      await step('a visible canvas painted with speech frames', async () => {
        await canvas.waitFor({ state: 'visible' });
        expect(await noFrames.count()).toBe(0);
        expect(await canvas.evaluate(el => el.getContext('2d').getImageData(256, 256, 1, 1).data[3])).toBe(255);
      });

      // Interrupt stops speech playback and seamlessly keeps continuous AvatarForcing alive.
      avatar.idleJpeg = avatar.jpeg;
      await clickAndWaitForPost('Interrupt', '/api/voice/avatar/idle', 'during speech playback');
      await step('Standby with the idle canvas visible after Interrupt', async () => {
        await status('Standby').waitFor();
        expect(await canvas.isVisible()).toBe(true);
      });

      await step('the canvas to hide when reduced motion is enabled', async () => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await canvas.waitFor({ state: 'hidden' });
      });
      await speakWithoutAvatar('with reduced motion enabled');
      await Promise.all([
        waitForPost('/api/voice/avatar/idle', 'after restoring motion'),
        step('motion preferences to be restored', () => page.emulateMedia({ reducedMotion: 'no-preference' })),
      ]);

      if (!avatarTarget) {
        await step('the idle canvas to become visible after restoring motion', () => canvas.waitFor({ state: 'visible' }));
        // A running avatar stays on: the runtime panel offers no way to stop it.
        await step('no avatar stop control while running', async () => {
          expect(await button('Stop').count()).toBe(0);
          expect(await page.getByRole('button', { name: /Avatar settings/ }).count()).toBe(0);
        });
      }
    } finally {
      await page.close();
    }
  }, BROWSER_FIXTURE_PHASE_MS.warmup + TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('cancels idle rendering on hang-up without stopping the shared runtime, then resumes', async () => {
    const page = await fixture.browser.newPage({ reducedMotion: 'no-preference' });
    const idle = '/api/voice/avatar/idle';
    const runtime = '/api/voice/avatar/runtime';
    const idleRequests = [];
    const runtimeCommands = [];
    const realtime = active => page.evaluate(value => {
      window.dispatchEvent(new CustomEvent('portos:voice-realtime', { detail: { active: value, connecting: false } }));
    }, active);
    const isIdle = request => request.url().endsWith(idle);
    try {
      await stubApi(page);
      // A real portrait fetch remains open so the test can observe the client
      // aborting the stream, not merely refraining from starting a new one.
      await page.route('**' + idle, route => { idleRequests.push(route.request()); });
      page.on('request', request => {
        if (request.url().endsWith(runtime)) runtimeCommands.push(request.postDataJSON());
      });
      await Promise.all([
        page.waitForRequest(isIdle),
        page.goto(`${fixture.origin}voice-console-test`),
      ]);
      await realtime(true);
      const end = page.getByRole('button', { name: 'End', exact: true });
      const aborted = page.waitForEvent('requestfailed', { predicate: isIdle });
      await end.click();
      await aborted;
      await realtime(false);
      await end.waitFor({ state: 'hidden' });
      expect(idleRequests).toHaveLength(1);
      expect(runtimeCommands).toEqual([]);
      await Promise.all([page.waitForRequest(isIdle), realtime(true)]);
      expect(runtimeCommands).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.skipIf(avatarTarget)('hides the idle avatar when a reduced-motion change event is missed', async () => {
    const page = await fixture.browser.newPage({ reducedMotion: 'no-preference' });
    try {
      await page.addInitScript(() => {
        const matchMedia = window.matchMedia.bind(window);
        window.matchMedia = query => {
          const media = matchMedia(query);
          if (query === '(prefers-reduced-motion: reduce)') {
            media.addEventListener('change', event => event.stopImmediatePropagation());
          }
          return media;
        };
      });
      const idleJpeg = await page.evaluate(() => {
        const tile = document.createElement('canvas');
        tile.width = tile.height = 2;
        return tile.toDataURL('image/jpeg').split(',')[1];
      });
      await stubApi(page, true, { idleJpeg });
      await page.goto(`${fixture.origin}voice-console-test`);
      const canvas = page.locator('canvas[width="512"]');
      await canvas.waitFor({ state: 'visible' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      // Check the inline state too, so CSS alone cannot satisfy the playback fallback.
      await page.waitForFunction(() => document.querySelector('canvas[width="512"]')?.style.visibility === 'hidden');
      await canvas.waitFor({ state: 'hidden' });
    } finally {
      await page.close();
    }
  });

  it.each([[320, 'kestrel-dawn'], [390, 'kestrel-neon'], [1100, 'kestrel-neon']])('fits at %i px in %s and opens model settings', async (width, theme) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    try {
      await stubApi(page);
      await page.goto(`${fixture.origin}voice-console-test`);
      await page.evaluate(themeId => { document.documentElement.dataset.portTheme = themeId; }, theme);
      const consoleView = page.getByRole('region', { name: 'PortOS call console' });
      await consoleView.waitFor();
      const fitsFrame = () => consoleView.evaluate(element => {
        const frame = element.getBoundingClientRect();
        return frame.right <= window.innerWidth && [...element.querySelectorAll('button,input,textarea')].every(control => {
          const box = control.getBoundingClientRect();
          return box.left >= frame.left && box.right <= frame.right;
        });
      });
      expect(await fitsFrame()).toBe(true);
      // The portrait is always on; the transceiver offers channels instead of an audio-only toggle.
      await consoleView.getByRole('img', { name: 'Radio operator portrait' }).waitFor();
      expect(await consoleView.getByRole('button', { name: /^Avatar$|Play sample/ }).count()).toBe(0);
      await consoleView.getByRole('group', { name: 'Station settings' }).getByRole('button', { name: /^Channels/ }).click();
      await consoleView.getByRole('list', { name: 'Transceiver channels' }).waitFor();
      expect(await fitsFrame()).toBe(true);
      // Each channel's agent tuning opens in place and stays inside the console at phone width.
      await consoleView.getByRole('button', { name: 'Tune the agent on channel 1' }).click();
      await consoleView.getByRole('group', { name: 'Agent for channel 1' }).waitFor();
      expect(await fitsFrame()).toBe(true);
      await page.getByRole('button', { name: 'Model & voice settings' }).click();
      const actions = page.getByRole('region', { name: 'Voice actions' });
      await actions.waitFor();
      const actionBarFits = () => actions.evaluate(element => {
        const box = element.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
      });
      expect(await actionBarFits()).toBe(true);
      await page.getByText('Models and behavior', { exact: true }).press('Enter');
      await page.getByLabel('LLM model', { exact: true }).waitFor();
      const model = page.getByLabel('LLM model', { exact: true });
      expect(await model.inputValue()).toBe('fixture-model');
      await model.selectOption('fixture-alternate');
      expect(await actionBarFits()).toBe(true);
      const save = page.waitForRequest(request => new URL(request.url()).pathname === '/api/voice/config' && request.method() === 'PUT');
      await page.getByRole('button', { name: 'Save & Reconcile' }).click();
      expect((await save).postDataJSON().llm.model).toBe('fixture-alternate');
      await page.getByRole('button', { name: 'Close Model & voice settings' }).click();
    } finally {
      await page.close();
    }
  });

  it('installs the selected Sophon size from Realtime voice without starting a call', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 } });
    const missing = { home: '/models/sophon', size: '4B', installed: false,
      parts: { python: false, engine: false, weights: false }, install: { supported: true, phase: 'idle' } };
    let started = 0;
    try {
      await stubApi(page);
      await page.route('**/api/voice/realtime/status', route => route.fulfill({ json: started
        ? { ...missing, install: { supported: true, phase: 'installing', busy: true, percent: 31, detail: 'Downloading model file 10 of 34…' } }
        : missing }));
      await page.route('**/api/voice/realtime/install', route => {
        started++;
        return route.fulfill({ status: 202, json: { phase: 'installing' } });
      });
      await page.goto(`${fixture.origin}voice-console-test`);
      const consoleView = page.getByRole('region', { name: 'PortOS call console' });
      await consoleView.getByRole('button', { name: /Realtime voice/ }).click();
      const settings = consoleView.getByRole('region', { name: 'Realtime voice' });
      await settings.getByRole('button', { name: 'Install Sophon 4B' }).click();
      await settings.getByText('Downloading model file 10 of 34…').waitFor();
      await settings.getByRole('button', { name: 'Cancel install' }).waitFor();
      expect(await settings.getByRole('progressbar').getAttribute('value')).toBe('31');
      expect(await settings.getByRole('button', { name: 'Start realtime call' }).count()).toBe(0);
      expect(started).toBe(1);
    } finally {
      await page.close();
    }
  });

  it('launches floating sat-phone handset in bottom-left, persists compact toggle across reload, and navigates to /voice/call', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1200, height: 820 }, reducedMotion: 'reduce' });
    try {
      await stubApi(page, true);
      await page.addInitScript(() => {
        localStorage.setItem('portos.voice.hidden', '0');
      });
      await page.goto(`${fixture.origin}voice-console-test?home`);
      const widget = page.getByRole('complementary', { name: 'Voice assistant' });
      await widget.waitFor();
      await widget.getByRole('img', { name: 'Radio operator portrait' }).waitFor();

      // Verify bottom-left placement on the left half of the viewport
      const box = await widget.boundingBox();
      expect(box.x).toBeLessThan(350);
      expect(box.x + box.width).toBeLessThan(700);
      expect(box.y + box.height).toBeLessThanOrEqual(820);

      // Toggle to compact bar and confirm persistence across reload
      await widget.getByRole('button', { name: 'Switch to compact voice bar' }).click();
      expect(await widget.getByRole('img', { name: 'Radio operator portrait' }).count()).toBe(0);
      await widget.getByRole('button', { name: 'Show transceiver handset' }).waitFor();

      await page.reload();
      await widget.waitFor();
      expect(await widget.getByRole('img', { name: 'Radio operator portrait' }).count()).toBe(0);
      await widget.getByRole('button', { name: 'Show transceiver handset' }).click();
      await widget.getByRole('img', { name: 'Radio operator portrait' }).waitFor();

      // Navigate to the full-page Voice Call station directly from the handset
      await widget.getByRole('link', { name: 'Open full-page Voice Call' }).click();
      await page.getByRole('region', { name: 'PortOS call console' }).waitFor();
    } finally {
      await page.close();
    }
  });

  it.skipIf(avatarTarget)('selects 3D avatar from Video feed via Channel Appearance and keeps the model when switching the same channel back', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 360, height: 800 }, reducedMotion: 'no-preference' });
    const model = rigFixtureGlb();
    const host = { id: 'avatar-host', spec: { name: 'Studio host' }, build: { backend: 'metahuman', voiceLipSyncReady: true } };
    const channels = Array.from({ length: 6 }, () => ({ label: '', avatar: null }));
    channels[0] = { label: 'Radio', avatar: 'host.webp', agent: { name: 'Operator' } };
    const edits = [];
    let reads = 0;
    try {
      await stubApi(page, true, { channels });
      await page.route('**/api/humanoid-avatars', route => {
        reads++;
        return route.fulfill({ json: { avatars: [host] } });
      });
      await page.route('**/api/humanoid-avatars/avatar-host/model.glb', route =>
        route.fulfill({ body: model, contentType: 'model/gltf-binary' }));
      await page.route('**/api/voice/avatar/channels/*', route => {
        const edit = route.request().postDataJSON();
        edits.push([route.request().method(), new URL(route.request().url()).pathname, edit]);
        Object.assign(channels[0], edit);
        if (edit.rig) channels[0].rig = { ...edit.rig, humanoidName: host.spec.name };
        if (edit.renderer === 'auto') delete channels[0].renderer;
        return route.fulfill({ json: { active: 0, channels, avatars: [] } });
      });
      const panel = page.getByRole('region', { name: 'Video feed for channel 1' });
      const drawer = page.getByRole('dialog', { name: 'Channel Appearance' });
      const mode = name => panel.getByRole('button', { name, exact: true });
      const selected = name => panel.getByRole('button', { name, exact: true, pressed: true }).waitFor();
      const rig = page.locator('[data-rig-ready="true"]');
      await voiceCallPhase('the video feed to show the on-air channel', BROWSER_FIXTURE_PHASE_MS.warmup, async () => {
        await page.goto(`${fixture.origin}voice-console-test`);
        await selected('Automatic');
      });
      expect(reads).toBe(0);
      expect(await panel.evaluate(el => [el, ...el.querySelectorAll('button')].every(node => node.scrollWidth <= node.clientWidth))).toBe(true);

      const step = voiceCallSteps(VOICE_INTERACTION_MS);
      await step('choosing a model in Channel Appearance without changing the active renderer', async () => {
        await mode('3D avatar').press('Enter');
        await drawer.waitFor();
        await drawer.getByLabel('Humanoid for channel 1', { exact: true }).selectOption(host.id);
        expect(edits).toEqual([]);
        await drawer.getByRole('button', { name: 'Automatic', exact: true, pressed: true }).waitFor();
      });

      const render = voiceCallSteps(BROWSER_FIXTURE_PHASE_MS.warmup);
      await render('the chosen rig to render', async () => {
        await drawer.getByRole('button', { name: 'Use on CH1', exact: true }).press('Enter');
        await rig.waitFor();
        await drawer.getByRole('button', { name: '3D avatar', exact: true, pressed: true }).waitFor();
        await drawer.getByRole('button', { name: 'Close channel appearance' }).click();
        await drawer.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: /Video feed/ }).press('Enter');
        await panel.getByText('Studio host', { exact: true }).waitFor();
        await selected('3D avatar');
        expect(await panel.getByRole('link', { name: 'Edit model' }).getAttribute('href')).toBe('/3d/avatars/avatar-host?channel=1');
      });
      await render('reduced motion and still portrait to replace the rig', async () => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await panel.getByText(/Reduced motion is on/).waitFor();
        await mode('Still portrait').press('Enter');
        await selected('Still portrait');
        await rig.waitFor({ state: 'detached' });
        await page.emulateMedia({ reducedMotion: 'no-preference' });
      });
      await render('the same rig to render again when switching back', async () => {
        await mode('3D avatar').press('Enter');
        await rig.waitFor();
        await selected('3D avatar');
      });

      const restore = voiceCallSteps(VOICE_INTERACTION_MS);
      await restore('the saved model to appear in Channels', async () => {
        await mode('Manage channels').press('Enter');
        await page.getByText('3D: Studio host', { exact: true }).waitFor();
      });
      await restore('Automatic to replace the rig', async () => {
        await page.getByRole('button', { name: /Video feed/ }).press('Enter');
        await mode('Automatic').press('Enter');
        await selected('Automatic');
        await rig.waitFor({ state: 'detached' });
      });
      expect(reads).toBe(1);
      expect(edits).toEqual([
        { renderer: 'rigged', rig: { humanoidAvatarId: host.id } },
        { renderer: 'still' }, { renderer: 'rigged' }, { renderer: 'auto' },
      ].map(edit => ['PATCH', '/api/voice/avatar/channels/0', edit]));
    } finally { await page.close(); }
  }, 2 * (BROWSER_FIXTURE_PHASE_MS.warmup + TEST_TIMEOUT_MS));

  it.skipIf(avatarTarget)('opens a rigged channel without starting AvatarForcing and preserves interruptible voice playback', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'no-preference' });
    const actual = process.env.PORTOS_TEST_VOICE_RIG_GLB;
    const rig = { mediaKey: 'speech-rig.glb', sourceAvatar: null, ...(actual && { camera: { height: .3555555556, target: [0,0,.055] } }) };
    const channels = Array.from({ length: 6 }, (_, index) => index === 0 ? { label: 'Rig test', avatar: null, renderer: 'rigged', rig } : { label: '', avatar: null });
    const avatar = { channels, status: { supported: true, installed: true, phase: 'stopped', autoStart: true },
      ...(process.env.PORTOS_TEST_VOICE_RIG_WAV && { wav: readFileSync(process.env.PORTOS_TEST_VOICE_RIG_WAV) }) };
    const runtimeRequests = [];
    await page.addInitScript(() => {
      const Base = window.AudioWorkletNode;
      window.rigTestVisemes = [];
      window.rigTestNodes = 0;
      if (Base) window.AudioWorkletNode = class extends Base {
        constructor(context, name, options) {
          super(context, name, options);
          if (name === 'headworklet') {
            window.rigTestNodes += 1;
            this.port.addEventListener('message', ({ data }) => { if (data.event === 'viseme') window.rigTestVisemes.push(data.viseme); });
          }
        }
      };
    });
    page.on('request', request => {
      if (/\/voice\/avatar\/(runtime|frames|idle)$/.test(new URL(request.url()).pathname)) runtimeRequests.push(request.url());
    });
    try {
      await stubApi(page, true, avatar);
      await page.route('**/data/models/speech-rig.glb', route => route.fulfill({ body: actual ? readFileSync(actual) : rigFixtureGlb(), contentType: 'model/gltf-binary' }));
      await page.goto(`${fixture.origin}voice-console-test`);
      await page.locator('[data-rig-ready="true"]').waitFor({ timeout: VOICE_INTERACTION_MS });
      await speakLine(page);
      await page.getByText('Speaking', { exact: true }).waitFor({ timeout: VOICE_INTERACTION_MS });
      await page.waitForFunction(() => window.rigTestNodes > 0);
      if (process.env.PORTOS_TEST_VOICE_RIG_WAV) await page.waitForFunction(() => window.rigTestVisemes.length > 0);
      await page.getByRole('button', { name: /interrupt/i }).click();
      expect(runtimeRequests).toEqual([]);
      expect(await page.locator('[data-rig-ready="true"]').count()).toBe(1);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.locator('[data-rig-ready="false"]').waitFor({ timeout: VOICE_INTERACTION_MS });
      expect(runtimeRequests).toEqual([]);
    } finally { await page.close(); }
  }, TEST_TIMEOUT_MS);

  async function openHumanoidEditor(page, { library = false, textured = false } = {}) {
    const { glb, portraitCamera } = buildProceduralHumanoidGlb(DEFAULT_AVATAR_SPEC);
    const avatar = {
      id: 'fixture-avatar', modelUrl: '/api/humanoid-avatars/fixture-avatar/model.glb?v=1', spec: DEFAULT_AVATAR_SPEC,
      build: { backend: 'procedural', portraitCamera, skeleton: 'mixamo', boneCount: 17, morphCount: 19, license: 'MIT', byteLength: glb.byteLength },
    };
    // Match the library's wire format. The importer and its camera estimates
    // run in the server suite. The browser loads a self-contained test rig.
    const importedGlb = textured ? withPortraitMaps(glb) : glb;
    const imported = {
      id: 'fixture-import', modelUrl: '/api/humanoid-avatars/fixture-import/model.glb?v=1',
      spec: { ...DEFAULT_AVATAR_SPEC, name: 'Imported face' },
      build: {
        ...avatar.build, backend: 'metahuman', voiceLipSyncReady: true, byteLength: importedGlb.byteLength,
        mappedMorphs: Object.fromEntries(RIG_MOUTH_TARGETS.map(name => [name, name])),
      },
    };
    const downloads = [];
    const writes = [];
    const channels = Array.from({ length: 6 }, () => ({ label: '', avatar: null, renderer: 'still' }));
    await stubApi(page, true, { channels });
    await page.route('**/api/humanoid-avatars/**', route => {
      if (route.request().url().endsWith('/presets')) return route.fulfill({ json: { presets: AVATAR_PRESETS, defaultSpec: DEFAULT_AVATAR_SPEC } });
      const url = new URL(route.request().url());
      downloads.push(url.pathname + url.search);
      const model = url.pathname.includes('/fixture-import/') ? importedGlb : glb;
      return route.fulfill({ body: Buffer.from(model), contentType: 'model/gltf-binary' });
    });
    await page.route('**/api/humanoid-avatars', route => route.fulfill({ json: { avatars: [avatar, imported] } }));
    await page.route('**/api/catalog/ingredients**', route => route.fulfill({ json: { items: [] } }));
    page.on('request', request => {
      if (request.method() !== 'GET' && /api\/(voice\/avatar|humanoid-avatars)/.test(request.url())) writes.push([request.method(), new URL(request.url()).pathname]);
    });
    await page.goto(`${fixture.origin}voice-console-test?editor=${library ? 'library' : 'channel'}&measureRig`);
    const preview = page.getByRole('region', { name: 'Avatar preview' });
    return { preview, portraitCamera, downloads, writes };
  }

  it.skipIf(avatarTarget)('rehearses a saved face and adjusts framing without another download or call change', async () => {
    const page = await fixture.browser.newPage({
      viewport: { width: 1200, height: 820 }, reducedMotion: 'reduce',
    });
    try {
      const { preview, portraitCamera, downloads, writes } = await voiceCallPhase(
        'the saved avatar editor to render its first portrait frame', BROWSER_FIXTURE_PHASE_MS.warmup, async () => {
          const editor = await openHumanoidEditor(page);
          await page.waitForFunction(height => Math.abs(window.fixtureRigMetrics?.height - height) < .0001, editor.portraitCamera.height);
          return editor;
        },
      );
      const step = voiceCallSteps(VOICE_INTERACTION_MS);
      const portrait = preview.getByLabel('3D call portrait', { exact: true });

      await step('Ah to render an open jaw', async () => {
        await preview.getByRole('button', { name: 'Ah', exact: true }).click();
        await page.waitForFunction(() => window.fixtureRigMetrics.jaw > .45);
      });
      expect(await step('the voice channel selection', () => preview.getByLabel('Voice channel', { exact: true }).inputValue())).toBe('1');
      const canvas = await step('the portrait canvas dimensions', () => portrait.boundingBox());
      expect(canvas.height).toBeGreaterThan(250);
      expect(canvas.width).toBeCloseTo(canvas.height, 0);
      await step('portrait zoom to update the rendered camera', async () => {
        await preview.getByLabel('Portrait zoom').press('ArrowRight');
        await page.waitForFunction(height => Math.abs(window.fixtureRigMetrics.height - height) < .0001, portraitCamera.height / 1.01);
      });
      await step('Blink to render both eyes closed', async () => {
        await preview.getByRole('button', { name: 'Blink', exact: true }).click();
        await page.waitForFunction(() => window.fixtureRigMetrics.blink > .95);
      });
      // Tab changes mount new WebGL canvases, including a lazy viewer on the first visit.
      const switchView = voiceCallSteps(BROWSER_FIXTURE_PHASE_MS.warmup);
      await switchView('the 3D model canvas to appear', async () => {
        await preview.getByRole('tab', { name: '3D model', exact: true }).click();
        await preview.getByLabel('3D model viewer', { exact: true }).waitFor();
      });
      await switchView('the call portrait canvas to return', async () => {
        await preview.getByRole('tab', { name: 'Call preview' }).click();
        await portrait.waitFor();
      });
      expect(downloads).toEqual(['/api/humanoid-avatars/fixture-avatar/model.glb?v=1']);
      expect(writes).toEqual([]);
    } finally {
      await page.close();
    }
  }, 2 * BROWSER_FIXTURE_PHASE_MS.warmup + TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('opens the library on a voice-ready MetaHuman in Call preview without downloading the newer procedural model', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 320, height: 800 }, reducedMotion: 'reduce' });
    try {
      const { preview, portraitCamera, downloads, writes } = await openHumanoidEditor(page, { library: true });
      const selector = page.getByRole('combobox', { name: 'Select avatar' });
      expect(await selector.inputValue()).toBe('fixture-import');
      const generate = page.getByRole('button', { name: 'Generate avatar', exact: true });
      const remove = page.getByRole('button', { name: 'Delete avatar', exact: true });
      const [generateTop, removeTop] = await Promise.all([
        generate.evaluate(el => el.offsetTop),
        remove.evaluate(el => el.offsetTop),
      ]);
      expect(generateTop).toBe(removeTop);
      expect(await preview.getByRole('tab', { name: 'Call preview' }).getAttribute('aria-selected')).toBe('true');
      await preview.getByLabel('3D call portrait', { exact: true }).waitFor();
      await page.waitForFunction(height => Math.abs(window.fixtureRigMetrics.height - height) < .0001, portraitCamera.height);
      expect(downloads).toEqual(['/api/humanoid-avatars/fixture-import/model.glb?v=1']);
      const editor = page.getByTestId('humanoid-avatar-editor');
      expect(await editor.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      expect(writes).toEqual([]);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('switches studio materials, inspects an angle and reverts the draft without a reload or channel write', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 980 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('console', msg => { if (/shader error|validate_status|gl_invalid/i.test(msg.text())) errors.push(msg.text()); });
    try {
      const { preview, downloads, writes } = await voiceCallPhase(
        'the imported portrait to render with studio controls', BROWSER_FIXTURE_PHASE_MS.warmup, async () => {
          const editor = await openHumanoidEditor(page, { library: true, textured: true });
          await editor.preview.getByLabel('Inspect angle').waitFor();
          await page.waitForFunction(() => window.fixtureRigMetrics?.height > 0);
          return editor;
        },
      );
      const step = voiceCallSteps(VOICE_INTERACTION_MS);
      const settings = page.getByRole('region', { name: 'Portrait settings' });
      const generate = page.getByRole('button', { name: 'Generate avatar', exact: true });
      await step('studio material edits to disable assignment', async () => {
        expect((await generate.innerText()).trim()).toBe('Generate avatar');
        await settings.getByLabel('Iris color').selectOption('green');
        await settings.getByLabel('Brow density').press('ArrowLeft');
        expect(await preview.getByRole('button', { name: 'Use in Voice Call' }).isDisabled()).toBe(true);
      });
      await step('the inspection angle to return to front', async () => {
        await preview.getByLabel('Inspect angle').press('ArrowRight');
        await preview.getByRole('button', { name: 'Front', exact: true }).press('Enter');
        expect(await preview.getByLabel('Inspect angle').inputValue()).toBe('0');
      });
      // Keyboard activation exercises the native controls without Playwright's
      // pointer stability checks competing with software WebGL frames.
      await step('turning off the studio portrait to hide its material controls', async () => {
        await settings.getByLabel('Studio portrait', { exact: true }).press('Space');
        expect(await settings.getByLabel('Iris color').count()).toBe(0);
      });
      await step('revert to restore studio materials and enable assignment', async () => {
        await preview.getByRole('button', { name: 'Revert', exact: true }).press('Enter');
        expect(await settings.getByLabel('Iris color').inputValue()).toBe('hazel');
        expect(await preview.getByRole('button', { name: 'Use in Voice Call' }).isEnabled()).toBe(true);
      });
      expect(downloads).toHaveLength(1);
      expect(writes).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, BROWSER_FIXTURE_PHASE_MS.warmup + TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('previews local edits on a phone and reaches the intended agent without changing the call', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 375, height: 800 }, hasTouch: true });
    try {
      const { preview, portraitCamera, downloads, writes } = await openHumanoidEditor(page);
      await page.waitForFunction(height => Math.abs(window.fixtureRigMetrics.height - height) < .0001, portraitCamera.height);
      const mobile = await preview.evaluate(el => ({
        gap: el.parentElement.querySelector('aside').getBoundingClientRect().top - el.getBoundingClientRect().bottom,
        overflow: el.scrollWidth - el.clientWidth,
      }));
      expect(mobile.gap).toBeGreaterThanOrEqual(0);
      expect(mobile.overflow).toBeLessThanOrEqual(0);
      await page.getByRole('slider', { name: /Height/i }).press('ArrowRight');
      await page.getByText(/Quick preview uses/).waitFor();
      expect(await page.getByRole('button', { name: 'Use in Voice Call' }).isDisabled()).toBe(true);
      const draft = buildProceduralHumanoidGlb({ body: { heightCm: DEFAULT_AVATAR_SPEC.body.heightCm + 1 } });
      expect(draft.portraitCamera.height).not.toBe(portraitCamera.height);
      await page.waitForFunction(height => Math.abs(window.fixtureRigMetrics.height - height) < .0001, draft.portraitCamera.height);
      await page.getByRole('button', { name: 'Revert', exact: true }).click();
      expect(writes).toEqual([]);
      await page.getByRole('link', { name: 'Tune agent' }).click();
      await page.getByRole('group', { name: 'Agent for channel 2' }).waitFor();
      expect(downloads).toEqual(['/api/humanoid-avatars/fixture-avatar/model.glb?v=1']);
      expect(writes).toEqual([]);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  it.skipIf(avatarTarget)('frames a saved humanoid avatar and renders its idle blink morphs', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'no-preference' });
    const model = buildProceduralHumanoidGlb({});
    const rig = { humanoidAvatarId: 'fixture-avatar', sourceAvatar: null };
    const channels = Array.from({ length: 6 }, (_, index) => index === 0
      ? { label: 'Humanoid', avatar: null, renderer: 'rigged', rig }
      : { label: '', avatar: null });
    const audioFixture = process.env.PORTOS_TEST_VOICE_RIG_WAV;
    let available = true;
    try {
      await stubApi(page, true, { channels, wav: audioFixture ? readFileSync(audioFixture) : sampleWave({ articulation: true }) });
      await page.route('**/api/humanoid-avatars/fixture-avatar/model.glb', route => available
        ? route.fulfill({ body: Buffer.from(model.glb), contentType: 'model/gltf-binary' })
        : route.fulfill({ status: 404 }));
      const portrait = page.locator('[data-rig-ready="true"]');
      await voiceCallPhase('the call rig to render its first frame', BROWSER_FIXTURE_PHASE_MS.warmup, async () => {
        await page.goto(`${fixture.origin}voice-console-test?measureRig`);
        await portrait.waitFor();
        await page.waitForFunction(() => window.fixtureRigMetrics?.height > 0);
      });
      const step = voiceCallSteps(VOICE_INTERACTION_MS);
      await step('a correctly framed idle blink', async () => {
        // A rendered frame below the clipped square still runs all the morph callbacks.
        const frame = await portrait.boundingBox();
        const canvas = await portrait.locator('canvas').boundingBox();
        expect(canvas.y).toBeCloseTo(frame.y, 0);
        expect(canvas.height).toBeCloseTo(frame.width, 0);
        await page.waitForFunction(() => window.fixtureRigMetrics.blink > .1);
        expect(await page.evaluate(() => window.fixtureRigMetrics.height)).toBeCloseTo(model.portraitCamera.height);
      });
      await step('speech morphs to render', async () => {
        await speakLine(page);
        await page.getByText('Speaking', { exact: true }).waitFor();
        await page.waitForFunction(() => window.fixtureRigMetrics.jaw > .02);
        if (audioFixture) await page.waitForFunction(() => (
          window.fixtureRigMetrics.jaw > .02 && window.fixtureRigMetrics.tongue > .02
        ));
        else await page.waitForFunction(() => window.fixtureRigMetrics.jaw > .35 && window.fixtureRigMetrics.contact);
      });
      await step('playback to stop after Interrupt', async () => {
        await page.getByRole('button', { name: /interrupt/i }).click();
        await page.getByText('Speaking', { exact: true }).waitFor({ state: 'hidden' });
      });
      available = false;
      await voiceCallPhase('the still portrait after reloading with a missing rig', BROWSER_FIXTURE_PHASE_MS.warmup, async () => {
        await page.reload();
        await page.getByText(/Rig unavailable. Using still portrait/).waitFor();
        expect(await page.getByRole('img', { name: 'Call avatar' }).isVisible()).toBe(true);
      });
    } finally {
      await page.close();
    }
  }, 2 * BROWSER_FIXTURE_PHASE_MS.warmup + TEST_TIMEOUT_MS);

  it('lets the user switch the voice LLM inline and streams continuous AvatarForcing idle frames', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1100, height: 820 }, reducedMotion: 'no-preference' });
    try {
      const idleJpeg = await page.evaluate(() => {
        const tile = document.createElement('canvas');
        tile.width = tile.height = 2;
        const ctx = tile.getContext('2d');
        ctx.fillStyle = 'green';
        ctx.fillRect(0, 0, 2, 2);
        return tile.toDataURL('image/jpeg').split(',')[1];
      });
      await stubApi(page, true, { status: { supported: true, installed: true, phase: 'running' }, idleJpeg });
      await page.goto(`${fixture.origin}voice-console-test`);
      const consoleView = page.getByRole('region', { name: 'PortOS call console' });
      await consoleView.waitFor();

      // No 2D cutout overlay canvas exists; only the real 512x512 AvatarForcing canvas.
      expect(await consoleView.locator('canvas[data-idle-portrait]').count()).toBe(0);
      await consoleView.locator('canvas[width="512"]').waitFor({ state: 'visible' });

      // Inline Voice LLM picker lets the user select a model directly and offers one-click llama.cpp + Conversational Gemma setup.
      // The voice brain lives behind its station chip so the handset stays above the fold.
      await consoleView.getByRole('button', { name: /Voice brain/ }).click();
      const quickModel = consoleView.getByLabel('Voice LLM model', { exact: true });
      await quickModel.waitFor();
      expect(await quickModel.inputValue()).toBe('fixture-model');
      const save = page.waitForRequest(req => new URL(req.url()).pathname === '/api/voice/config' && req.method() === 'PUT');
      await quickModel.selectOption('fixture-alternate');
      expect((await save).postDataJSON().llm.model).toBe('fixture-alternate');
      await consoleView.getByRole('button', { name: /Use llama\.cpp \+ Conversational Gemma/ }).waitFor();
    } finally {
      await page.close();
    }
  });
});
