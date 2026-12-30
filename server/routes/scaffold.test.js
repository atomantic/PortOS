import { homedir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join, resolve } from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

// --- Mock the filesystem + subprocess boundary so we can assert ZERO
// mutations happen when a request fails validation (issue #2390). ---
// PATHS.data is required here too: the mock replaces the real object, and a module in
// scaffold.js's closure that joins `PATHS.data` at load (services/settings.js, reached
// through subscriptionSavings.js -> postStreak.js -> activeDays.js -> timezone.js before
// the catch-all validation module was split) would throw if this mock omitted it (#4211).
vi.mock('../lib/fileUtils.js', () => ({
  ensureDir: vi.fn().mockResolvedValue(undefined),
  expandHome: (p) => p,
  pathExists: vi.fn(),
  PATHS: { data: '/mock/data' }
}));

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
  readdir: vi.fn().mockResolvedValue([]),
  rm: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockResolvedValue({ isDirectory: () => true })
}));

const WORKSPACE = join(homedir(), 'example-workspace');

// Parent dir exists; target dir does not (so a valid request proceeds).
vi.mock('node:fs', () => ({
  existsSync: vi.fn((p) => p === WORKSPACE),
  statSync: vi.fn(() => ({ isDirectory: () => true })),
  realpathSync: vi.fn((p) => p)
}));

vi.mock('../lib/childProcess.js', () => ({
  exec: vi.fn((cmd, opts, cb) => cb(null, { stdout: '', stderr: '' })),
}));

vi.mock('../services/apps.js', () => ({
  createApp: vi.fn().mockResolvedValue({ id: 'app-001', name: 'Test' }),
  getReservedPorts: vi.fn().mockResolvedValue([]),
  notifyAppsChanged: vi.fn()
}));

vi.mock('../services/pm2.js', () => ({ listProcessesStrict: vi.fn() }));

vi.mock('../services/ports.js', () => ({
  allocatePorts: vi.fn().mockResolvedValue([5570, 5571])
}));

vi.mock('./scaffoldVite.js', () => ({ scaffoldVite: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./scaffoldExpress.js', () => ({ scaffoldExpress: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/xcodeScaffold.js', () => ({ scaffoldXcode: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./scaffoldPortOS.js', () => ({ scaffoldPortOS: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/xcodeScripts.js', () => ({ toTargetName: vi.fn(() => 'TestApp') }));

vi.mock('../lib/runCliBounded.js', () => ({
  runCliBounded: vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' }),
}));

import scaffoldRoutes from './scaffold.js';
import { ensureDir, pathExists } from '../lib/fileUtils.js';
import { writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { planEcosystemPortEdits } from '../lib/ecosystemPortEdits.js';
import { parseEcosystemFromPath } from '../services/streamingDetect.js';
import { exec } from '../lib/childProcess.js';
import { runCliBounded } from '../lib/runCliBounded.js';
import { createApp } from '../services/apps.js';
import { allocatePorts } from '../services/ports.js';
import { scaffoldVite } from './scaffoldVite.js';
import { scaffoldPortOS } from './scaffoldPortOS.js';
import { scaffoldXcode } from '../services/xcodeScaffold.js';

const generatedFile = (path) => writeFile.mock.calls.findLast(([file]) => file === path)?.[1];

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/scaffold', scaffoldRoutes);
  return app;
}

/** Assert that NO filesystem write or subprocess spawn happened. */
function expectZeroMutations() {
  expect(ensureDir).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
  expect(runCliBounded).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
  expect(createApp).not.toHaveBeenCalled();
}

describe('POST /api/scaffold — request validation before filesystem mutation (#2390)', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    existsSync.mockImplementation((p) => p === WORKSPACE || generatedFile(p) !== undefined);
    pathExists.mockImplementation(async (p) => existsSync(p));
    readFile.mockImplementation(async (p) => generatedFile(p));
    app = makeApp();
  });

  const validBody = {
    name: 'My App',
    template: 'ios-native',
    parentDir: WORKSPACE
  };

  it('rejects a file as the scaffold parent before writing anything', async () => {
    statSync.mockReturnValueOnce({ isDirectory: () => false });
    const response = await request(makeApp()).post('/api/scaffold').send(validBody);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_PARENT');
    expectZeroMutations();
  });

  it('rejects a scaffold parent whose canonical path is outside the workspace roots', async () => {
    const outsidePath = process.platform === 'win32'
      ? resolve(`${process.env.SystemDrive || 'C:'}/Windows`)
      : '/etc';
    realpathSync.mockReturnValueOnce(outsidePath);
    const response = await request(makeApp()).post('/api/scaffold').send(validBody);

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('FORBIDDEN');
    expectZeroMutations();
  });

  it('rejects an unknown template with a validation error and zero mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'malware-kit' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('rejects an out-of-range uiPort with a validation error and zero mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'vite-react', uiPort: 70000 });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('rejects a non-integer apiPort with a validation error and zero mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'express-api', apiPort: 'not-a-port' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('rejects a malformed name (no alphanumerics) with a validation error and zero mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, name: '!!!___' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('rejects a leading-dash githubOrg before any gh spawn (flag injection)', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, createGitHubRepo: true, githubOrg: '--public' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('strips leading and trailing hyphens from the derived directory name', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, name: '--public--' });

    expect(res.status).toBe(200);
    expect(ensureDir).toHaveBeenCalledWith(join(WORKSPACE, 'public'));
  });

  it('rejects missing required fields with a validation error and zero mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ name: 'My App' }); // no template, no parentDir

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expectZeroMutations();
  });

  it('accepts a valid request and only then performs filesystem mutations', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send(validBody);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Validation passed → the route reached the first filesystem mutation
    // (directory creation) and registered the app.
    expect(ensureDir).toHaveBeenCalledWith(join(WORKSPACE, 'my-app'));
    expect(createApp).toHaveBeenCalledTimes(1);
  });

  it('excludes an explicit sibling port from automatic allocation', async () => {
    allocatePorts.mockResolvedValueOnce([5571]);
    const res = await request(app).post('/api/scaffold').send({
      name: 'My App', template: 'vite-express', parentDir: WORKSPACE, apiPort: 5570
    });

    expect(res.status).toBe(200);
    expect(allocatePorts).toHaveBeenCalledWith(1, [5570]);
    const config = generatedFile(join(WORKSPACE, 'my-app', 'ecosystem.config.cjs'));
    expect(config).toMatch(/const PORTS = \{\s+API: 5570,.*\n\s+UI: 5571/);
  });

  it('rejects an allocator result that collides with an explicit sibling port', async () => {
    allocatePorts.mockResolvedValueOnce([5570]);
    const res = await request(app).post('/api/scaffold').send({
      name: 'My App', template: 'vite-express', parentDir: WORKSPACE, apiPort: 5570
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_PORTS_AVAILABLE');
    expectZeroMutations();
  });

  it('returns port exhaustion before filesystem writes', async () => {
    allocatePorts.mockResolvedValueOnce([]);
    const res = await request(app).post('/api/scaffold').send({
      name: 'My App', template: 'vite-react', parentDir: WORKSPACE
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_PORTS_AVAILABLE');
    expectZeroMutations();
  });

  it('bounds every git stage without prompting or disabling hooks and signing', async () => {
    const res = await request(app).post('/api/scaffold').send(validBody);
    expect(res.status).toBe(200);
    expect(runCliBounded.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ['git', ['init']], ['git', ['add', '-A']], ['git', ['commit', '-m', 'Initial commit']],
    ]);
    for (const [, , options] of runCliBounded.mock.calls) {
      expect(options).toMatchObject({
        cwd: join(WORKSPACE, 'my-app'), timeoutMs: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'], env: { GIT_TERMINAL_PROMPT: '0' },
      });
    }
  });

  it.each([0, 2])('rolls back instead of registering an app when git stage %i times out', async (stage) => {
    for (let i = 0; i < stage; i++) runCliBounded.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    runCliBounded.mockResolvedValueOnce({ code: -1, stdout: '', stderr: 'timed out' });
    const res = await request(app).post('/api/scaffold').send(validBody);
    expect(res.status).toBe(500);
    expect(rm).toHaveBeenCalledWith(join(WORKSPACE, 'my-app'), { recursive: true, force: true });
    expect(createApp).not.toHaveBeenCalled();
  });

  it('accepts successful GitHub creation even when the CLI prints progress on stderr', async () => {
    runCliBounded.mockImplementation(async (command) => ({
      code: 0, stdout: '', stderr: command === 'gh' ? 'Pushing to remote' : '',
    }));
    const res = await request(app).post('/api/scaffold').send({ ...validBody, createGitHubRepo: true });
    expect(res.status).toBe(200);
    expect(res.body.steps).toContainEqual(expect.objectContaining({ name: 'Create GitHub repo', status: 'done' }));
    runCliBounded.mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  });

  it.each([
    [{ code: 1, stdout: 'Remote creation failed', stderr: '' }, 'Remote creation failed'],
    [{ code: 2, stdout: '', stderr: '' }, 'gh repo create exited with code 2'],
    [{ code: -1, stdout: '', stderr: 'timed out' }, 'timed out'],
    [{ code: 1, stdout: '', stderr: 'Created repository but push failed' }, 'Created repository but push failed'],
  ])('reports failed GitHub creation while preserving the registered local app (%j)', async (failure, detail) => {
    runCliBounded.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce(failure);
    const res = await request(app).post('/api/scaffold').send({ ...validBody, createGitHubRepo: true });
    expect(res.status).toBe(200);
    expect(res.body.steps).toContainEqual(expect.objectContaining({ name: 'Create GitHub repo', status: 'error', error: detail }));
    expect(createApp).toHaveBeenCalledTimes(1);
    expect(rm).not.toHaveBeenCalled();
    expect(runCliBounded).toHaveBeenLastCalledWith('gh',
      ['repo', 'create', 'my-app', '--source=.', '--push', '--private'],
      expect.objectContaining({ timeoutMs: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
        env: expect.objectContaining({ GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }) }));
  });

  it('forwards optional ports and GitHub options from templates/create and validates them', async () => {
    const res = await request(app).post('/api/scaffold/templates/create')
      .send({ templateId: 'vite-react', name: 'my-app', targetPath: validBody.parentDir, uiPort: 4100, createGitHubRepo: true, githubOrg: 'acme' });
    expect(res.status).toBe(200);
    expect(runCliBounded).toHaveBeenCalledWith('gh', expect.arrayContaining(['acme/my-app']), expect.anything());
    const bad = await request(app).post('/api/scaffold/templates/create')
      .send({ templateId: 'vite-react', name: 'my-app', targetPath: validBody.parentDir, uiPort: 70000 });
    expect(bad.status).toBe(400);
  });

  // Regression (#9650): a failed scaffold left the directory behind, so a retry
  // with the same name was permanently blocked by DIR_EXISTS.
  it('removes the partial directory on failure so a retry with the same name succeeds', async () => {
    const repoPath = join(WORKSPACE, 'my-app');
    const onDisk = new Set([WORKSPACE]);
    existsSync.mockImplementation((p) => onDisk.has(p) || generatedFile(p) !== undefined);
    ensureDir.mockImplementation(async (p) => { onDisk.add(p); });
    rm.mockImplementation(async (p) => { onDisk.delete(p); });
    scaffoldVite.mockRejectedValueOnce(new Error('template write failed'));

    const failed = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'vite-react', uiPort: 3100 });

    expect(failed.status).toBe(500);
    expect(rm).toHaveBeenCalledWith(repoPath, { recursive: true, force: true });
    expect(createApp).not.toHaveBeenCalled();
    expect(onDisk.has(repoPath)).toBe(false);

    const retry = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'vite-react', uiPort: 3100 });

    expect(retry.status).toBe(200);
    expect(createApp).toHaveBeenCalledTimes(1);

    existsSync.mockImplementation((p) => p === WORKSPACE);
    ensureDir.mockResolvedValue(undefined);
  });

  it('does not remove the directory when registration already succeeded', async () => {
    const res = await request(app).post('/api/scaffold').send(validBody);
    expect(res.status).toBe(200);
    expect(rm).not.toHaveBeenCalled();
  });

  // The scaffolders take a single options object (#2841) — a positional call
  // would silently pass `dirName` as `repoPath` and scaffold into the wrong tree.
  it('dispatches to scaffoldVite with a named-options object', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'vite-express', uiPort: 3100, apiPort: 3101 });

    expect(res.status).toBe(200);
    expect(scaffoldVite).toHaveBeenCalledTimes(1);
    expect(scaffoldVite).toHaveBeenCalledWith(expect.objectContaining({
      repoPath: join(WORKSPACE, 'my-app'),
      dirName: 'my-app',
      template: 'vite-express',
      addStep: expect.any(Function)
    }));
  });

  it('dispatches to scaffoldPortOS with a named-options object', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'portos-stack', uiPort: 3100, apiPort: 3101 });

    expect(res.status).toBe(200);
    expect(scaffoldPortOS).toHaveBeenCalledWith(expect.objectContaining({
      repoPath: join(WORKSPACE, 'my-app'),
      name: 'My App',
      dirName: 'my-app',
      uiPort: 3100,
      apiPort: 3101,
      addStep: expect.any(Function)
    }));
  });

  it.each([
    ['vite-react', 'my-app', 'ui'],
    ['vite-express', 'my-app-ui', 'devUi'],
    ['portos-stack', 'my-app-ui', 'devUi']
  ])('registers %s from the generated PM2 config and keeps its Vite port editable', async (template, processName, label) => {
    const repoPath = join(WORKSPACE, 'my-app');
    const ecosystemPath = join(repoPath, 'ecosystem.config.cjs');
    const api = label === 'devUi';

    const res = await request(app).post('/api/scaffold').send({
      ...validBody,
      template,
      uiPort: 3100,
      ...(api && { apiPort: 3101 })
    });

    expect(res.status).toBe(200);
    const { processes, portsEditable } = await parseEcosystemFromPath(repoPath);
    expect(portsEditable).toBe(true);
    expect(processes).toContainEqual({ name: processName, port: 3100, ports: { [label]: 3100 } });
    expect(createApp).toHaveBeenCalledWith(expect.objectContaining({
      repoPath,
      processes,
      pm2ProcessNames: processes.map(proc => proc.name),
      uiPort: api ? 3101 : 3100,
      apiPort: api ? 3101 : null,
      devUiPort: api ? 3100 : null,
      buildCommand: 'npm run build'
    }));

    const edits = [{ processName, label, oldPort: 3100, newPort: 3200 }];
    if (api) {
      edits.push({
        processName: template === 'portos-stack' ? 'my-app-server' : 'my-app-api',
        label: 'api', oldPort: 3101, newPort: 3201
      });
    }
    const updated = planEcosystemPortEdits(generatedFile(ecosystemPath), edits);
    expect(updated.unapplied).toEqual([]);
    const module = {};
    runInNewContext(updated.content, { module, __dirname: repoPath });
    expect(module.exports.PORTS).toEqual({ UI: 3200, ...(api && { API: 3201 }) });
    expect(module.exports.apps.find(proc => proc.name === processName)).toMatchObject({
      args: expect.stringMatching(/--port 3200$/),
      env: { VITE_PORT: 3200 }
    });
  });

  it('delegates Xcode project generation to the scaffold service', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'xcode-multiplatform' });

    expect(res.status).toBe(200);
    expect(scaffoldXcode).toHaveBeenCalledWith(
      join(WORKSPACE, 'my-app'),
      'My App',
      'my-app',
      expect.any(Function)
    );
  });

  it('routes the ios-native template to the same service, iOS-only', async () => {
    const res = await request(app)
      .post('/api/scaffold')
      .send({ ...validBody, template: 'ios-native' });

    expect(res.status).toBe(200);
    expect(scaffoldXcode).toHaveBeenCalledWith(
      join(WORKSPACE, 'my-app'),
      'My App',
      'my-app',
      expect.any(Function),
      { platforms: ['ios'] }
    );
  });
});


describe('GET /api/scaffold/directories', () => {
  it('includes selectable files only when requested, preserving directory-only responses', async () => {
    existsSync.mockImplementation((p) => p === resolve(WORKSPACE));
    readdir.mockResolvedValue([
      { name: 'Chromium.app', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
      { name: 'chrome', isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
      { name: '.hidden', isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
    ]);
    const app = makeApp();
    const folders = await request(app).get(`/api/scaffold/directories?path=${encodeURIComponent(WORKSPACE)}`);
    expect(folders.status).toBe(200);
    expect(folders.body).not.toHaveProperty('files');
    const files = await request(app).get(`/api/scaffold/directories?path=${encodeURIComponent(WORKSPACE)}&includeFiles=true`);
    expect(files.status).toBe(200);
    expect(files.body.files).toEqual([{ name: 'chrome', path: join(resolve(WORKSPACE), 'chrome') }]);
    expect(files.body.directories).toEqual(folders.body.directories);
  });

  it('rejects an includeFiles value that is not a flag before reading the directory', async () => {
    const app = makeApp();
    const res = await request(app).get(`/api/scaffold/directories?path=${encodeURIComponent(WORKSPACE)}&includeFiles=yes`);
    expect(res.status).toBe(400);
    expect(readdir).not.toHaveBeenCalled();
  });
});

describe('GET /api/scaffold/templates', () => {
  // The scaffold copies whatever React major the client pins, so a numbered label drifts (#20774).
  it('names no React major version for the vite-react template', async () => {
    const res = await request(makeApp()).get('/api/scaffold/templates');
    expect(res.status).toBe(200);
    const { features } = res.body.find(template => template.id === 'vite-react');
    expect(features).toContain('React');
    expect(features.join(' ')).not.toMatch(/React\s*\d/);
  });
});
