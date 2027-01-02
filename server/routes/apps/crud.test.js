import { appListResponse, appRecord } from '../../lib/apiContracts/responseSchemas.js';
import { callRoute } from '../../test/helpers/hostControlTestHarness.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
vi.mock('../../services/appQualityFederation.js', () => ({ exportPortosQuality: vi.fn() }));
import { exportPortosQuality } from '../../services/appQualityFederation.js';
// The federation route gates on the peer registry before exporting (authorizePeerPull).
vi.mock('../../services/instances.js', async (importOriginal) => ({
  ...await importOriginal(),
  getPeers: async () => [{ id: 'peer-record', instanceId: 'peer', enabled: true, syncEnabled: true, directions: ['outbound'] }],
}));
vi.mock('../../services/appQuality.js', () => ({ getAppQualityHistory: vi.fn(async () => ({ points: [], days: 90 })), enrichAppsWithQuality: vi.fn(async apps => apps.map(app => ({ ...app, quality: { score: 75 } }))) }));
vi.mock('../../services/appQualitySnapshotFile.js', () => ({ publishAppQualitySnapshot: vi.fn(async () => ({ published: true, hash: 'abc1234', path: '.quality.json' })) }));
vi.mock('../../services/appLaneHealth.js', () => ({ getAppLaneHealth: vi.fn(async () => ({ available: true, windowDays: 60, lanes: [] })), readLaneIssues: vi.fn() }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { gitProbes, gitProbeDirs } = vi.hoisted(() => ({ gitProbes: [], gitProbeDirs: [] }));
vi.mock('../../lib/execGit.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { windowsGitFailureMetadata } = await import('../../lib/windowsGitProcess.js');
  const bounded = value => gitProbeDirs.reduce((text, directory) => text.replaceAll(directory, '<fixture>'), String(value ?? '')).slice(0, 1000);
  return { ...actual, execGit: vi.fn((...args) => {
    const operation = actual.execGit(...args);
    if (args[0]?.join(' ') === 'rev-parse --is-inside-work-tree') {
      // Observe the existing operation without adding a probe, awaiting it, or
      // changing its promise, arguments, options, or rejection behavior.
      void operation.then(result => {
        if (gitProbes.length < 16) gitProbes.push({ stdout: bounded(result.stdout), stderr: bounded(result.stderr), exitCode: result.exitCode, terminated: result.terminated });
      }, error => {
        if (gitProbes.length < 16) gitProbes.push({ code: bounded(error.code), message: bounded(error.message),
          settlement: bounded(error.settlement), settlementReason: bounded(error.settlementReason), ...windowsGitFailureMetadata(error) });
      });
    }
    return operation;
  }) };
});
import { execGit } from '../../lib/execGit.js';
import { isRepo } from '../../services/git/status.js';
import express from '../../lib/http/index.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../../lib/testHelper.js';
import { errorEvents } from '../../lib/errorHandler.js';
import crudRoutes from './crud.js';
import { enrichAppsWithQuality, getAppQualityHistory } from '../../services/appQuality.js';
import { INTERACTIVE_PM2_READ_TIMEOUT_MS } from '../../services/appListEnrichment.js';
import { publishAppQualitySnapshot } from '../../services/appQualitySnapshotFile.js';
import { getAppLaneHealth, readLaneIssues } from '../../services/appLaneHealth.js';

// Mock the services this router (and its port-config service) touch.
vi.mock('../../services/apps.js', () => ({
  getAllApps: vi.fn(),
  getAppById: vi.fn(),
  createApp: vi.fn(),
  updateApp: vi.fn(),
  deleteApp: vi.fn(),
  archiveApp: vi.fn(),
  unarchiveApp: vi.fn(),
  updateAppTaskTypeOverrides: vi.fn(),
  notifyAppsChanged: vi.fn(),
  PORTOS_APP_ID: 'portos-default'
}));

const sandbox = vi.hoisted(() => ({ allowContainment: vi.fn(async () => {}), reconcileAppSandbox: vi.fn(async () => {}) }));
vi.mock('../../services/appSandbox.js', () => sandbox);

vi.mock('../../services/pm2.js', () => ({
  listProcessesStrict: vi.fn(),
  getAppStatusStrict: vi.fn()
}));

vi.mock('../../services/streamingDetect.js', () => ({
  parseEcosystemFromPath: vi.fn(),
  writeEcosystemPortEdits: vi.fn().mockResolvedValue({ file: 'ecosystem.config.cjs', changed: true, applied: [], unapplied: [] }),
}));

vi.mock('../../services/appIconDetect.js', () => ({
  detectAppIcon: vi.fn(),
  getIconContentType: vi.fn(),
  isUsableSvg: vi.fn().mockResolvedValue(true)
}));

vi.mock('../../services/xcodeScripts.js', () => ({
  checkScripts: vi.fn().mockResolvedValue({ missing: [], present: [] })
}));

vi.mock('../../services/appDeployer.js', () => ({
  hasDeployScript: vi.fn().mockResolvedValue(false)
}));

vi.mock('../../services/appRemovalPreview.js', () => ({ getAppRemovalPreview: vi.fn() }));
vi.mock('../../services/branchReconcileOutcome.js', () => ({ removeAppBranchReconcileTracking: vi.fn(async () => true) }));
import { getAppRemovalPreview } from '../../services/appRemovalPreview.js';
import { removeAppBranchReconcileTracking } from '../../services/branchReconcileOutcome.js';
import { checkScripts } from '../../services/xcodeScripts.js';
import { hasDeployScript } from '../../services/appDeployer.js';
import * as appsService from '../../services/apps.js';
import * as pm2Service from '../../services/pm2.js';
import * as streamingDetect from '../../services/streamingDetect.js';

describe('Apps CRUD Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.portosAuthContext ??= { enabled: false };
      next();
    });
    app.use('/api/apps', crudRoutes);
    vi.clearAllMocks();
  });

  it('serves numeric federation before app lookup, validates days and refuses unapproved peers', async () => {
    exportPortosQuality.mockResolvedValue({ schemaVersion: 1, measurements: [] });
    const result = await request(app).get('/api/apps/quality-federation?days=30').set('X-PortOS-Instance-Id', 'peer');
    expect(result.status).toBe(200);
    expect(exportPortosQuality).toHaveBeenCalledWith('peer', 30, {}, undefined, undefined, undefined);
    expect(appsService.getAppById).not.toHaveBeenCalled();
    const repository = 'a'.repeat(64);
    expect((await request(app).get(`/api/apps/quality-federation?repository=${repository}`).set('X-PortOS-Instance-Id', 'peer')).status).toBe(200);
    expect(exportPortosQuality).toHaveBeenLastCalledWith('peer', 90, {}, repository, undefined, undefined);
    await request(app).get('/api/apps/quality-federation?categories=security,privacy').set('X-PortOS-Instance-Id', 'peer');
    expect(exportPortosQuality).toHaveBeenLastCalledWith('peer', 90, {}, undefined, ['security', 'privacy'], undefined);
    const other = 'b'.repeat(64);
    expect((await request(app).get(`/api/apps/quality-federation?repositories=${repository},${other}`).set('X-PortOS-Instance-Id', 'peer')).status).toBe(200);
    expect(exportPortosQuality).toHaveBeenLastCalledWith('peer', 90, {}, undefined, undefined, [repository, other]);
    expect((await request(app).get(`/api/apps/quality-federation?repository=${repository}&repositories=${other}`).set('X-PortOS-Instance-Id', 'peer')).status).toBe(400);
    expect((await request(app).get(`/api/apps/quality-federation?repositories=${Array.from({ length: 101 }, (_, index) => index.toString(16).padStart(64, '0')).join(',')}`)).status).toBe(400);
    expect((await request(app).get('/api/apps/quality-federation?repository=invalid')).status).toBe(400);
    expect((await request(app).get('/api/apps/quality-federation?days=999')).status).toBe(400);
    exportPortosQuality.mockResolvedValue(null);
    const emit = vi.fn();
    app.set('io', recordingOperatorIo(emit));
    const onError = vi.fn();
    errorEvents.on('error', onError);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // An unidentified caller is refused before any export runs.
      const exports = exportPortosQuality.mock.calls.length;
      expect((await request(app).get('/api/apps/quality-federation')).status).toBe(403);
      expect(exportPortosQuality).toHaveBeenCalledTimes(exports);
      const refused = await request(app).get('/api/apps/quality-federation').set('X-PortOS-Instance-Id', 'peer');
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('PEER_PULL_FORBIDDEN');
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({
        code: 'PEER_PULL_FORBIDDEN',
        severity: 'warning',
      }), expect.anything());
      expect(emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({
        code: 'PEER_PULL_FORBIDDEN',
        status: 403,
        severity: 'warning',
      }));
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      errorEvents.off('error', onError);
      consoleErrorSpy.mockRestore();
    }
  });

  // Uniquely pins the on-demand publish route: it lands a snapshot PR for the
  // loaded app regardless of the opt-in toggle, and 404s rather than publishing
  // for a stranger.
  it('publishes a managed app snapshot on demand and 404s for an unknown app', async () => {
    appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Example App', repoPath: '/repo/example-app' });
    const published = await request(app).post('/api/apps/app-001/quality-snapshot');
    expect(published.status).toBe(200);
    expect(published.body).toEqual({ success: true, published: true, hash: 'abc1234', path: '.quality.json' });
    expect(publishAppQualitySnapshot).toHaveBeenCalledWith({ id: 'app-001', name: 'Example App', repoPath: '/repo/example-app' });

    publishAppQualitySnapshot.mockResolvedValueOnce({ published: false, reason: 'no-evidence', path: '.quality.json' });
    expect((await request(app).post('/api/apps/app-001/quality-snapshot')).body)
      .toEqual({ success: true, published: false, reason: 'no-evidence', path: '.quality.json' });

    appsService.getAppById.mockResolvedValue(null);
    const missing = await request(app).post('/api/apps/nope/quality-snapshot');
    expect(missing.status).toBe(404);
    expect(publishAppQualitySnapshot).toHaveBeenCalledTimes(2);
  });

  describe('GET /api/apps', () => {
    it('removes host paths, commands, account names and task settings from non-operator lists without removing status', async () => {
      const hostFields = {
        repoPath: '/example/app', companionRepoPaths: ['/example/companion'],
        pm2Home: '/example/pm2', appIconPath: '/example/icon.png', envFile: '/example/env',
        buildCommand: 'example build', updateCommand: 'example update', startCommands: ['example start'],
        editorCommand: 'example edit', lifecycle: { start: 'example start' },
        forgeAccount: 'example-account', deploymentModel: 'Example deployment',
        prReviewerAuthorPolicy: { logins: ['example-author'] }, trustedIssueAuthorPolicy: { logins: ['example-author'] },
        featurePriorities: [{ id: 'example', note: 'Example note' }], taskTypeOverrides: { example: { taskMetadata: { reviewers: ['example'] } } },
        // A field that the table does not name yet.
        exampleNewField: 'example',
      };
      const integrations = { jira: { enabled: true, projectKey: 'EXAMPLE' }, datadog: { enabled: false, serviceName: 'example' } };
      appsService.getAllApps.mockResolvedValue([{ id: 'portos-default', name: 'Example', type: 'ios-native', ...hostFields, ...integrations }]);

      const remoteApp = express();
      remoteApp.use((req, _res, next) => {
        Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
        next();
      });
      remoteApp.use(app);
      for (const [router, headers] of [
        [remoteApp, {}],
        [app, { Authorization: 'Bearer mu1_example' }],
        [app, { Authorization: 'Bearer mv1_example' }],
      ]) {
        const response = await callRoute(router, ['get', '/api/apps'], headers);
        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({ id: 'portos-default', name: 'Example', overallStatus: 'n/a' });
        expect(response.body[0]).toMatchObject({ jira: { enabled: true }, datadog: { enabled: false } });
        expect(JSON.stringify(response.body)).not.toMatch(/projectKey|serviceName/);
        for (const key of Object.keys(hostFields)) expect(response.body[0]).not.toHaveProperty(key);
      }

      const response = await request(app).get('/api/apps');
      expect(response.status).toBe(200);
      expect(response.body[0]).toMatchObject({ ...hostFields, ...integrations });
    });

    it('should return list of apps with PM2 status', async () => {
      const mockApps = [
        { id: 'app-001', name: 'Test App', pm2ProcessNames: ['test-app'], repoPath: '/tmp/test' }
      ];
      const mockPm2Processes = [
        { name: 'test-app', status: 'online' }
      ];

      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue(mockPm2Processes);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(1);
      expect(response.body[0].overallStatus).toBe('online');
      expect(appListResponse.safeParse(response.body)).toMatchObject({ success: true });
    });

    it('flags non-git directories with isGitRepo and leaves a missing directory unknown', async () => {
      gitProbes.length = 0; gitProbeDirs.length = 0;
      const plainDir = mkdtempSync(join(tmpdir(), 'portos-plain-'));
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-git-'));
      gitProbeDirs.push(plainDir, gitDir);
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        appsService.getAllApps.mockResolvedValue([
          { id: 'plain', name: 'Plain', repoPath: plainDir, pm2ProcessNames: [] },
          { id: 'repo', name: 'Repo', repoPath: gitDir, pm2ProcessNames: [] },
          { id: 'gone', name: 'Gone', repoPath: join(plainDir, 'missing'), pm2ProcessNames: [] },
        ]);
        pm2Service.listProcessesStrict.mockResolvedValue([]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);

        const response = await request(app).get('/api/apps');

        const flags = Object.fromEntries(response.body.map(a => [a.id, a.isGitRepo]));
        expect(flags, `Git fixture probe diagnostics: ${JSON.stringify(gitProbes)}`).toEqual({ plain: false, repo: true, gone: undefined });
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('asks git about a repository once across list reads but re-checks a plain directory', async () => {
      const plainDir = mkdtempSync(join(tmpdir(), 'portos-plain-cache-'));
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-git-cache-'));
      try {
        appsService.getAllApps.mockResolvedValue([
          { id: 'plain', name: 'Plain', repoPath: plainDir, pm2ProcessNames: [] },
          { id: 'repo', name: 'Repo', repoPath: gitDir, pm2ProcessNames: [] },
        ]);
        pm2Service.listProcessesStrict.mockResolvedValue([]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        execGit.mockClear();

        for (let read = 0; read < 2; read += 1) {
          const response = await request(app).get('/api/apps');
          expect(Object.fromEntries(response.body.map(a => [a.id, a.isGitRepo]))).toEqual({ plain: false, repo: true });
        }

        const probes = execGit.mock.calls.map(([, cwd]) => cwd);
        expect(probes.filter(cwd => cwd === gitDir)).toHaveLength(1);
        expect(probes.filter(cwd => cwd === plainDir)).toHaveLength(2);
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('leaves Git capability unknown when the probe is unavailable without relaxing worktree guards', async () => {
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-unavailable-git-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        appsService.getAllApps.mockResolvedValue([{ id: 'repo', name: 'Repo', repoPath: gitDir, pm2ProcessNames: [], isGitRepo: false }]);
        pm2Service.listProcessesStrict.mockResolvedValue([]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);
        const unavailable = () => Object.assign(new Error('Windows Git containment unavailable'), { code: 'GIT_CONTAINMENT_UNAVAILABLE' });
        execGit.mockRejectedValueOnce(unavailable());

        const response = await request(app).get('/api/apps');

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({ id: 'repo' });
        expect(response.body[0]).not.toHaveProperty('isGitRepo');
        execGit.mockRejectedValueOnce(unavailable());
        expect(await isRepo(gitDir)).toBe(false);
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('recognizes ordinary repository discovery stopping at a filesystem boundary', async () => {
      const plainDir = mkdtempSync(join(tmpdir(), 'portos-git-boundary-'));
      try {
        appsService.getAllApps.mockResolvedValue([{ id: 'plain', name: 'Plain', repoPath: plainDir, pm2ProcessNames: [] }]);
        pm2Service.listProcessesStrict.mockResolvedValue([]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);
        execGit.mockResolvedValueOnce({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any parent up to mount point /synthetic-mount)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n' });

        const response = await request(app).get('/api/apps');

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({ id: 'plain', isGitRepo: false });
        expect(execGit).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
      }
    });

    it.each([
      ['an ownership refusal', { exitCode: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository at '<fixture>'" }],
      ['an interrupted probe', { exitCode: null, stdout: '', stderr: '', terminated: true, signal: 'SIGTERM' }],
    ])('leaves Git capability unknown for %s without relaxing execution guards', async (_reason, probe) => {
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-refused-git-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        appsService.getAllApps.mockResolvedValue([{ id: 'repo', name: 'Repo', repoPath: gitDir, pm2ProcessNames: [], isGitRepo: false }]);
        pm2Service.listProcessesStrict.mockResolvedValue([]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);
        execGit.mockResolvedValueOnce(probe);

        const response = await request(app).get('/api/apps');

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({ id: 'repo' });
        expect(response.body[0]).not.toHaveProperty('isGitRepo');
        execGit.mockResolvedValueOnce(probe);
        expect(await isRepo(gitDir)).toBe(false);
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('returns the nav projection without invoking PM2 enrichment', async () => {
      const mockApps = [{
        id: 'app-001', name: 'Test App', icon: 'package', archived: false, type: 'express',
        repoPath: '/tmp/test', pm2ProcessNames: ['test-app'],
      }];
      appsService.getAllApps.mockResolvedValue(mockApps);

      const response = await request(app).get('/api/apps?view=nav');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([{
        id: 'app-001', name: 'Test App', icon: 'package', archived: false, type: 'express',
      }]);
      expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
    });

    it('returns the picker projection in memory with zero PM2, disk script, ecosystem, or Git probes', async () => {
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-picker-nogit-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        const appIconPath = join(gitDir, 'public', 'icon.png');
        appsService.getAllApps.mockResolvedValue([{
          id: 'app-001', name: 'Test App', icon: 'package', appIconPath, archived: false, type: 'express',
          repoPath: gitDir,
          jira: { enabled: true, projectKey: 'SECRET', boardId: 42 },
          workTracker: 'github',
          defaultUseWorktree: true,
          defaultOpenPR: true,
          defaultPrCompletion: 'auto-merge',
          useAutoMerge: true,
          autoApprovePR: false,
          adminMerge: false,
          nativeLaunch: { command: 'open', app: 'Example.app' },
          pm2ProcessNames: ['test-app'],
          buildCommand: 'npm run build',
          featurePriorities: [{ id: 'p0', note: 'Operator note' }],
          taskTypeOverrides: { example: { interval: 60 } },
        }]);
        execGit.mockClear();

        const response = await request(app).get('/api/apps?view=picker');

        expect(response.status).toBe(200);
        expect(response.body).toEqual([{
          id: 'app-001', name: 'Test App', icon: 'package', appIconPath, archived: false, type: 'express',
          repoPath: gitDir,
          jira: { enabled: true },
          workTracker: 'github',
          defaultUseWorktree: true,
          defaultOpenPR: true,
          defaultPrCompletion: 'auto-merge',
          useAutoMerge: true,
          autoApprovePR: false,
          adminMerge: false,
          nativeLaunch: { command: 'open', app: 'Example.app' },
        }]);
        expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
        expect(streamingDetect.parseEcosystemFromPath).not.toHaveBeenCalled();
        expect(hasDeployScript).not.toHaveBeenCalled();
        expect(checkScripts).not.toHaveBeenCalled();
        expect(execGit).not.toHaveBeenCalled();
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('attaches isGitRepo on view=picker&includeGit=true for host-control callers without PM2 or disk script probes', async () => {
      const plainDir = mkdtempSync(join(tmpdir(), 'portos-picker-plain-'));
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-picker-git-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        appsService.getAllApps.mockResolvedValue([
          { id: 'plain', name: 'Plain', repoPath: plainDir, pm2ProcessNames: ['plain'] },
          { id: 'repo', name: 'Repo', repoPath: gitDir, pm2ProcessNames: ['repo'] },
          { id: 'gone', name: 'Gone', repoPath: join(plainDir, 'missing'), pm2ProcessNames: [] },
        ]);
        execGit.mockClear();

        const response = await request(app).get('/api/apps?view=picker&includeGit=true');

        expect(response.status).toBe(200);
        expect(Object.fromEntries(response.body.map(a => [a.id, a.isGitRepo]))).toEqual({
          plain: false, repo: true, gone: undefined,
        });
        expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
        expect(streamingDetect.parseEcosystemFromPath).not.toHaveBeenCalled();
        expect(hasDeployScript).not.toHaveBeenCalled();
        expect(checkScripts).not.toHaveBeenCalled();
        expect(execGit).toHaveBeenCalledTimes(2);
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('applies openApp to view=picker for non-host-control callers and skips Git probes even when includeGit=true', async () => {
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-picker-remote-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: gitDir });
        appsService.getAllApps.mockResolvedValue([{
          id: 'app-001', name: 'Test App', icon: 'package', appIconPath: join(gitDir, 'public', 'icon.png'), archived: false, type: 'express',
          repoPath: gitDir,
          jira: { enabled: true, projectKey: 'SECRET' },
          workTracker: 'jira',
          defaultUseWorktree: true,
          defaultOpenPR: false,
          defaultPrCompletion: 'draft',
          useAutoMerge: false,
          autoApprovePR: false,
          adminMerge: false,
          nativeLaunch: { command: 'open', app: 'Example.app' },
          pm2ProcessNames: ['test-app'],
        }]);

        const remoteApp = express();
        remoteApp.use((req, _res, next) => {
          Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
          next();
        });
        remoteApp.use(app);

        for (const [router, headers, query] of [
          [remoteApp, {}, '/api/apps?view=picker'],
          [remoteApp, {}, '/api/apps?view=picker&includeGit=true'],
          [app, { Authorization: 'Bearer mu1_example' }, '/api/apps?view=picker&includeGit=true'],
          [app, { Authorization: 'Bearer mv1_example' }, '/api/apps?view=picker&includeGit=true'],
        ]) {
          execGit.mockClear();
          const response = await callRoute(router, ['get', query], headers);
          expect(response.status).toBe(200);
          expect(response.body).toEqual([{
            id: 'app-001', name: 'Test App', icon: 'package', archived: false, type: 'express',
            jira: { enabled: true },
            workTracker: 'jira',
            defaultUseWorktree: true,
            defaultOpenPR: false,
            defaultPrCompletion: 'draft',
            useAutoMerge: false,
            autoApprovePR: false,
            adminMerge: false,
          }]);
          expect(response.body[0]).not.toHaveProperty('appIconPath');
          expect(response.body[0]).not.toHaveProperty('repoPath');
          expect(response.body[0]).not.toHaveProperty('nativeLaunch');
          expect(response.body[0]).not.toHaveProperty('isGitRepo');
          expect(execGit).not.toHaveBeenCalled();
          expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
        }
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('rejects invalid includeGit query values with 400', async () => {
      appsService.getAllApps.mockResolvedValue([]);
      const response = await request(app).get('/api/apps?view=picker&includeGit=maybe');
      expect(response.status).toBe(400);
    });

    it('reduces 50-app list payload size substantially for view=picker and view=nav compared to default', async () => {
      const mockApps = Array.from({ length: 50 }, (_, index) => ({
        id: `app-${String(index + 1).padStart(3, '0')}`,
        name: `Example Service ${index + 1}`,
        description: `Managed application ${index + 1} with build commands and process metadata`,
        icon: 'package',
        archived: false,
        type: 'express',
        repoPath: `/example/repos/service-${index + 1}`,
        pm2Home: `/example/pm2/service-${index + 1}`,
        pm2ProcessNames: [`service-${index + 1}-api`, `service-${index + 1}-ui`],
        processes: [
          { name: `service-${index + 1}-api`, ports: { api: 6000 + index } },
          { name: `service-${index + 1}-ui`, ports: { ui: 7000 + index } },
        ],
        buildCommand: 'npm run build && npm run verify',
        updateCommand: 'git pull --ff-only && npm ci',
        editorCommand: 'code .',
        jira: { enabled: index % 2 === 0, projectKey: `PROJ${index}`, boardId: 100 + index },
        datadog: { enabled: false, serviceName: `service-${index + 1}` },
        workTracker: 'github',
        defaultUseWorktree: true,
        defaultOpenPR: true,
        defaultPrCompletion: 'auto-merge',
        useAutoMerge: false,
        autoApprovePR: false,
        adminMerge: false,
        featurePriorities: [{ id: 'p0', label: 'Core workflow', paths: ['server/routes/**'] }],
        taskTypeOverrides: { 'code-quality': { enabled: true, interval: 86400000 } },
      }));
      const mockPm2 = mockApps.flatMap((a, index) => [
        { name: `service-${index + 1}-api`, status: 'online', cpu: 2.5, memory: 64_000_000, uptime: 123456, restarts: 0 },
        { name: `service-${index + 1}-ui`, status: 'online', cpu: 1.2, memory: 48_000_000, uptime: 123456, restarts: 0 },
      ]);
      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue(mockPm2);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);

      const [defaultRes, pickerRes, navRes] = await Promise.all([
        request(app).get('/api/apps'),
        request(app).get('/api/apps?view=picker'),
        request(app).get('/api/apps?view=nav'),
      ]);

      expect(defaultRes.status).toBe(200);
      expect(pickerRes.status).toBe(200);
      expect(navRes.status).toBe(200);

      const defaultBytes = Buffer.byteLength(JSON.stringify(defaultRes.body));
      const pickerBytes = Buffer.byteLength(JSON.stringify(pickerRes.body));
      const navBytes = Buffer.byteLength(JSON.stringify(navRes.body));
      expect(pickerBytes / defaultBytes).toBeLessThan(0.35);
      expect(navBytes / defaultBytes).toBeLessThan(0.2);
    });

    it('returns the metadata projection without invoking PM2 enrichment and preserves host-control filtering', async () => {
      const mockApps = [
        {
          id: 'app-001', name: 'Test App', icon: 'package', type: 'express',
          repoPath: '/example/app', pm2ProcessNames: ['test-app'],
          processes: [{ name: 'test-app', ports: { ui: 5555 } }],
          buildCommand: 'example build',
        },
        {
          id: 'app-002', name: 'Native App', icon: 'smartphone', type: 'ios-native',
          repoPath: '/example/ios', pm2ProcessNames: [],
        },
      ];
      appsService.getAllApps.mockResolvedValue(mockApps);

      const response = await request(app).get('/api/apps?view=metadata');
      expect(response.status).toBe(200);
      expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
      expect(response.body[0]).toMatchObject({
        id: 'app-001', name: 'Test App', uiPort: 5555, buildCommand: 'example build',
      });
      expect(response.body[0]).not.toHaveProperty('overallStatus');
      expect(response.body[1]).toMatchObject({ id: 'app-002', overallStatus: 'n/a' });

      const remoteResponse = await callRoute(app, ['get', '/api/apps?view=metadata'], { Authorization: 'Bearer mv1_example' });
      expect(remoteResponse.status).toBe(200);
      expect(remoteResponse.body[0]).not.toHaveProperty('repoPath');
      expect(remoteResponse.body[0]).not.toHaveProperty('buildCommand');
      expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
    });

    it('returns live PM2 status from GET /api/apps/status and preserves absent-vs-empty degradation', async () => {
      const mockApps = [
        { id: 'app-001', name: 'Test App', type: 'express', pm2ProcessNames: ['test-app'], processes: [] },
        { id: 'app-002', name: 'Native App', type: 'ios-native', pm2ProcessNames: [] },
      ];
      appsService.getAllApps.mockResolvedValue(mockApps);

      pm2Service.listProcessesStrict.mockResolvedValueOnce([{ name: 'test-app', status: 'online' }]);
      const online = await request(app).get('/api/apps/status');
      expect(online.status).toBe(200);
      expect(pm2Service.listProcessesStrict).toHaveBeenCalledWith(null, { timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS });
      expect(online.body).toEqual([
        { id: 'app-001', overallStatus: 'online', pm2Status: { 'test-app': expect.objectContaining({ status: 'online' }) }, degraded: false },
        { id: 'app-002', overallStatus: 'n/a', pm2Status: {}, degraded: false },
      ]);

      pm2Service.listProcessesStrict.mockResolvedValueOnce([]);
      const empty = await request(app).get('/api/apps/status');
      expect(empty.status).toBe(200);
      expect(empty.body[0]).toMatchObject({ id: 'app-001', overallStatus: 'not_started', degraded: false });

      pm2Service.listProcessesStrict.mockResolvedValueOnce(null);
      const degraded = await request(app).get('/api/apps/status');
      expect(degraded.status).toBe(200);
      expect(degraded.body[0]).toMatchObject({ id: 'app-001', overallStatus: 'unknown', degraded: true });
      expect(appsService.getAppById).not.toHaveBeenCalled();
    });

    it('returns the PM2-backed probe projection without the enriched body', async () => {
      appsService.getAllApps.mockResolvedValue([{
        id: 'app-001', name: 'Test App', icon: 'package', type: 'express',
        uiPort: 5555, apiPort: 5551, pm2ProcessNames: ['test-app'], processes: [],
      }]);
      pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'test-app', status: 'online' }]);

      const response = await request(app).get('/api/apps?view=probe');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([{
        id: 'app-001', name: 'Test App', icon: 'package', overallStatus: 'online',
        uiPort: 5555, apiPort: 5551, type: 'express',
      }]);
      expect(pm2Service.listProcessesStrict).toHaveBeenCalledTimes(1);
      expect(response.body[0].pm2Status).toBeUndefined();
    });

    it('skips hasDeployScript and checkScripts on GET /api/apps/status and GET /api/apps?view=probe while preserving them on list, metadata, and detail routes', async () => {
      const xcodeApp = { id: 'app-xcode', name: 'Xcode App', type: 'xcode', repoPath: '/tmp/xcode-app', pm2ProcessNames: [] };
      const webApp = { id: 'app-web', name: 'Web App', type: 'express', repoPath: '/tmp/web-app', pm2ProcessNames: ['web'], processes: [{ name: 'web', ports: { ui: 5173 } }] };
      appsService.getAllApps.mockResolvedValue([xcodeApp, webApp]);
      appsService.getAppById.mockResolvedValue(xcodeApp);
      pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'web', status: 'online' }]);
      hasDeployScript.mockResolvedValue(true);
      checkScripts.mockResolvedValue({
        missing: [{ name: 'take_screenshots_macos.sh', description: 'macOS screenshot automation' }],
        present: [{ name: 'deploy.sh', description: 'TestFlight deployment', path: 'deploy.sh' }],
      });
      try {
        const statusRes = await request(app).get('/api/apps/status');
        expect(statusRes.status).toBe(200);
        expect(hasDeployScript).not.toHaveBeenCalled();
        expect(checkScripts).not.toHaveBeenCalled();

        const probeRes = await request(app).get('/api/apps?view=probe');
        expect(probeRes.status).toBe(200);
        expect(hasDeployScript).not.toHaveBeenCalled();
        expect(checkScripts).not.toHaveBeenCalled();

        const metadataRes = await request(app).get('/api/apps?view=metadata');
        expect(metadataRes.status).toBe(200);
        expect(metadataRes.body[0].hasDeployScript).toBe(true);
        expect(metadataRes.body[0].xcodeScripts.present).toHaveLength(1);
        expect(hasDeployScript).toHaveBeenCalledTimes(2);
        expect(checkScripts).toHaveBeenCalledTimes(2);

        hasDeployScript.mockClear();
        checkScripts.mockClear();
        const detailRes = await request(app).get('/api/apps/app-xcode');
        expect(detailRes.status).toBe(200);
        expect(detailRes.body.hasDeployScript).toBe(true);
        expect(detailRes.body.xcodeScripts.present).toHaveLength(1);
        expect(hasDeployScript).toHaveBeenCalledTimes(1);
        expect(checkScripts).toHaveBeenCalledTimes(1);
      } finally {
        hasDeployScript.mockResolvedValue(false);
        checkScripts.mockResolvedValue({ missing: [], present: [] });
      }
    });

    it('makes zero Git calls for a peer probe even with configured checkouts', async () => {
      const gitDir = mkdtempSync(join(tmpdir(), 'portos-probe-git-'));
      try {
        appsService.getAllApps.mockResolvedValue([{
          id: 'repo', name: 'Repo', type: 'express', repoPath: gitDir, pm2ProcessNames: ['repo'], processes: [],
        }]);
        pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'repo', status: 'online' }]);
        streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [] });

        const response = await request(app).get('/api/apps?view=probe');

        expect(response.status).toBe(200);
        expect(response.body[0]).toMatchObject({ id: 'repo', overallStatus: 'online' });
        expect(response.body[0]).not.toHaveProperty('isGitRepo');
        expect(execGit).not.toHaveBeenCalled();
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    it('reads PM2 only for apps that use it, once per distinct home', async () => {
      appsService.getAllApps.mockResolvedValue([
        { id: 'native', name: 'Native', type: 'macos-native', pm2ProcessNames: [] },
        { id: 'a', name: 'A', type: 'express', pm2ProcessNames: ['a'], processes: [] },
        { id: 'b', name: 'B', type: 'express', pm2ProcessNames: ['b'], processes: [] },
        { id: 'c', name: 'C', type: 'express', pm2Home: '/example/pm2', pm2ProcessNames: ['c'], processes: [] },
        { id: 'native2', name: 'Native2', type: 'xcode', pm2Home: '/example/unused', pm2ProcessNames: [] },
      ]);
      pm2Service.listProcessesStrict.mockResolvedValue([]);

      await request(app).get('/api/apps?view=probe');
      expect(pm2Service.listProcessesStrict.mock.calls.map(([home]) => home ?? null).sort()).toEqual(['/example/pm2', null]);

      pm2Service.listProcessesStrict.mockClear();
      appsService.getAllApps.mockResolvedValue([{ id: 'native', name: 'Native', type: 'swift', pm2ProcessNames: [] }]);
      const response = await request(app).get('/api/apps?view=probe');
      expect(response.body[0].overallStatus).toBe('n/a');
      expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
    });

    it('does not advertise the loopback-only Eidoverse port to peers', async () => {
      appsService.getAllApps.mockResolvedValue([{
        id: 'app-001', name: 'Example World', type: 'bun',
        uiPort: 8940, apiPort: 8940, pm2ProcessNames: ['eidoverse-worlds'], processes: [],
      }]);
      pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'eidoverse-worlds', status: 'online' }]);

      const response = await request(app).get('/api/apps?view=probe');

      expect(response.body[0]).toMatchObject({ id: 'app-001', overallStatus: 'online', uiPort: null });
    });

    it('returns compact quality summaries without reading PM2 status', async () => {
      const registeredApp = { id: 'app-001', name: 'Test App', type: 'express' };
      appsService.getAllApps.mockResolvedValue([registeredApp]);
      enrichAppsWithQuality.mockResolvedValueOnce([{
        ...registeredApp,
        quality: { score: null, ratedCategories: 0, categories: [{ assessedAt: '2026-11-01', summary: 'Audit evidence' }] },
      }]);

      const response = await request(app).get('/api/apps/quality/summaries');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([{ id: 'app-001', quality: { score: null, ratedCategories: 0, hasAssessments: true } }]);
      expect(pm2Service.listProcessesStrict).not.toHaveBeenCalled();
    });

    it('keeps quality reports off peer probes and returns them only for explicit local UI reads', async () => {
      appsService.getAllApps.mockResolvedValue([{ id: 'portos-default', name: 'PortOS', type: 'ios-native', repoPath: '/tmp/test' }]);
      const peer = await request(app).get('/api/apps');
      expect(peer.body[0].quality).toBeUndefined();
      expect(enrichAppsWithQuality).not.toHaveBeenCalled();
      const local = await request(app).get('/api/apps?includeQuality=true');
      expect(local.body[0].quality).toEqual({ score: 75 });
      // A list must not start one forge read per app; the detail read below may.
      await enrichAppsWithQuality.mock.lastCall[1].readLaneIssues({ id: 'portos-default' }, { after: 1 });
      expect(readLaneIssues).toHaveBeenLastCalledWith({ id: 'portos-default' }, { after: 1, saved: true });
      const invalid = await request(app).get('/api/apps?includeQuality=anything');
      expect(invalid.status).toBe(400);
      const invalidView = await request(app).get('/api/apps?view=anything');
      expect(invalidView.status).toBe(400);
      appsService.getAppById.mockResolvedValue({ id: 'portos-default', name: 'PortOS', type: 'ios-native' });
      const detail = await request(app).get('/api/apps/portos-default?includeQuality=true');
      expect(detail.body.quality).toEqual({ score: 75 });
      expect(enrichAppsWithQuality).toHaveBeenLastCalledWith(
        [expect.objectContaining({ id: 'portos-default' })],
        expect.objectContaining({ freshPeerPull: true, readLaneIssues }),
      );
      const history = await request(app).get('/api/apps/portos-default/quality-history?days=90');
      expect(history.status).toBe(200);
      expect(getAppQualityHistory).toHaveBeenCalledWith({ id: 'portos-default', name: 'PortOS', type: 'ios-native' }, 90);
      expect((await request(app).get('/api/apps/portos-default/quality-history?days=9999')).status).toBe(400);
      // Lane health (#12088) is a forge read on request for the loaded app, never cached on the record.
      const laneHealth = await request(app).get('/api/apps/portos-default/lane-health');
      expect(laneHealth.status).toBe(200);
      expect(laneHealth.body).toEqual({ available: true, windowDays: 60, lanes: [] });
      expect(getAppLaneHealth).toHaveBeenCalledWith({ id: 'portos-default', name: 'PortOS', type: 'ios-native' }, { refresh: false });
      await request(app).get('/api/apps/portos-default/lane-health?refresh=1');
      expect(getAppLaneHealth).toHaveBeenLastCalledWith({ id: 'portos-default', name: 'PortOS', type: 'ios-native' }, { refresh: true });
      appsService.getAppById.mockResolvedValueOnce(null);
      expect((await request(app).get('/api/apps/missing/lane-health')).status).toBe(404);
    });

    it('should handle apps with no PM2 processes', async () => {
      const mockApps = [
        { id: 'app-001', name: 'Test App', pm2ProcessNames: [], repoPath: '/tmp/test' }
      ];

      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue([]);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body[0].overallStatus).toBe('not_started');
    });

    it('reports unknown + degraded (not not_started) when the PM2 read fails', async () => {
      const mockApps = [
        { id: 'app-001', name: 'Test App', pm2ProcessNames: ['test-app'], repoPath: '/tmp/test' }
      ];

      appsService.getAllApps.mockResolvedValue(mockApps);
      // Strict read returns null on a failed PM2 read — must not collapse into
      // a confident "not started."
      pm2Service.listProcessesStrict.mockResolvedValue(null);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(pm2Service.listProcessesStrict).toHaveBeenCalledWith(null, { timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS });
      expect(response.body[0].overallStatus).toBe('unknown');
      expect(response.body[0].degraded).toBe(true);
      expect(response.body[0].pm2Status['test-app'].status).toBe('unknown');
    });

    it('should return empty array when no apps exist', async () => {
      appsService.getAllApps.mockResolvedValue([]);
      pm2Service.listProcessesStrict.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body).toHaveLength(0);
    });
  });

  describe('GET /api/apps/:id', () => {
    it('should return app by ID', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'test-app', status: 'online' }]);

      const response = await request(app).get('/api/apps/app-001');

      expect(response.status).toBe(200);
      expect(response.body.id).toBe('app-001');
      expect(response.body.pm2Status).toBeDefined();
    });

    it('returns degraded + unknown when the PM2 status read fails', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      // The strict read returns null on a failed read — must surface as
      // degraded, not collapse into a confident not_started.
      pm2Service.listProcessesStrict.mockResolvedValue(null);

      const response = await request(app).get('/api/apps/app-001');

      expect(response.status).toBe(200);
      expect(response.body.overallStatus).toBe('unknown');
      expect(response.body.degraded).toBe(true);
    });

    it('reports a crashed (errored) process as error, not degraded', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App', pm2ProcessNames: ['test-app'] });
      pm2Service.listProcessesStrict.mockResolvedValue([{ name: 'test-app', status: 'errored' }]);

      const response = await request(app).get('/api/apps/app-001');

      expect(response.status).toBe(200);
      expect(response.body.overallStatus).toBe('error');
      expect(response.body.degraded).toBe(false);
    });

    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).get('/api/apps/app-999');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/apps', () => {
    it('should create a new app', async () => {
      const newApp = {
        name: 'New App',
        repoPath: '/path/to/repo'
      };
      appsService.createApp.mockResolvedValue({ id: 'app-001', ...newApp });

      const response = await request(app)
        .post('/api/apps')
        .send(newApp);

      expect(response.status).toBe(201);
      expect(response.body.id).toBe('app-001');
      expect(appRecord.safeParse(response.body)).toMatchObject({ success: true });
      expect(appsService.createApp).toHaveBeenCalledWith(expect.objectContaining({ name: 'New App' }));
      expect(appsService.notifyAppsChanged).toHaveBeenCalledWith('create', 'app-001');
    });

    it('forwards tlsPort, processes, pm2Home, publishQualitySnapshot, datadog, and empty pm2ProcessNames through validation', async () => {
      const payload = {
        name: 'Full App',
        repoPath: '/path/to/repo',
        type: 'express',
        tlsPort: 5443,
        processes: [{ name: 'web', port: 3000, ports: { ui: 3000 } }],
        pm2Home: '/tmp/custom-pm2',
        publishQualitySnapshot: true,
        datadog: { enabled: true, instanceId: 'dd-1', serviceName: 'full-app', environment: 'prod' },
        pm2ProcessNames: [],
      };
      appsService.createApp.mockResolvedValue({ id: 'app-002', ...payload, pm2ProcessNames: ['full-app'] });

      const response = await request(app).post('/api/apps').send(payload);

      expect(response.status).toBe(201);
      expect(appsService.createApp).toHaveBeenCalledWith(expect.objectContaining(payload));
      expect(response.body).toMatchObject({
        id: 'app-002',
        tlsPort: 5443,
        processes: payload.processes,
        pm2Home: '/tmp/custom-pm2',
        publishQualitySnapshot: true,
        datadog: payload.datadog,
        pm2ProcessNames: ['full-app'],
      });
    });

    it('should return 400 if validation fails', async () => {
      // Missing required fields
      const response = await request(app)
        .post('/api/apps')
        .send({});

      expect(response.status).toBe(400);
    });

    it('rejects editorCommand with extra arguments or flags', async () => {
      const response = await request(app)
        .post('/api/apps')
        .send({ name: 'Test', repoPath: '/path/to/repo', editorCommand: 'vim -u NONE -es -S marker.vim' });

      expect(response.status).toBe(400);
      expect(appsService.createApp).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/apps/:id', () => {
    it('gets Docker ready when the sandbox or contribution mode changes, and still saves when that fails', async () => {
      const saved = { id: 'app-001', name: 'Example', sandbox: 'docker' };
      appsService.updateApp.mockResolvedValue(saved);
      const put = (body) => request(app).put('/api/apps/app-001').send(body);

      expect((await put({ name: 'Renamed' })).status).toBe(200);
      expect(sandbox.reconcileAppSandbox).not.toHaveBeenCalled();

      expect((await put({ contributionMode: 'upstream' })).status).toBe(200);
      expect(sandbox.allowContainment).not.toHaveBeenCalled();
      expect(sandbox.reconcileAppSandbox).toHaveBeenLastCalledWith(saved);

      sandbox.allowContainment.mockRejectedValueOnce(new Error('settings unreadable'));
      expect((await put({ sandbox: 'docker' })).body).toEqual(saved);
      expect((await put({ sandbox: 'vm' })).status).toBe(400);

      // Leaving the sandbox counts as a change; an app that was never in it leaves Docker alone.
      sandbox.reconcileAppSandbox.mockClear();
      const plain = { id: 'app-001', name: 'Example', contributionMode: 'origin' };
      appsService.updateApp.mockResolvedValue(plain);
      appsService.getAppById.mockResolvedValueOnce(plain);
      await put({ sandbox: null });
      expect(sandbox.reconcileAppSandbox).not.toHaveBeenCalled();
      appsService.getAppById.mockResolvedValueOnce(saved);
      await put({ sandbox: null });
      expect(sandbox.reconcileAppSandbox).toHaveBeenCalledOnce();
    });

    it('should update an app', async () => {
      const updates = { name: 'Updated Name' };
      appsService.updateApp.mockResolvedValue({ id: 'app-001', name: 'Updated Name' });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send(updates);

      expect(response.status).toBe(200);
      expect(appsService.updateApp).toHaveBeenCalledWith('app-001', expect.objectContaining({ name: 'Updated Name' }));
      expect(appsService.notifyAppsChanged).toHaveBeenCalledWith('update', 'app-001');
    });

    it('passes the validated featurePriorities through and rejects a malformed array without writing', async () => {
      const featurePriorities = [{ id: 'checkout', label: 'Checkout', paths: ['src/checkout/**'], priority: 'P0' }];
      appsService.updateApp.mockResolvedValue({ id: 'app-001', name: 'App', featurePriorities });

      const ok = await request(app).put('/api/apps/app-001').send({ featurePriorities });
      expect(ok.status).toBe(200);
      expect(appsService.updateApp).toHaveBeenCalledWith('app-001', { featurePriorities });
      expect(ok.body.featurePriorities).toEqual(featurePriorities);

      appsService.updateApp.mockClear();
      const bad = await request(app).put('/api/apps/app-001').send({ featurePriorities: [{ ...featurePriorities[0], paths: ["src/it's"] }] });
      expect(bad.status).toBe(400);
      expect(appsService.updateApp).not.toHaveBeenCalled();
    });

    it('rejects editorCommand with Windows metacharacters or flags on update', async () => {
      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ editorCommand: 'code %WINDIR% ^arg' });

      expect(response.status).toBe(400);
      expect(appsService.updateApp).not.toHaveBeenCalled();
    });

    it('should return 404 if app not found', async () => {
      appsService.updateApp.mockResolvedValue(null);

      const response = await request(app)
        .put('/api/apps/app-999')
        .send({ name: 'Test' });

      expect(response.status).toBe(404);
    });

    it('merges taskTypeOverrides through the per-task write path, and only when sent', async () => {
      appsService.updateApp.mockResolvedValue({ id: 'app-001', name: 'App' });
      appsService.updateAppTaskTypeOverrides.mockResolvedValue({ id: 'app-001', taskTypeOverrides: { 'claim-issue': { enabled: true } } });

      expect((await request(app).put('/api/apps/app-001').send({ name: 'App' })).status).toBe(200);
      expect(appsService.updateAppTaskTypeOverrides).not.toHaveBeenCalled();

      const response = await request(app).put('/api/apps/app-001').send({ taskTypeOverrides: { 'claim-issue': { interval: '0 12 * * *' } } });
      expect(response.status).toBe(200);
      expect(appsService.updateApp).toHaveBeenLastCalledWith('app-001', {});
      expect(appsService.updateAppTaskTypeOverrides).toHaveBeenCalledExactlyOnceWith('app-001', { 'claim-issue': { interval: '0 12 * * *' } });
      expect(response.body.taskTypeOverrides).toEqual({ 'claim-issue': { enabled: true } });
    });

    it('writes changed ports back to the ecosystem config (source of truth)', async () => {
      // repoPath must exist on disk so the pathExists guard passes.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 5173, uiPort: 5174 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'a', ports: { api: 5173, ui: 5174 } }] });
      appsService.updateApp.mockResolvedValue({ ...mockApp, apiPort: 6000, uiPort: 6001 });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ apiPort: 6000, uiPort: 6001 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).toHaveBeenCalledWith(
        process.cwd(),
        expect.arrayContaining([
          { processName: 'a', label: 'api', oldPort: 5173, newPort: 6000 },
          { processName: 'a', label: 'ui', oldPort: 5174, newPort: 6001 },
        ])
      );
    });

    it('does not write to the ecosystem config when no port changed', async () => {
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 5173 };
      appsService.getAppById.mockResolvedValue(mockApp);
      appsService.updateApp.mockResolvedValue({ ...mockApp, name: 'Renamed' });

      await request(app).put('/api/apps/app-001').send({ name: 'Renamed' });

      expect(streamingDetect.writeEcosystemPortEdits).not.toHaveBeenCalled();
    });

    it('persists a shared-value port change via the per-process-targeted rewrite', async () => {
      // Distinct labels sharing a value must remain independently editable.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'srv', ports: { api: 6000, ui: 6000 } }] });
      appsService.updateApp.mockResolvedValue({ ...mockApp, uiPort: 7000 });

      const response = await request(app).put('/api/apps/app-001').send({ uiPort: 7000 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).toHaveBeenCalledWith(
        process.cwd(),
        [{ processName: 'srv', label: 'ui', oldPort: 6000, newPort: 7000 }]
      );
      expect(appsService.updateApp).toHaveBeenCalled();
    });

    it('targets every process in a multi-port PUT, including distinct and shared values', async () => {
      // Both requested labels retain their process identity in one atomic batch.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000, devUiPort: 5556 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({
        processes: [
          { name: 'srv', ports: { api: 6000, ui: 6000 } },
          { name: 'srv-ui', ports: { devUi: 5556 } }
        ]
      });
      appsService.updateApp.mockResolvedValue({ ...mockApp, uiPort: 7000, devUiPort: 7001 });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ uiPort: 7000, devUiPort: 7001 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).toHaveBeenCalledWith(
        process.cwd(),
        [{ processName: 'srv', label: 'ui', oldPort: 6000, newPort: 7000 },
          { processName: 'srv-ui', label: 'devUi', oldPort: 5556, newPort: 7001 }]
      );
      expect(appsService.updateApp).toHaveBeenCalled();
    });

    it('rejects (422) a shared-value port change the targeted rewrite cannot apply', async () => {
      // Shared value, but the targeted rewrite finds no matching literal to
      // change (e.g. derived from a const outside the block) → unapplied → 422.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'srv', ports: { api: 6000, ui: 6000 } }] });
      streamingDetect.writeEcosystemPortEdits.mockResolvedValueOnce({
        file: 'ecosystem.config.cjs', changed: false, applied: [],
        unapplied: [{ processName: 'srv', label: 'ui', oldPort: 6000, newPort: 7000 }]
      });

      const response = await request(app).put('/api/apps/app-001').send({ uiPort: 7000 });

      expect(response.status).toBe(422);
      expect(appsService.updateApp).not.toHaveBeenCalled();
    });

    it('ignores a submitted uiPort on a derived (served-by-API) app and pins it to the derived value', async () => {
      // App has an API process + Vite dev UI but no literal ports.ui, so the
      // displayed uiPort is derived (= apiPort). The drawer submits all fields
      // and never syncs the UI field to a changed API field, so a stale/echoed
      // or even hand-typed uiPort can't be distinguished from a deliberate
      // (impossible) independent UI change. The route ignores the submitted
      // value: no config write for the UI port, no 422, and the stored uiPort is
      // pinned to the derived value so it keeps tracking the API port.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000, devUiPort: 5556 };
      appsService.getAppById.mockResolvedValue(mockApp);
      // Parser yields api + devUi only; ui is derived from api (served-by-API).
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({
        processes: [{ name: 'srv', ports: { api: 6000, devUi: 5556 } }]
      });
      appsService.updateApp.mockResolvedValue({ ...mockApp });

      const response = await request(app).put('/api/apps/app-001').send({ uiPort: 7000 });

      expect(response.status).toBe(200);
      // No API port change → no config rewrite for the (ignored) UI port.
      expect(streamingDetect.writeEcosystemPortEdits).not.toHaveBeenCalled();
      // Stored uiPort pinned to the derived value (= unchanged apiPort 6000),
      // NOT the submitted 7000.
      const updateArg = appsService.updateApp.mock.calls[0][1];
      expect(updateArg.uiPort).toBe(6000);
    });

    it('strips the echoed derived uiPort so it is never persisted as an explicit field', async () => {
      // Same served-by-API shape; the modal echoes the derived uiPort (6000)
      // unchanged on a rename. That must NOT 422, but it also must NOT be stored
      // as a STALE explicit uiPort — the route pins it to the current derived
      // value so it keeps tracking apiPort instead of freezing.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000, devUiPort: 5556 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({
        processes: [{ name: 'srv', ports: { api: 6000, devUi: 5556 } }]
      });
      appsService.updateApp.mockResolvedValue({ ...mockApp, name: 'Renamed' });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ name: 'Renamed', uiPort: 6000 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).not.toHaveBeenCalled();
      // uiPort pinned to the derived value (= unchanged apiPort 6000) so a stale
      // stored value can't survive the merge.
      const updateArg = appsService.updateApp.mock.calls[0][1];
      expect(updateArg.uiPort).toBe(6000);
      expect(updateArg.name).toBe('Renamed');
    });

    it('changing apiPort on a served-by-API app (UI following the new API port) persists the API port and pins uiPort to the new derived value', async () => {
      // The derived UI follows the new API port rather than preserving a stale registry value.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000, devUiPort: 5556 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({
        processes: [{ name: 'srv', ports: { api: 6000, devUi: 5556 } }]
      });
      appsService.updateApp.mockResolvedValue({ ...mockApp, apiPort: 7000, uiPort: 7000 });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ apiPort: 7000, uiPort: 7000 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).toHaveBeenCalledWith(
        process.cwd(),
        [{ processName: 'srv', label: 'api', oldPort: 6000, newPort: 7000 }]
      );
      const updateArg = appsService.updateApp.mock.calls[0][1];
      expect(updateArg.uiPort).toBe(7000); // pinned to new derived value
      expect(updateArg.apiPort).toBe(7000);
    });

    it('accepts the common API-only edit (drawer echoes the stale derived uiPort) and pins uiPort to the new API port', async () => {
      // The drawer submits all fields and does NOT sync the UI field when the
      // API field changes, so a normal API-only edit arrives as
      // { apiPort: 7000, uiPort: 6000 (old derived) }. The stored
      // uiPort is pinned to the NEW derived value (7000), not the echoed 6000.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 6000, uiPort: 6000, devUiPort: 5556 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({
        processes: [{ name: 'srv', ports: { api: 6000, devUi: 5556 } }]
      });
      appsService.updateApp.mockResolvedValue({ ...mockApp, apiPort: 7000, uiPort: 7000 });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ apiPort: 7000, uiPort: 6000 });

      expect(response.status).toBe(200);
      // API port persisted; the stale echoed UI port is ignored, not remapped.
      expect(streamingDetect.writeEcosystemPortEdits).toHaveBeenCalledWith(
        process.cwd(),
        [{ processName: 'srv', label: 'api', oldPort: 6000, newPort: 7000 }]
      );
      const updateArg = appsService.updateApp.mock.calls[0][1];
      expect(updateArg.uiPort).toBe(7000); // pinned to NEW derived value, not echoed 6000
      expect(updateArg.apiPort).toBe(7000);
    });

    it('does not reject a non-port edit on an app whose top-level ports are not stored (derived)', async () => {
      // apps.json has no apiPort/uiPort (derived from processes); a rename
      // submits the echoed display values. Those must not read as port changes.
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd() };
      appsService.getAppById.mockResolvedValue(mockApp);
      // Config currently serves these derived ports; the modal echoes them back.
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'a', ports: { api: 5555, ui: 5556 } }] });
      appsService.updateApp.mockResolvedValue({ ...mockApp, name: 'Renamed' });

      const response = await request(app)
        .put('/api/apps/app-001')
        .send({ name: 'Renamed', apiPort: 5555, uiPort: 5556 });

      expect(response.status).toBe(200);
      expect(streamingDetect.writeEcosystemPortEdits).not.toHaveBeenCalled();
      expect(appsService.updateApp).toHaveBeenCalled();
    });

    it('rejects (422) when the port literal is not found in the config (changed:false)', async () => {
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 5173 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'a', ports: { api: 5173 } }] });
      streamingDetect.writeEcosystemPortEdits.mockResolvedValueOnce({ file: 'ecosystem.config.cjs', changed: false, applied: [], unapplied: [] });

      const response = await request(app).put('/api/apps/app-001').send({ apiPort: 6000 });

      expect(response.status).toBe(422);
      expect(appsService.updateApp).not.toHaveBeenCalled();
    });

    it('fails the request (and does not update the registry) when the config write throws', async () => {
      const mockApp = { id: 'app-001', name: 'App', type: 'node', repoPath: process.cwd(), apiPort: 5173 };
      appsService.getAppById.mockResolvedValue(mockApp);
      streamingDetect.parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'a', ports: { api: 5173 } }] });
      streamingDetect.writeEcosystemPortEdits.mockRejectedValueOnce(new Error('EACCES'));

      const response = await request(app).put('/api/apps/app-001').send({ apiPort: 6000 });

      expect(response.status).toBeGreaterThanOrEqual(500);
      // Registry write must not happen after a failed canonical-config write.
      expect(appsService.updateApp).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/apps/:id', () => {
    beforeEach(() => {
      appsService.getAppById.mockImplementation(async id => id === 'app-001' ? { id, name: 'Example' } : null);
      getAppRemovalPreview.mockResolvedValue({ remainingCount: 0, inventoryUnavailable: false });
    });

    it.each([{ remainingCount: 2, inventoryUnavailable: false }, { remainingCount: 0, inventoryUnavailable: true }])(
      'requires a deliberate override when inventory is not clear: %o', async preview => {
        getAppRemovalPreview.mockResolvedValue(preview);
        appsService.deleteApp.mockResolvedValue(true);
        expect((await request(app).get('/api/apps/app-001/removal-preview')).body).toEqual(preview);

        const blocked = await request(app).delete('/api/apps/app-001');
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('APP_REMOVAL_WORKTREES_PENDING');
        expect(appsService.deleteApp).not.toHaveBeenCalled();
        expect(removeAppBranchReconcileTracking).not.toHaveBeenCalled();

        const allowed = await request(app).delete('/api/apps/app-001?acknowledgeWorktrees=true');
        expect(allowed.status).toBe(204);
        expect(appsService.deleteApp).toHaveBeenCalledWith('app-001');
        expect(removeAppBranchReconcileTracking).toHaveBeenCalledWith('app-001');
      }
    );

    it('should delete an app', async () => {
      appsService.deleteApp.mockResolvedValue(true);

      const response = await request(app).delete('/api/apps/app-001');

      expect(response.status).toBe(204);
      expect(appsService.deleteApp).toHaveBeenCalledWith('app-001');
      expect(appsService.notifyAppsChanged).toHaveBeenCalledWith('delete', 'app-001');
    });

    it('should return 404 if app not found', async () => {
      appsService.deleteApp.mockResolvedValue(false);

      const response = await request(app).delete('/api/apps/app-999');

      expect(response.status).toBe(404);
    });

    it('should return 403 when deleting PortOS baseline app', async () => {
      const response = await request(app).delete('/api/apps/portos-default');

      expect(response.status).toBe(403);
      expect(appsService.deleteApp).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/apps/:id/archive', () => {
    it('should return 403 when archiving PortOS baseline app', async () => {
      const response = await request(app).post('/api/apps/portos-default/archive');

      expect(response.status).toBe(403);
      expect(appsService.archiveApp).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/apps - devUiPort enrichment', () => {
    it('should include devUiPort derived from process ports.devUi', async () => {
      const mockApps = [{
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app'],
        repoPath: '/tmp/test',
        processes: [{ name: 'test-app', ports: { devUi: 5554 } }]
      }];
      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body[0].devUiPort).toBe(5554);
    });

    it('should derive uiPort from apiPort when app has devUi but no ui process', async () => {
      const mockApps = [{
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-api', 'test-ui'],
        repoPath: '/tmp/test',
        processes: [
          { name: 'test-api', ports: { api: 5551 } },
          { name: 'test-ui', ports: { devUi: 5550 } }
        ]
      }];
      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body[0].uiPort).toBe(5551);
      expect(response.body[0].devUiPort).toBe(5550);
      expect(response.body[0].apiPort).toBe(5551);
    });

    it('should use explicit devUiPort over derived value', async () => {
      const mockApps = [{
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app'],
        repoPath: '/tmp/test',
        devUiPort: 4444,
        processes: [{ name: 'test-app', ports: { devUi: 5554 } }]
      }];
      appsService.getAllApps.mockResolvedValue(mockApps);
      pm2Service.listProcessesStrict.mockResolvedValue([]);

      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(200);
      expect(response.body[0].devUiPort).toBe(4444);
    });
  });
});
