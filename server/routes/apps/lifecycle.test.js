import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The lifecycle route 400s when an app's repoPath does not exist, so these
// fixtures need a real directory. REAL_DIR is NOT one on Windows — it resolves to
// <cwd-drive>:\\tmp, present on some machines by accident and absent on the CI
// runner, which is why this suite passed locally and 400'd there.
const REAL_DIR = tmpdir();
import lifecycleRoutes from './lifecycle.js';
import { authGate, hostControlRouteGate } from '../../services/authGate.js';
import { eidoverseStartCommand } from '../../lib/eidoverse/eidoverseStartCommand.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../../lib/portosAuthCore.js';

// The real authGate, pinned to a password-free install so the developer's own
// settings cannot change what the host-control cases below observe.
vi.mock('../../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn().mockResolvedValue(false),
}));

// Mock the services this router touches. appBuilder is intentionally NOT mocked
// so the build-command validation branch (INVALID_BUILD_COMMAND) runs for real.
vi.mock('../../services/apps.js', () => ({
  getAllApps: vi.fn(),
  getAppById: vi.fn(),
  updateApp: vi.fn(),
  notifyAppsChanged: vi.fn(),
  PORTOS_APP_ID: 'portos-default'
}));

vi.mock('../../services/pm2.js', () => ({
  getAppStatus: vi.fn(),
  getAppStatusStrict: vi.fn(),
  startFromEcosystem: vi.fn(),
  relaunchFromEcosystem: vi.fn(),
  startWithCommand: vi.fn(),
  deleteApp: vi.fn(),
  stopApp: vi.fn(),
  restartApp: vi.fn(),
  restartFromEcosystem: vi.fn(),
  getLogs: vi.fn()
}));

vi.mock('../../services/history.js', () => ({
  logAction: vi.fn()
}));

vi.mock('../../services/streamingDetect.js', () => ({
  parseEcosystemFromPath: vi.fn(),
}));
vi.mock('../../services/appRuntime/lifecycleCommands.js', async importOriginal => ({
  ...await importOriginal(), operateAppLifecycle: vi.fn(),
}));

vi.mock('../../services/appUpdater.js', () => ({
  updateApp: vi.fn()
}));

vi.mock('../../services/appIconDetect.js', () => ({
  detectAppIcon: vi.fn(),
  isUsableSvg: vi.fn().mockResolvedValue(true),
  // Tests store synthetic paths; treat a non-empty one as already inside the repo.
  resolveContainedIcon: vi.fn(async (_repoPath, iconPath) => iconPath || null)
}));

import * as appsService from '../../services/apps.js';
import * as pm2Service from '../../services/pm2.js';
import { claimRepoOperation, endRepoOperation } from '../../services/appOperations.js';
import { operateAppLifecycle } from '../../services/appRuntime/lifecycleCommands.js';
import * as history from '../../services/history.js';
import { parseEcosystemFromPath } from '../../services/streamingDetect.js';

describe('Apps Lifecycle Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/apps', lifecycleRoutes);
    app.use(errorMiddleware);
    vi.clearAllMocks();
  });

  it.each(['start', 'stop', 'restart'])('uses native commands for %s without passing control to PM2', async action => {
    const external = { id: 'app-001', name: 'Example app', type: 'express', repoPath: REAL_DIR,
      pm2ProcessNames: ['old-app'], lifecycle: { statusPort: 3000 } };
    appsService.getAppById.mockResolvedValue(external);
    operateAppLifecycle.mockResolvedValue({ success: true });
    const response = await request(app).post(`/api/apps/app-001/${action}`);
    expect(response.status).toBe(200);
    expect(operateAppLifecycle).toHaveBeenCalledExactlyOnceWith(external, action);
    expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    expect(pm2Service.relaunchFromEcosystem).not.toHaveBeenCalled();
    expect(pm2Service.stopApp).not.toHaveBeenCalled();
    expect(pm2Service.restartFromEcosystem).not.toHaveBeenCalled();
  });

  it('does not stop an app while an update owns its checkout', async () => {
    const appRecord = { id: 'app-001', name: 'Example app', repoPath: REAL_DIR, lifecycle: { statusPort: 3000 } };
    appsService.getAppById.mockResolvedValue(appRecord);
    const claim = claimRepoOperation(REAL_DIR, 'update');
    try {
      expect(claim.ok).toBe(true);
      const response = await request(app).post('/api/apps/app-001/stop');
      expect(response.status).toBe(409);
      expect(operateAppLifecycle).not.toHaveBeenCalled();
    } finally {
      endRepoOperation(claim.resource, claim.operation);
    }
  });

  describe('native launch target', () => {
    const mockApp = {
      id: 'app-001',
      name: 'Mixed App',
      type: 'express',
      repoPath: REAL_DIR,
      pm2ProcessNames: ['mixed-web'],
      nativeLaunch: {
        label: 'Godot',
        command: './scripts/game run',
        processName: 'mixed-game'
      }
    };

    it('launches the native target without replacing the web lifecycle', async () => {
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatus.mockResolvedValue({ status: 'stopped' });
      pm2Service.deleteApp.mockResolvedValue({ success: true });
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/native-launch');

      expect(response.status).toBe(200);
      expect(response.body.processName).toBe('mixed-game');
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'mixed-game', REAL_DIR, './scripts/game run', { autorestart: false }
      );
      expect(pm2Service.deleteApp).toHaveBeenCalledWith('mixed-game', undefined);
      expect(pm2Service.deleteApp.mock.invocationCallOrder[0])
        .toBeLessThan(pm2Service.startWithCommand.mock.invocationCallOrder[0]);
      expect(pm2Service.startFromEcosystem).not.toHaveBeenCalled();
      expect(history.logAction).toHaveBeenCalledWith(
        'native-launch',
        'app-001',
        'Mixed App',
        { processName: 'mixed-game', label: 'Godot' },
        true
      );
    });

    it('starts the native target in the app\'s own PM2 home', async () => {
      appsService.getAppById.mockResolvedValue({ ...mockApp, pm2Home: join(REAL_DIR, 'example-pm2') });
      pm2Service.getAppStatus.mockResolvedValue({ status: 'stopped' });
      pm2Service.deleteApp.mockResolvedValue({ success: true });
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/native-launch');

      expect(response.status).toBe(200);
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'mixed-game', REAL_DIR, './scripts/game run', { autorestart: false, pm2Home: join(REAL_DIR, 'example-pm2') }
      );
    });

    it('does not open a second native window while one is launching', async () => {
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatus.mockResolvedValue({ status: 'launching' });

      const response = await request(app).post('/api/apps/app-001/native-launch');

      expect(response.status).toBe(200);
      expect(response.body.result.alreadyRunning).toBe(true);
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
      expect(pm2Service.deleteApp).not.toHaveBeenCalled();
    });

    it('does not launch a replacement when removing stale PM2 metadata fails', async () => {
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatus.mockResolvedValue({ status: 'errored' });
      pm2Service.deleteApp.mockResolvedValue({ success: false, error: 'PM2 unavailable' });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/native-launch');

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('NATIVE_LAUNCH_FAILED');
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
      expect(history.logAction).toHaveBeenCalledWith(
        'native-launch',
        'app-001',
        'Mixed App',
        { processName: 'mixed-game', label: 'Godot' },
        false
      );
    });

    it('rejects native launch when the app has no target', async () => {
      appsService.getAppById.mockResolvedValue({ ...mockApp, nativeLaunch: null });

      const response = await request(app).post('/api/apps/app-001/native-launch');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('NATIVE_LAUNCH_NOT_CONFIGURED');
    });
  });

  describe('POST /api/apps/:id/start', () => {
    it('returns 502 APP_PROCESS_ACTION_FAILED when PM2 fails to start', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App', repoPath: '/path/to/repo', pm2ProcessNames: ['test-app'], startCommands: ['npm run dev'] });
      pm2Service.startWithCommand.mockRejectedValue(new Error('pm2 exploded'));
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/start');

      expect(response.status).toBe(502);
      expect(response.body.code).toBe('APP_PROCESS_ACTION_FAILED');
      expect(response.body.success).toBeUndefined();
      expect(response.body.error).toContain('test-app: pm2 exploded');
      expect(response.body.context.results['test-app']).toEqual({ success: false, error: 'pm2 exploded' });
      expect(history.logAction).toHaveBeenCalledWith('start', 'app-001', 'Test App', expect.any(Object), false);
    });

    it('should start an app', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        repoPath: '/path/to/repo',
        pm2ProcessNames: ['test-app'],
        startCommands: ['npm run dev']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/start');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(pm2Service.startWithCommand).toHaveBeenCalled();
      expect(history.logAction).toHaveBeenCalledWith('start', 'app-001', 'Test App', expect.any(Object), true);
    });

    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).post('/api/apps/app-999/start');

      expect(response.status).toBe(404);
    });

    it('starts a command-based app (no ecosystem config) in its own PM2 home', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        repoPath: '/path/to/repo',
        pm2ProcessNames: ['test-app'],
        startCommands: ['npm run dev'],
        pm2Home: join(REAL_DIR, 'example-pm2')
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/start');

      expect(response.status).toBe(200);
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'test-app', '/path/to/repo', 'npm run dev', { pm2Home: join(REAL_DIR, 'example-pm2'), port: null }
      );
    });

    // PM2 copies the launching process's env into the child, so PortOS's own
    // PORT reached managed apps and won over their env file (neither Bun's
    // --env-file nor dotenv overrides an already-set variable). A managed app
    // then bound PortOS's port and crashlooped the server on EADDRINUSE.
    it('pins a single-process app to its own recorded port, not PortOS\'s', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Worlds',
        repoPath: '/path/to/repo',
        uiPort: 8940,
        apiPort: 8940,
        pm2ProcessNames: ['example-worlds'],
        startCommands: ['bun --env-file=.env.portos server/server.ts']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/start');

      expect(response.status).toBe(200);
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'example-worlds', '/path/to/repo', 'bun --env-file=.env.portos server/server.ts',
        expect.objectContaining({ port: 8940 })
      );
    });

    it('starts and restarts the Eidoverse sequencer only through its loopback command', async () => {
      const mockApp = {
        id: 'app-001', name: 'Worlds', repoPath: '/path/to/repo', uiPort: 8940,
        pm2ProcessNames: ['eidoverse-worlds'],
        startCommands: ['bun --env-file=.env.portos server/server.ts'],
      };
      const loopback = ['eidoverse-worlds', '/path/to/repo', eidoverseStartCommand('bun'),
        expect.objectContaining({ port: 8940, maxMemoryRestart: '2G' })];
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatusStrict.mockResolvedValue({ status: 'online', args: ['server/server.ts'] });
      pm2Service.deleteApp.mockResolvedValue({ success: true });
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      expect((await request(app).post('/api/apps/app-001/start')).status).toBe(200);
      expect((await request(app).post('/api/apps/app-001/restart')).status).toBe(200);

      expect(pm2Service.startWithCommand.mock.calls).toEqual([loopback, loopback]);
      expect(pm2Service.restartApp).not.toHaveBeenCalled();
      expect(appsService.updateApp).toHaveBeenCalledWith('app-001', { startCommands: [eidoverseStartCommand('bun')] });
    });

    it('recreates an app from its ecosystem config but starts PortOS in place', async () => {
      const repo = await mkdtemp(join(tmpdir(), 'lifecycle-ecosystem-'));
      try {
        await writeFile(join(repo, 'ecosystem.config.cjs'), "module.exports = { apps: [{ name: 'example-ui', script: 'npm' }] };\n");
        pm2Service.relaunchFromEcosystem.mockResolvedValue({ success: true });
        pm2Service.startFromEcosystem.mockResolvedValue({ success: true });
        history.logAction.mockResolvedValue();

        appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Example', repoPath: repo, pm2ProcessNames: ['example-ui'] });
        expect((await request(app).post('/api/apps/app-001/start')).status).toBe(200);
        expect(pm2Service.relaunchFromEcosystem).toHaveBeenCalledExactlyOnceWith(repo, ['example-ui'], undefined);
        expect(pm2Service.startFromEcosystem).not.toHaveBeenCalled();

        // PortOS cannot delete its own running server and then issue the start.
        appsService.getAppById.mockResolvedValue({ id: 'portos-default', name: 'PortOS', repoPath: repo, pm2ProcessNames: ['portos-server'] });
        expect((await request(app).post('/api/apps/portos-default/start')).status).toBe(200);
        expect(pm2Service.startFromEcosystem).toHaveBeenCalledExactlyOnceWith(repo, ['portos-server'], undefined);
        expect(pm2Service.relaunchFromEcosystem).toHaveBeenCalledTimes(1);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });

    // Multi-process apps have no port-to-process mapping here, so handing every
    // process the same PORT would collide them against each other.
    it('does not pin a port when starting several processes', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Two Part App',
        repoPath: '/path/to/repo',
        uiPort: 8940,
        apiPort: 8941,
        pm2ProcessNames: ['two-part-server', 'two-part-ui'],
        startCommands: ['npm run server', 'npm run ui']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/start');

      expect(response.status).toBe(200);
      for (const call of pm2Service.startWithCommand.mock.calls) {
        expect(call[3].port).toBeNull();
      }
    });

    it('launches a desktop app from its startCommands with autorestart OFF (#2991)', async () => {
      const mockApp = {
        id: 'game-001',
        name: 'The Game',
        type: 'desktop',
        repoPath: REAL_DIR, // real dir; no ecosystem config there, and desktop skips it anyway
        pm2ProcessNames: ['the-game'],
        startCommands: ['./scripts/game run']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatus.mockResolvedValue({ status: 'stopped' }); // not running yet
      pm2Service.deleteApp.mockResolvedValue({ success: true });
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/game-001/start');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      // Command-based launch, never the ecosystem web-server path.
      expect(pm2Service.startFromEcosystem).not.toHaveBeenCalled();
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'the-game', REAL_DIR, './scripts/game run', { autorestart: false }
      );
      expect(pm2Service.deleteApp).toHaveBeenCalledWith('the-game', undefined);
    });

    it('does not spawn a second instance when the desktop app is already online (#2991)', async () => {
      const mockApp = {
        id: 'game-001',
        name: 'The Game',
        type: 'desktop',
        repoPath: REAL_DIR,
        pm2ProcessNames: ['the-game'],
        startCommands: ['./scripts/game run']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getAppStatus.mockResolvedValue({ status: 'online' }); // already running
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/game-001/start');

      expect(response.status).toBe(200);
      expect(response.body.results['the-game']).toEqual({ success: true, alreadyRunning: true });
      // Single instance: no second launch.
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    });

    it('treats a transient launching state as already-running (no duplicate window, #2991)', async () => {
      const mockApp = {
        id: 'game-001',
        name: 'The Game',
        type: 'desktop',
        repoPath: REAL_DIR,
        pm2ProcessNames: ['the-game'],
        startCommands: ['./scripts/game run']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      // A slow launch is mid-flight — a second Start click must not spawn a duplicate.
      pm2Service.getAppStatus.mockResolvedValue({ status: 'launching' });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/game-001/start');

      expect(response.status).toBe(200);
      expect(response.body.results['the-game']).toEqual({ success: true, alreadyRunning: true });
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    });

    it('launches multi-process PortOS-local process specs with per-process cwd, command, port, env, and recreate', async () => {
      const mockApp = {
        id: 'app-local-1',
        name: 'Example Workspace',
        type: 'vite+node',
        repoPath: '/example/workspace',
        pm2ProcessNames: ['example-client', 'example-api'],
        processes: [
          { name: 'example-client', cwd: 'apps/client', command: 'npm run dev', port: 5173, ports: { devUi: 5173 } },
          {
            name: 'example-api',
            cwd: 'apps/api',
            command: 'npm start',
            port: 8787,
            ports: { api: 8787 },
            env: { APP_ROOT: '/example/workspace', ALLOWED_ORIGINS: 'http://localhost:5173' }
          }
        ]
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.startWithCommand.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-local-1/start');

      expect(response.status).toBe(200);
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'example-client',
        join('/example/workspace', 'apps/client'),
        'npm run dev',
        { pm2Home: undefined, port: 5173, recreate: true }
      );
      expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
        'example-api',
        join('/example/workspace', 'apps/api'),
        'npm start',
        {
          pm2Home: undefined,
          port: 8787,
          env: { APP_ROOT: '/example/workspace', ALLOWED_ORIGINS: 'http://localhost:5173' },
          recreate: true
        }
      );
    });

    it('rejects a process spec whose cwd escapes the app repository', async () => {
      appsService.getAppById.mockResolvedValue({
        id: 'app-escape',
        name: 'Escape App',
        type: 'vite+node',
        repoPath: '/example/workspace',
        pm2ProcessNames: ['escape-proc'],
        processes: [{ name: 'escape-proc', cwd: '../other', command: 'npm start' }]
      });

      const response = await request(app).post('/api/apps/app-escape/start');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_PROCESS_CWD');
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    });

    it('refuses to start a non-runnable tooling app via PM2', async () => {
      appsService.getAppById.mockResolvedValue({
        id: 'app-tooling',
        name: 'Tooling Repo',
        type: 'tooling',
        repoPath: REAL_DIR,
        pm2ProcessNames: []
      });

      const response = await request(app).post('/api/apps/app-tooling/start');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('NOT_PM2_APP');
      expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/apps/:id/stop', () => {
    it('returns 502 APP_PROCESS_ACTION_FAILED when PM2 fails to stop', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App', pm2ProcessNames: ['test-app'] });
      pm2Service.stopApp.mockResolvedValue({ success: false, error: 'pm2 exploded' });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/stop');

      expect(response.status).toBe(502);
      expect(response.body.code).toBe('APP_PROCESS_ACTION_FAILED');
      expect(response.body.success).toBeUndefined();
      expect(response.body.error).toContain('test-app: pm2 exploded');
      expect(response.body.context.results['test-app']).toEqual({ success: false, error: 'pm2 exploded' });
      expect(history.logAction).toHaveBeenCalledWith('stop', 'app-001', 'Test App', expect.any(Object), false);
    });

    it('should stop an app', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.stopApp.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/stop');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(pm2Service.stopApp).toHaveBeenCalledWith('test-app', undefined);
    });

    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).post('/api/apps/app-999/stop');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/apps/:id/restart', () => {
    it('returns 502 APP_PROCESS_ACTION_FAILED when PM2 fails to restart', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Test App', pm2ProcessNames: ['test-app'] });
      pm2Service.restartFromEcosystem.mockRejectedValue(new Error('pm2 exploded'));
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/restart');

      expect(response.status).toBe(502);
      expect(response.body.code).toBe('APP_PROCESS_ACTION_FAILED');
      expect(response.body.success).toBeUndefined();
      expect(response.body.error).toContain('test-app: pm2 exploded');
      expect(response.body.context.results['test-app']).toEqual({ success: false, error: 'pm2 exploded' });
      expect(history.logAction).toHaveBeenCalledWith('restart', 'app-001', 'Test App', expect.any(Object), false);
    });

    it('should restart an app', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue({ ...mockApp, repoPath: '/repo/test-app' });
      pm2Service.restartFromEcosystem.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/restart');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      // Recreated from the ecosystem config so a changed launcher applies.
      expect(pm2Service.restartFromEcosystem).toHaveBeenCalledWith('test-app', '/repo/test-app', undefined);
      expect(pm2Service.restartApp).not.toHaveBeenCalled();
    });

    it('restarts a desktop app in place rather than from an ecosystem config', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Game', type: 'desktop', repoPath: '/repo/game', pm2ProcessNames: ['game'] });
      pm2Service.restartApp.mockResolvedValue({ success: true });
      history.logAction.mockResolvedValue();

      const response = await request(app).post('/api/apps/app-001/restart');

      expect(response.status).toBe(200);
      expect(pm2Service.restartApp).toHaveBeenCalledWith('game', undefined);
      expect(pm2Service.restartFromEcosystem).not.toHaveBeenCalled();
    });

    it('recreates PortOS-local process specs on restart when no repo ecosystem config exists', async () => {
      const repo = await mkdtemp(join(tmpdir(), 'lifecycle-local-restart-'));
      try {
        appsService.getAppById.mockResolvedValue({
          id: 'app-local-1',
          name: 'Example Workspace',
          type: 'vite+node',
          repoPath: repo,
          pm2ProcessNames: ['example-api'],
          processes: [{
            name: 'example-api',
            cwd: 'apps/api',
            command: 'npm start',
            port: 8787,
            env: { APP_ROOT: repo }
          }]
        });
        pm2Service.startWithCommand.mockResolvedValue({ success: true });
        history.logAction.mockResolvedValue();

        const response = await request(app).post('/api/apps/app-local-1/restart');

        expect(response.status).toBe(200);
        expect(pm2Service.startWithCommand).toHaveBeenCalledWith(
          'example-api',
          join(repo, 'apps/api'),
          'npm start',
          { pm2Home: undefined, port: 8787, env: { APP_ROOT: repo }, recreate: true }
        );
        expect(pm2Service.restartFromEcosystem).not.toHaveBeenCalled();
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });

    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).post('/api/apps/app-999/restart');

      expect(response.status).toBe(404);
    });
  });

  describe('POST /api/apps/:id/build', () => {
    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).post('/api/apps/app-999/build');

      expect(response.status).toBe(404);
    });

    it.skipIf(process.platform !== 'win32')('should reject build command args containing shell-unsafe metacharacters', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        repoPath: process.cwd(), // real path so pathExists check passes
        buildCommand: 'npm run build&whoami',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);

      const response = await request(app).post('/api/apps/app-001/build');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_BUILD_COMMAND');
    });

    it('should reject build commands not starting with npm or npx', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        repoPath: REAL_DIR,
        buildCommand: 'rm -rf /',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);

      const response = await request(app).post('/api/apps/app-001/build');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_BUILD_COMMAND');
    });

    it('should return 400 if repo path does not exist', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        repoPath: '/nonexistent/path/that/does/not/exist',
        buildCommand: 'npm run build',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);

      const response = await request(app).post('/api/apps/app-001/build');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('PATH_NOT_FOUND');
    });
  });

  describe('GET /api/apps/:id/logs', () => {
    it.each(['--force', '-1', '.hidden', '', 'x'.repeat(121)])('rejects unsafe process %s via query validation before PM2 reads', async (processName) => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['test-app', 'test-worker'] });
      const response = await request(app).get(`/api/apps/app-001/logs?process=${processName}`);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(pm2Service.getLogs).not.toHaveBeenCalled();
    });

    it('rejects repeated process query parameter before PM2 reads', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['test-app', 'test-worker'] });
      const response = await request(app).get('/api/apps/app-001/logs?process=test-app&process=test-worker');
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(pm2Service.getLogs).not.toHaveBeenCalled();
    });

    it('rejects foreign process not owned by the app before PM2 reads', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['test-app', 'test-worker'] });
      const response = await request(app).get('/api/apps/app-001/logs?process=other-app');
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_PROCESS_NAME');
      expect(pm2Service.getLogs).not.toHaveBeenCalled();
    });

    it('rejects an unsafe default process stored on the app before PM2 reads', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['--force'] });
      const response = await request(app).get('/api/apps/app-001/logs');
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_PROCESS_NAME');
      expect(pm2Service.getLogs).not.toHaveBeenCalled();
    });

    it('allows selecting another process owned by the same app', async () => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['test-app', '_worker'] });
      pm2Service.getLogs.mockResolvedValue('worker log');
      const response = await request(app).get('/api/apps/app-001/logs?process=_worker');
      expect(response.status).toBe(200);
      expect(pm2Service.getLogs).toHaveBeenCalledWith('_worker', 100, undefined);
    });

    it.each(['5000000', '-5'])('rejects out-of-range lines=%s before PM2 reads', async (lines) => {
      appsService.getAppById.mockResolvedValue({ id: 'app-001', pm2ProcessNames: ['test-app'] });
      const response = await request(app).get(`/api/apps/app-001/logs?lines=${lines}`);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(pm2Service.getLogs).not.toHaveBeenCalled();
    });

    it('should return logs for app process', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: ['test-app']
      };
      appsService.getAppById.mockResolvedValue(mockApp);
      pm2Service.getLogs.mockResolvedValue('Log line 1\nLog line 2');

      const response = await request(app).get('/api/apps/app-001/logs?lines=50');

      expect(response.status).toBe(200);
      expect(response.body.processName).toBe('test-app');
      expect(response.body.lines).toBe(50);
      expect(response.body.logs).toBe('Log line 1\nLog line 2');
    });

    it('returns the error envelope when the app process log read fails', async () => {
      appsService.getAppById.mockResolvedValue({
        id: 'app-001',
        pm2ProcessNames: ['test-app'],
      });
      pm2Service.getLogs.mockRejectedValueOnce(new Error('PM2 log read failed'));

      const response = await request(app).get('/api/apps/app-001/logs');

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({
        error: 'PM2 log read failed',
        code: 'INTERNAL_ERROR',
        timestamp: expect.any(Number),
      });
      expect(response.body).not.toHaveProperty('logs');
    });

    it('should return 404 if app not found', async () => {
      appsService.getAppById.mockResolvedValue(null);

      const response = await request(app).get('/api/apps/app-999/logs');

      expect(response.status).toBe(404);
    });

    it('should return 400 if no process name available', async () => {
      const mockApp = {
        id: 'app-001',
        name: 'Test App',
        pm2ProcessNames: []
      };
      appsService.getAppById.mockResolvedValue(mockApp);

      const response = await request(app).get('/api/apps/app-001/logs');

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/apps/:id/refresh-config', () => {
    const staleApp = {
      id: 'app-001',
      name: 'Static Site',
      type: 'express',
      repoPath: REAL_DIR,
      buildCommand: 'npm run build',
      appIconPath: 'icon.svg',
      apiPort: 6000,
      uiPort: null,
      devUiPort: 6001
    };

    beforeEach(() => {
      appsService.getAppById.mockResolvedValue(staleApp);
      appsService.updateApp.mockImplementation(async (id, updates) => ({ ...staleApp, ...updates }));
    });

    it('clears record ports the config no longer declares', async () => {
      // The config moved from env PORT (api 6000) to a ui-labeled port.
      parseEcosystemFromPath.mockResolvedValue({
        processes: [{ name: 'site', ports: { ui: 5570 } }],
        pm2Home: null
      });

      const response = await request(app).post('/api/apps/app-001/refresh-config');

      expect(response.status).toBe(200);
      expect(appsService.updateApp).toHaveBeenCalledWith('app-001', expect.objectContaining({
        apiPort: null,
        uiPort: 5570,
        devUiPort: null
      }));
      expect(response.body.app).toMatchObject({ apiPort: null, uiPort: 5570, devUiPort: null });
      expect(appsService.notifyAppsChanged).toHaveBeenCalledExactlyOnceWith('refresh-config', 'app-001');
      expect(appsService.notifyAppsChanged.mock.invocationCallOrder[0])
        .toBeGreaterThan(appsService.updateApp.mock.invocationCallOrder[0]);
    });

    it('does not notify subscribers when there are no config changes', async () => {
      parseEcosystemFromPath.mockResolvedValue({ processes: [], pm2Home: null });

      const response = await request(app).post('/api/apps/app-001/refresh-config');

      expect(response.status).toBe(200);
      expect(response.body.updated).toBe(false);
      expect(appsService.updateApp).not.toHaveBeenCalled();
      expect(appsService.notifyAppsChanged).not.toHaveBeenCalled();
    });

    it('reports an already synchronized PM2 config as unchanged', async () => {
      const processes = [
        { name: 'site-ui', port: 6001, ports: { devUi: 6001 } },
        { name: 'site-api', port: 6000, ports: { api: 6000 } }
      ];
      appsService.getAppById.mockResolvedValue({
        ...staleApp,
        uiPort: 6000,
        processes: structuredClone(processes),
        pm2ProcessNames: ['site-ui', 'site-api']
      });
      parseEcosystemFromPath.mockResolvedValue({ processes, pm2Home: null });

      const response = await request(app).post('/api/apps/app-001/refresh-config');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ updated: false, processes });
      expect(appsService.updateApp).not.toHaveBeenCalled();
      expect(appsService.notifyAppsChanged).not.toHaveBeenCalled();
    });

    it('does not notify subscribers when the app disappears before the write', async () => {
      parseEcosystemFromPath.mockResolvedValue({ processes: [{ name: 'site' }], pm2Home: null });
      appsService.updateApp.mockResolvedValueOnce(null);

      await request(app).post('/api/apps/app-001/refresh-config');

      expect(appsService.updateApp).toHaveBeenCalledOnce();
      expect(appsService.notifyAppsChanged).not.toHaveBeenCalled();
    });

    it('still serves the production UI from the API port when only a dev UI is declared', async () => {
      parseEcosystemFromPath.mockResolvedValue({
        processes: [
          { name: 'site-server', ports: { api: 5570 } },
          { name: 'site-client', ports: { devUi: 5571 } }
        ],
        pm2Home: null
      });

      await request(app).post('/api/apps/app-001/refresh-config');

      expect(appsService.updateApp).toHaveBeenCalledWith('app-001', expect.objectContaining({
        apiPort: 5570,
        uiPort: 5570,
        devUiPort: 5571
      }));
    });
  });
});

describe('host-control gate on app lifecycle (#8716)', () => {
  const mockApp = {
    id: 'app-001', name: 'Test App', repoPath: '/path/to/repo',
    pm2ProcessNames: ['test-app'], startCommands: ['npm run dev'],
  };

  const buildGatedApp = (remoteAddress) => {
    const gated = express();
    gated.use((req, _res, next) => {
      // Model the server's socket observation, never an HTTP header.
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
      next();
    });
    gated.use(authGate);
    gated.use(hostControlRouteGate);
    gated.use(express.json());
    gated.use('/api/apps', lifecycleRoutes);
    gated.use(errorMiddleware);
    return gated;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    appsService.getAppById.mockResolvedValue(mockApp);
    pm2Service.startWithCommand.mockResolvedValue({ success: true });
    pm2Service.restartApp.mockResolvedValue({ success: true });
  });

  it('refuses a remote caller on a password-free install before PM2 runs anything', async () => {
    const remote = buildGatedApp('192.0.2.10');
    const local = buildGatedApp('127.0.0.1');
    for (const action of ['start', 'restart']) {
      for (const [app, headers] of [[remote, {}], [local, { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.10' }]]) {
        const pending = request(app).post(`/api/apps/app-001/${action}`);
        for (const [key, value] of Object.entries(headers)) pending.set(key, value);
        const response = await pending;
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
      }
    }
    expect(appsService.getAppById).not.toHaveBeenCalled();
    expect(pm2Service.startWithCommand).not.toHaveBeenCalled();
    expect(pm2Service.restartApp).not.toHaveBeenCalled();
  });

  it('keeps a local caller, direct or through the dev proxy, able to start the app', async () => {
    const local = buildGatedApp('127.0.0.1');
    const direct = await request(local).post('/api/apps/app-001/start');
    const proxied = await request(local).post('/api/apps/app-001/start')
      .set(DEV_PROXY_CLIENT_ADDRESS_HEADER, '::ffff:127.0.0.1');
    expect([direct.status, proxied.status]).toEqual([200, 200]);
    expect(pm2Service.startWithCommand).toHaveBeenCalledTimes(2);
  });
});
