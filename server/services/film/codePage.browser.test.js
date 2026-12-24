/** A Three.js shot that could not be drawn fails with the reason, instead of finishing with blank frames. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { createFakeBlender } from '../musicVideo/blender/__blenderFixture.js';
import { __resetBlenderJobsForTests, listBlenderJobs } from './jobs.js';
import { enqueueBlenderRenders } from './queue.js';
import { blenderFramesDir } from './renderIndex.js';
import { scaffoldBlenderWorkspace } from './sources.js';
import { startBlenderSync } from './sync.js';

function ROOT() { return lazyTempDataRoot('film-code-page-'); }
const chrome = resolveTestChrome();
const runtime = vi.hoisted(() => ({ blender: null }));
vi.mock('../../lib/paths.js', async (load) => makePathsProxy(await load(), { dataRoot: ROOT }));
vi.mock('../browserService.js', () => ({ loadConfig: async () => ({ chromePath: chrome }), cdpRequest: vi.fn() }));
vi.mock('../codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: (...args) => runtime.blender.getCodeAnimationExecution(...args),
  resolveBlenderTool: (...args) => runtime.blender.resolveBlenderTool(...args),
}));
vi.mock('../../lib/ffmpeg.js', async (load) => ({
  ...await load(), findFfmpeg: vi.fn(async () => '/opt/example/ffmpeg'), bt709TagFilter: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(async ({ args }) => { writeFileSync(args.at(-1), 'video'); return { ok: true }; }),
}));

const FRAMES = 6;
// A plane that covers the picture. `material` is what each shot changes.
const plane = (material) => `scene.add(new THREE.Mesh(new THREE.PlaneGeometry(20, 20), ${material}));`;
const RED = "new THREE.MeshBasicMaterial({ color: '#ff0000' })";
const shader = (main) => `new THREE.ShaderMaterial({ fragmentShader: \`void main() {\n  ${main}\n}\` })`;

/** Render the preview of a one-shot film whose Three.js `render` body is `body`. Resolves the finished job and its frames. */
async function renderShot(body) {
  let record = normalizeBlenderRecord({ settings: { width: 160, height: 90, fps: 12, previewScale: 1, concurrency: 1 } });
  const owner = {
    kind: 'standalone-test', id: 'example-film', workspaceDir: join(ROOT(), 'standalone', 'example-film'),
    timeline: async () => ({ durationSec: FRAMES / 12, fps: record.settings.fps }),
    song: async () => null,
    readRecord: async () => record,
    writeRecord: async (change) => { record = { ...record, ...change(record) }; return record; },
    emit: () => {},
  };
  const finished = async (id) => vi.waitFor(() => {
    const job = listBlenderJobs(owner).find((entry) => entry.id === id);
    expect(job.finishedAt).toBeTruthy();
    return job;
  }, { timeout: 80_000, interval: 50 });
  runtime.blender.control.manifest = { title: 'Example Film', shots: [
    { id: 's010', start: 0, end: FRAMES / 12, renderer: 'code', space: 'three', entry: 'code/s010.js', deps: ['film.py'] },
  ] };
  await scaffoldBlenderWorkspace(owner);
  mkdirSync(join(owner.workspaceDir, 'src', 'code'), { recursive: true });
  writeFileSync(join(owner.workspaceDir, 'src', 'code', 's010.js'), `export function render({ THREE, scene, renderer }, env) {\n${body}\n}\n`);
  expect(await finished((await startBlenderSync(owner)).job.id)).toMatchObject({ status: 'done' });
  const job = await finished((await enqueueBlenderRenders(owner, { quality: 'preview' })).jobs[0].id);
  const directory = blenderFramesDir(owner, 's010', 'preview');
  const colors = {};
  for (const name of readdirSync(directory).sort()) {
    const { channels } = await sharp(join(directory, name)).stats();
    colors[name] = channels.map((channel) => Math.round(channel.mean));
  }
  return { job, colors };
}

const redFrames = (count) => Object.fromEntries(Array.from({ length: count }, (_, frame) => [`frame_00000${frame}.jpg`, [254, 0, 0]]));

describe.skipIf(!browserSuiteCanRun('film code page', { Chrome: chrome }, { onUnavailable: cleanupTempDataRoots }))('Three.js shots in Chrome', () => {
  afterAll(() => { vi.unstubAllEnvs(); __resetBlenderJobsForTests(); cleanupTempDataRoots(); });
  beforeEach(() => {
    __resetBlenderJobsForTests(); cleanupTempDataRoots();
    // A loaded CI runner can take longer than the default 20 seconds to start Chrome.
    vi.stubEnv('PORTOS_COMPOSITION_BROWSER_STARTUP_MS', '60000');
    runtime.blender = createFakeBlender();
  });

  it('finishes a shot that draws, with every frame', async () => {
    const { job, colors } = await renderShot(plane(RED) + plane(shader('gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0);')));
    expect(job).toMatchObject({ status: 'done' });
    expect(colors).toEqual(redFrames(FRAMES));
  }, 90_000);

  it('fails a shot whose shader does not compile, with the compiler message and its line', async () => {
    const { job, colors } = await renderShot(plane(shader('gl_FragColor = vec4(uTime, 0.0, 0.0, 1.0);')));
    expect(job.status).toBe('error');
    expect(job.error).toContain("'uTime' : undeclared identifier");
    expect(job.error).toContain('gl_FragColor = vec4(uTime, 0.0, 0.0, 1.0);');
    expect(colors).toEqual({});
  }, 90_000);

  it('fails a shot that loses its graphics context, and keeps only the frames drawn before', async () => {
    const { job, colors } = await renderShot(`${plane(RED)}\nif (env.frame === 3) renderer.getContext().getExtension('WEBGL_lose_context').loseContext();`);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/graphics context was lost while drawing frame 3/);
    expect(colors).toEqual(redFrames(3));
  }, 90_000);
});
