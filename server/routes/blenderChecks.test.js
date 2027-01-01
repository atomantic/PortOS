import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { callRoute, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';
import { buildProceduralHumanoidGlb } from '../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { AVATAR_PRESETS } from '../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { parseGlb, serializeGlb } from '../lib/humanoidAvatars/glbContainer.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// The real router, service and validation behind the real gates. Only the OS worker is a stand-in: it records what was
// staged and leaves what a test tells it to, as Blender would.
const state = vi.hoisted(() => ({
  auth: false, trusted: true, mechanism: { id: 'macos-seatbelt', supported: true, reason: null }, runs: [], behave: null, model: null, executable: null,
}));
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-blender-checks-') }));
vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-blender-checks-') }));
vi.mock('../services/auth.js', async (original) => ({ ...await original(), isAuthEnabled: vi.fn(async () => state.auth) }));
vi.mock('../services/settings.js', () => ({ settingsEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }, getSettings: vi.fn(async () => ({})), updateSettingsWith: vi.fn() }));
vi.mock('../services/codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: async () => ({ executionMode: state.trusted ? 'trusted-local' : 'contained' }),
  resolveBlenderTool: async () => ({ executable: state.executable, executionMode: 'trusted-local', version: '5.3.0', worker: () => { throw new Error('the uncontained worker must never run a check'); } }),
}));
vi.mock('../services/codeAnimation/containedWorker.js', () => ({
  currentContainmentMechanism: async () => state.mechanism,
  runContainedWorker: async (options) => { state.runs.push(options); return state.behave(options); },
}));
vi.mock('../services/blenderModels/models.js', () => ({ requireBlenderModel: async () => state.model }));

const { PATHS } = await import('../lib/paths.js');
const { default: router } = await import('./blenderChecks.js');
const { blenderChecksSettled } = await import('../services/blenderChecks/checks.js');
const BASE = '/api/blender-checks';
const mounts = [[BASE, router]];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

let tool;
let app;
let glb;
beforeAll(() => {
  tool = mkdtempSync(join(tmpdir(), 'portos-blender-check-tool-'));
  state.executable = join(tool, 'Blender');
  writeFileSync(state.executable, 'example executable');
  glb = Buffer.from(buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec).glb);
});
afterAll(() => { cleanupTempDataRoots(); rmSync(tool, { recursive: true, force: true }); });

const report = (over = {}) => ({
  blender: '5.3.0', counts: { objects: 2, meshes: 1, materials: 1, armatures: 1, actions: 0, triangles: 12, vertices: 8 },
  bounds: { min: [-0.5, -0.2, 0], max: [0.5, 0.2, 1.8], size: [1, 0.4, 1.8] },
  meshes: [{
    name: 'Head', vertices: 8, triangles: 12, uvLayers: 1, materials: ['Skin'], min: [0, 0, 0], max: [1, 1, 1],
    skin: { armature: 'Rig', joints: 17, unweightedVertices: 2, unevenVertices: 0, maxInfluences: 4 }, morphCount: 1, morphs: ['jawOpen'],
  }],
  materials: [{ name: 'Skin', metallic: 0, roughness: 0.5, images: [{ name: 'outside.png', width: 0, height: 0, embedded: false }] }],
  armatures: [{ name: 'Rig', bones: 17, roots: ['Hips'], boneNames: ['Hips'] }], truncated: false,
  views: ['front'], expressions: [], faceFraming: 'head-bone', ...over,
});
const expression = (id, over = {}) => ({ id, shapes: ['jawOpen'], missing: [], maxMoveMeters: 0.02, moves: true, ...over });
const picture = (size) => sharp({ create: { width: size, height: size, channels: 3, background: '#808080' } }).png().toBuffer();

/** A worker that completes, leaving `files` (`{ name: bytes }`). */
const leaves = (files) => async ({ onOutput, onStdoutLine }) => {
  if (!files) return { status: 'completed', reason: null, exitCode: 0, signal: null };
  onStdoutLine('PORTOS_CHECK {"event":"stage","stage":"render"}');
  const output = mkdtempSync(join(tool, 'output-'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(output, name), bytes);
  await onOutput(output, Object.entries(files).map(([path, bytes]) => ({ path, bytes: bytes.length })));
  return { status: 'completed', reason: null, exitCode: 0, signal: null };
};
const completes = async (over = {}, size = 128) => {
  const made = report(over);
  const names = [...made.views, ...made.expressions.filter((entry) => entry.shapes.length).map((entry) => `expression-${entry.id}`)];
  const files = { 'report.json': Buffer.from(JSON.stringify(made)) };
  for (const name of names) files[`${name}.png`] = await picture(size);
  return leaves(files);
};
const ends = (result) => async () => ({ status: 'failed', reason: 'exit', exitCode: null, signal: null, ...result });

beforeEach(async () => {
  Object.assign(state, { auth: false, trusted: true, mechanism: { id: 'macos-seatbelt', supported: true, reason: null }, runs: [], model: null, behave: await completes() });
  mkdirSync(PATHS.uploads, { recursive: true });
  writeFileSync(join(PATHS.uploads, 'example.glb'), glb);
  app = await hostControlApp('127.0.0.1', mounts);
});

const upload = (filename = 'example.glb') => ({ kind: 'upload', filename });
const start = (body) => callRoute(app, ['post', BASE, { views: ['front'], size: 128, source: upload(), ...body }]);
const read = (id) => callRoute(app, ['get', `${BASE}/${id}`]);
const finish = async (body) => {
  const queued = await start(body);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  await blenderChecksSettled();
  return (await read(queued.body.id)).body;
};

describe('native Blender checks', () => {
  it('measures and renders the exact staged bytes in the contained worker, and leaves the source alone', async () => {
    state.behave = await completes({ views: ['front', 'face'], expressions: [expression('jaw-open')] });
    const result = await finish({ views: ['front', 'face'], expressions: ['jaw-open'] });
    expect(result).toMatchObject({
      status: 'done', failure: null,
      input: { kind: 'upload', name: 'example.glb', format: 'glb', bytes: glb.length, sha256: sha(glb) },
      tool: { name: 'Blender', version: '5.3.0', executableSha256: sha('example executable'), sandbox: 'macos-seatbelt' },
      recipe: { views: ['front', 'face'], expressions: ['jaw-open'], size: 128, engine: 'CYCLES', device: 'CPU' },
      limits: { wallSeconds: 600 }, report: { counts: { meshes: 1 }, armatures: [{ bones: 17 }] },
      note: expect.stringMatching(/MetaHuman import and rig validation are separate and still required/),
    });
    expect(result.driver.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.findings.map(({ code }) => code)).toEqual(['unweighted-vertices', 'texture-not-embedded']);
    expect(result.previews.map(({ file, view }) => [file, view])).toEqual([['front.png', 'front'], ['face.png', 'face'], ['expression-jaw-open.png', 'face']]);

    const [run] = state.runs;
    expect(run.entrypoint).toBe('portos_check_driver.py');
    expect(run.files.map(({ path }) => path)).toEqual(['portos_check_driver.py', 'portos_review_light.py', 'job.json', 'asset.glb']);
    expect(Buffer.compare(run.files[3].content, glb)).toBe(0);
    expect(Object.keys(JSON.parse(run.files[2].content)).sort()).toEqual(['expressions', 'format', 'looks', 'samples', 'size', 'threads', 'views']);
    expect(run.tool.argv('driver.py', '/workspace')).toEqual(expect.arrayContaining(['--background', '--factory-startup', '--disable-autoexec', 'driver.py']));

    const image = await callRoute(app, ['get', result.previews[0].url]);
    expect([image.status, image.headers['content-type']]).toEqual([200, 'image/png']);
    for (const name of ['report.json', 'result.json', 'back.png', '..%2Fresult.json']) {
      expect((await callRoute(app, ['get', `${BASE}/${result.id}/files/${name}`])).status, name).toBe(404);
    }
    expect(Buffer.compare(readFileSync(join(PATHS.uploads, 'example.glb')), glb)).toBe(0);
  });

  it('renders each view in every look asked for, from names the caller cannot choose', async () => {
    const made = await picture(128);
    const files = ['front.png', 'front-clay.png', 'front-grazing.png'];
    state.behave = leaves({ 'report.json': Buffer.from(JSON.stringify(report())), ...Object.fromEntries(files.map((file) => [file, made])) });
    const result = await finish({ looks: ['textured', 'clay', 'grazing'] });
    expect(result.previews.map(({ file, view, look }) => [file, view, look])).toEqual(files.map((file, index) => [file, 'front', ['textured', 'clay', 'grazing'][index]]));
    expect(JSON.parse(state.runs[0].files[2].content).looks).toEqual(['textured', 'clay', 'grazing']);
    for (const looks of [[], ['clay', 'clay'], ['../clay']]) expect((await start({ looks })).status).toBe(400);
  });

  it.each([
    ['a path', { source: upload('../settings.glb') }], ['an absolute path', { source: upload('/etc/example.glb') }], ['a hidden file', { source: upload('.example.glb') }],
    ['another file type', { source: upload('example.blend') }], ['a source PortOS did not stage', { source: { kind: 'path', path: '/tmp/example.glb' } }],
    ['an executable', { executable: '/bin/sh' }], ['a command', { args: ['--python', 'x.py'] }], ['Python', { script: 'import os' }], ['a path beside the filename', { source: { ...upload(), root: '/' } }],
    ['an unknown view', { views: ['front', '../x'] }], ['an unknown expression', { expressions: ['CTRL_custom'] }], ['a repeated view', { views: ['front', 'front'] }], ['an oversized render', { size: 8192 }],
  ])('refuses %s before anything starts', async (_name, body) => {
    expect((await start(body)).status).toBe(400);
    expect(state.runs).toEqual([]);
  });

  it('refuses a link, a missing file, a GLB that reaches outside itself and a file that is neither format', async () => {
    const outside = join(tool, 'outside.glb');
    writeFileSync(outside, glb);
    symlinkSync(outside, join(PATHS.uploads, 'link.glb'));
    const { doc, bin } = parseGlb(glb);
    writeFileSync(join(PATHS.uploads, 'external.glb'), serializeGlb({ ...doc, images: [{ uri: '../../settings.json' }] }, bin));
    writeFileSync(join(PATHS.uploads, 'text.fbx'), '; FBX 7.4.0 project file\n');
    expect((await start({ source: upload('link.glb') })).status).toBe(400);
    expect((await start({ source: upload('missing.glb') })).status).toBe(404);
    const external = await start({ source: upload('external.glb') });
    expect([external.status, external.body.error]).toEqual([422, expect.stringMatching(/no external URI references/)]);
    expect((await start({ source: upload('text.fbx') })).status).toBe(422);
    expect(state.runs).toEqual([]);
  });

  it('takes a GLB with sparse shape keys, which the avatar importer does not read', async () => {
    const { doc, bin } = parseGlb(glb);
    const sparse = { componentType: 5126, count: 4, type: 'VEC3', sparse: { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0 } } };
    const bytes = serializeGlb({ ...doc, accessors: [...doc.accessors, sparse] }, bin);
    expect(() => parseGlb(bytes)).toThrow();
    writeFileSync(join(PATHS.uploads, 'sparse.glb'), bytes);
    expect(await finish({ source: upload('sparse.glb') })).toMatchObject({ status: 'done', input: { sha256: sha(bytes) } });
  });

  it('checks only a completed build of a Blender model', async () => {
    const modelId = 'bmodel-00000000-0000-4000-8000-000000000000';
    const buildId = 'build-20260101T000000Z-0000abcd';
    const folder = join(PATHS.blenderModels, modelId, 'builds', buildId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'model.glb'), glb);
    const source = { kind: 'blender-model', modelId, buildId };
    state.model = { id: modelId, builds: [{ id: buildId, status: 'building' }] };
    expect((await start({ source })).status).toBe(404);
    state.model = { id: modelId, builds: [{ id: buildId, status: 'complete' }] };
    expect((await finish({ source })).input).toMatchObject({ kind: 'blender-model', modelId, buildId, sha256: sha(glb) });
  });

  it('names a missing host permission or sandbox as the blocker and does not go around it', async () => {
    state.trusted = false;
    const blocked = await start({});
    expect([blocked.status, blocked.body.error]).toEqual([409, expect.stringMatching(/need Blender in Trusted local mode/)]);
    Object.assign(state, { trusted: true, mechanism: { id: null, supported: false, reason: 'Linux containment unavailable: install bubblewrap.' } });
    const unsandboxed = await start({});
    expect([unsandboxed.status, unsandboxed.body.error]).toEqual([409, expect.stringMatching(/install bubblewrap/)]);
    expect(state.runs).toEqual([]);
  });

  it.each([
    ['a crash', { signal: 'SIGSEGV' }, 'crashed', /SIGSEGV/], ['a timeout', { status: 'terminated', reason: 'time' }, 'timed-out', /limit/],
    ['a memory limit', { status: 'terminated', reason: 'memory' }, 'memory-limit', /limit/], ['a plain exit', { exitCode: 1 }, 'exited', /code 1/],
  ])('reports %s with its stage and no preview, and keeps the earlier result', async (_name, result, code, message) => {
    const earlier = await finish({});
    state.behave = ends(result);
    const failed = await finish({});
    expect(failed).toMatchObject({ status: 'error', failure: { code, stage: 'start', message: expect.stringMatching(message) }, report: null, previews: [], input: { sha256: sha(glb) } });
    expect(await read(earlier.id)).toMatchObject({ status: 200, body: { status: 'done' } });
    expect((await callRoute(app, ['get', earlier.previews[0].url])).status).toBe(200);
  });

  it('passes on what the driver says went wrong, without the folder it happened in', async () => {
    state.behave = async ({ onStdoutLine }) => {
      onStdoutLine('PORTOS_CHECK {"event":"stage","stage":"import"}');
      onStdoutLine('PORTOS_CHECK {"event":"error","stage":"import","message":"RuntimeError: bad file /example/host/folder/input/asset.glb"}');
      return { status: 'failed', reason: 'exit', exitCode: 1, signal: null };
    };
    expect((await finish({})).failure).toEqual({ code: 'check-failed', stage: 'import', message: 'RuntimeError: bad file asset.glb' });
  });

  it('keeps nothing when the worker leaves a file, picture or report it was not asked for', async () => {
    const png = await picture(128);
    const good = Buffer.from(JSON.stringify(report()));
    for (const files of [
      null,
      { 'report.json': good, 'front.png': png, 'extra.sh': Buffer.from('x') },
      { 'report.json': good },
      { 'report.json': good, 'front.png': await picture(64) },
      { 'report.json': good, 'front.png': Buffer.from('<svg/>') },
      { 'report.json': Buffer.from('{"views":"front"}'), 'front.png': png },
    ]) {
      state.behave = leaves(files);
      expect(await finish({})).toMatchObject({ status: 'error', failure: { code: 'invalid-output' }, previews: [] });
    }
  });

  it('shares an identical unfinished check, limits how many wait, and cancels one', async () => {
    const release = Promise.withResolvers();
    state.behave = ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ status: 'terminated', reason: 'canceled', exitCode: null, signal: null }));
      release.promise.then(() => resolve({ status: 'failed', reason: 'exit', exitCode: 1, signal: null }));
    });
    const first = await start({});
    expect((await start({})).body.id).toBe(first.body.id);
    const second = await start({ size: 129 });
    await start({ size: 130 });
    expect((await start({ size: 131 })).body.code).toBe('BLENDER_CHECK_BUSY');
    await expect.poll(() => state.runs.length).toBe(1);
    expect((await read(first.body.id)).body).toMatchObject({ status: 'running', failure: null });
    expect((await callRoute(app, ['post', `${BASE}/${second.body.id}/cancel`])).status).toBe(200);
    expect((await callRoute(app, ['post', `${BASE}/${first.body.id}/cancel`])).status).toBe(200);
    release.resolve();
    await blenderChecksSettled();
    expect((await read(first.body.id)).body).toMatchObject({ status: 'canceled', failure: { code: 'canceled' }, previews: [] });
    // Canceled while it waited: Blender never started for it.
    expect((await read(second.body.id)).body).toMatchObject({ status: 'canceled', failure: { stage: 'queued' } });
    expect(state.runs).toHaveLength(2);
    expect((await callRoute(app, ['post', `${BASE}/${first.body.id}/cancel`])).status).toBe(409);
    expect((await callRoute(app, ['post', `${BASE}/bj-00000000-0000-4000-8000-000000000000/cancel`])).status).toBe(404);
    expect((await read('..%2F..%2Fsettings')).status).toBe(400);
  });

  it('keeps the newest twenty results', async () => {
    for (let index = 0; index < 22; index += 1) await finish({});
    expect(readdirSync(PATHS.blenderChecks)).toHaveLength(20);
  });

  it('refuses a remote caller for reads and writes, and serves a delegated agent session', async () => {
    const { id } = await finish({});
    const neverRuns = vi.fn();
    state.runs = [];
    for (const [method, path, body] of [
      ['post', BASE, { source: upload() }], ['post', `${BASE}/${id}/cancel`, {}], ['get', `${BASE}/${id}`], ['get', `${BASE}/${id}/files/front.png`],
    ]) await expectRemoteRefusal(mounts, [method, path, body, neverRuns]);
    expect(state.runs).toEqual([]);

    state.auth = true;
    const { createSession } = await import('../services/auth.js');
    const { token } = await createSession({ label: 'agent' });
    const remote = await hostControlApp('192.0.2.10', mounts);
    const agent = { Authorization: `Bearer ${token}` };
    expect((await callRoute(remote, ['post', BASE, { source: upload(), views: ['front'], size: 128 }])).status).toBe(401);
    const queued = await callRoute(remote, ['post', BASE, { source: upload(), views: ['front'], size: 128 }], agent);
    expect(queued.status).toBe(202);
    await blenderChecksSettled();
    expect((await callRoute(remote, ['get', `${BASE}/${queued.body.id}`], agent)).body.status).toBe('done');
  });
});
