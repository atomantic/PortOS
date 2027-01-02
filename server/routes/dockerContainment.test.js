import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const gate = vi.hoisted(() => ({ enabled: false, settings: {}, resolveEngine: null, spawn: null, apps: {}, forge: null, install: null, installing: null }));
vi.mock('../services/instanceFeatures.js', () => ({
  isInstanceFeatureEnabled: vi.fn(async () => gate.enabled),
  updateInstanceFeature: vi.fn(async (_id, enabled) => { gate.enabled = enabled !== false; }),
}));
vi.mock('../services/apps.js', () => ({ getAppById: vi.fn(async (id) => gate.apps[id] ?? null) }));
vi.mock('../services/forgeAuth.js', () => ({ resolveForgeForRepo: vi.fn(async () => gate.forge) }));
vi.mock('../services/appListEnrichment.js', () => ({}));
// Starting an engine has its own suite; here it only reports what the resolver says.
vi.mock('../services/dockerEngineStart.js', () => ({ ensureDockerEngine: vi.fn(async () => gate.resolveEngine()) }));
// Installing Docker has its own suite. Never real here: a root Linux runner could.
vi.mock('../services/dockerInstall.js', () => ({
  dockerInstallActivity: vi.fn(() => gate.installing), reconcileDockerInstall: vi.fn(async () => null), ensureDockerInstalled: vi.fn(async () => gate.install()),
}));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => gate.settings) }));
vi.mock('../services/dockerEngine.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveDockerEngine: vi.fn(async () => gate.resolveEngine()),
}));
vi.mock('node:child_process', async (importOriginal) => ({ ...await importOriginal(), spawn: (...args) => gate.spawn(...args) }));

const { default: router } = await import('./dockerContainment.js');
const { resolveDockerEngine } = await vi.importActual('../services/dockerEngine.js');

/** Real resolver verdicts for an absent, a stopped and a remote-only Docker. */
const dockerVerdict = (kind) => {
  if (kind === 'absent') return resolveDockerEngine({ bin: null });
  const endpoint = kind === 'remote' ? 'ssh://builder@example.com' : 'unix:///var/run/docker.sock';
  const createCli = () => ({
    capture: async (args) => (args[0] === 'context'
      ? { success: true, stdout: JSON.stringify({ Name: 'example', Current: true, DockerEndpoint: endpoint }) }
      : { success: false, stdout: '', stderr: 'Cannot connect to the Docker daemon' }),
  });
  return resolveDockerEngine({ bin: '/usr/bin/docker', createCli, env: {}, platform: 'linux' });
};

const app = express();
app.use(express.json());
app.use('/api/docker-containment', router);
app.use(errorMiddleware);

// A literal POSIX path, not a host temp dir: the run schema accepts only absolute POSIX paths,
// so a Windows temp path would fail validation (400) before the gate under test. Every run
// here is refused before the worktree is touched on disk.
const worktree = '/srv/example/worktree';

beforeEach(() => {
  gate.enabled = false;
  gate.settings = {};
  gate.resolveEngine = vi.fn(() => { throw new Error('Docker must not be consulted'); });
  gate.spawn = vi.fn(() => { throw new Error('nothing may be spawned'); });
  gate.install = vi.fn(() => ({ success: false, error: 'Docker is not installed.' }));
  gate.installing = null;
});

describe('Docker containment routes', () => {
  it('answers status and refuses runs without a single Docker call while the feature is off', async () => {
    const status = await request(app).get('/api/docker-containment/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ enabled: false, state: 'disabled', ready: false });
    const expectedOff = {
      error: 'Docker containment is off. Turn it on in Settings > Features first.',
      code: 'CONTAINMENT_UNAVAILABLE',
      timestamp: expect.any(Number),
      context: {
        status: 'refused',
        state: 'disabled',
        reason: 'Docker containment is off. Turn it on in Settings > Features first.',
        contained: false,
      },
    };
    const run = await request(app).post('/api/docker-containment/run').send({ worktree, phase: 'validate', command: 'npm test' });
    expect(run.status).toBe(409);
    expect(run.body).toEqual(expectedOff);
    const pull = await request(app).post('/api/docker-containment/pull').send({ major: 22 });
    expect(pull.status).toBe(409);
    expect(pull.body).toEqual(expectedOff);
    expect(gate.resolveEngine).not.toHaveBeenCalled();
    expect(gate.spawn).not.toHaveBeenCalled();
  });

  it.each([['absent', 'docker-missing'], ['stopped', 'docker-stopped'], ['remote', 'docker-remote-refused']])('refuses a run and pull with the resolver reason when Docker is %s, executing nothing', async (kind, state) => {
    gate.enabled = true;
    const verdict = await dockerVerdict(kind);
    expect(verdict.state).toBe(state);
    gate.resolveEngine = vi.fn(() => verdict);
    const res = await request(app).post('/api/docker-containment/run').send({ worktree, phase: 'install', command: 'npm ci' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: verdict.message,
      code: 'CONTAINMENT_UNAVAILABLE',
      timestamp: expect.any(Number),
      context: {
        status: 'refused',
        state,
        reason: verdict.message,
        contained: false,
      },
    });
    const pull = await request(app).post('/api/docker-containment/pull').send({ major: 22 });
    expect(pull.status).toBe(409);
    expect(pull.body).toEqual({
      error: verdict.message,
      code: 'CONTAINMENT_UNAVAILABLE',
      timestamp: expect.any(Number),
      context: {
        ok: false,
        state,
      },
    });
    expect(gate.spawn).not.toHaveBeenCalled();
  });

  it('validates the run body', async () => {
    gate.enabled = true;
    const res = await request(app).post('/api/docker-containment/run').send({ worktree: 'relative/path', phase: 'build', command: '' });
    expect(res.status).toBe(400);
  });

  it('pulls the image a repository needs before running, and says so when the pull fails', async () => {
    gate.enabled = true;
    const calls = [];
    const cli = {
      bin: 'docker',
      capture: async (args) => { calls.push(args.slice(0, 2).join(' ')); return { success: false, stdout: '', stderr: '' }; },
    };
    gate.resolveEngine = vi.fn(() => ({ state: 'ready', ready: true, message: 'Ready.', engine: {}, cli }));
    gate.spawn = vi.fn((_bin, args) => {
      calls.push(args[0]);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => { child.stderr.emit('data', 'registry unreachable'); child.emit('close', 1); });
      return child;
    });
    const res = await request(app).post('/api/docker-containment/run').send({ worktree, phase: 'validate', command: 'npm test' });
    expect(calls).toEqual(['image inspect', 'pull']);
    expect(res.status).toBe(409);
    expect(res.body.context).toEqual({ status: 'refused', state: 'image-missing', reason: 'registry unreachable', contained: false });
  });

  describe('for one app', () => {
    const url = '/api/docker-containment/apps/example';
    beforeEach(() => {
      gate.forge = { owner: 'Example-Owner', account: null };
      gate.apps = { example: { id: 'example', repoPath: '/srv/example', contributionMode: 'origin' } };
    });

    it('names the owner of a repository no signed-in account owns, and stays quiet about your own', async () => {
      expect((await request(app).get(url)).body).toMatchObject({ sandboxed: false, docker: { state: 'disabled' }, otherOwner: 'Example-Owner' });
      gate.forge = { owner: 'Example-Owner', account: 'example-owner' };
      expect((await request(app).get(url)).body.otherOwner).toBe(null);
    });

    it('turns containment back on for an app that needs it, and refuses for one that does not', async () => {
      gate.settings = { instanceFeatures: { 'docker-containment': { enabled: false } } };
      expect((await request(app).post(`${url}/prepare`)).status).toBe(409);
      expect(gate.enabled).toBe(false);

      gate.apps.example.sandbox = 'docker';
      gate.resolveEngine = vi.fn(() => ({ state: 'docker-missing', ready: false, message: 'Docker is not installed.' }));
      const prepared = await request(app).post(`${url}/prepare`);
      expect(gate.enabled).toBe(true);
      expect(prepared.body).toMatchObject({ sandboxed: true, docker: { state: 'docker-missing', ready: false } });
    });

    it('installs a missing Docker before the image, and says so while it runs', async () => {
      gate.enabled = true;
      gate.apps.example.sandbox = 'docker';
      let installed = false;
      const cli = { capture: async () => ({ success: true, stdout: 'sha256:example' }) };
      gate.resolveEngine = vi.fn(() => (installed ? { state: 'ready', ready: true, message: 'Ready.', cli } : { state: 'docker-missing', ready: false, message: 'Docker is not installed.' }));
      gate.install = vi.fn(() => { installed = true; return { success: true }; });
      gate.installing = 'PortOS is installing Docker.';
      expect((await request(app).get(url)).body.docker).toMatchObject({ ready: false, busy: true, message: 'PortOS is installing Docker.' });
      gate.installing = null;
      expect((await request(app).post(`${url}/prepare`)).body.docker).toMatchObject({ ready: true, busy: false });
      expect(gate.install).toHaveBeenCalledOnce();
    });
  });
});
