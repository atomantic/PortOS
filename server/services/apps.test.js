import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs/promises', async (importActual) => ({
  ...(await importActual()),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  ensureDir: vi.fn().mockResolvedValue(undefined),
  pathExists: vi.fn().mockResolvedValue(false),
  readJSONFile: vi.fn(),
  PATHS: { data: '/mock/data', root: '/mock/root' },
}));

vi.mock('../lib/ports.js', () => ({
  PORTS: { API: 5555, API_LOCAL: 5553, UI: 5554, AUTOFIXER_UI: 5560 },
}));

vi.mock('./taskScheduleStore.js', () => ({
  resetExecutionHistory: vi.fn().mockResolvedValue({ error: 'No execution history found' }),
  clearHeldSlots: vi.fn().mockResolvedValue(false),
}));

vi.mock('./taskScheduleRegistry.js', () => ({
  SELF_IMPROVEMENT_TASK_TYPES: [],
}));

const getOriginInfoMock = vi.hoisted(() => vi.fn());
vi.mock('../lib/gitRemote.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getOriginInfo: getOriginInfoMock,
}));

import { atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { clearHeldSlots, resetExecutionHistory } from './taskScheduleStore.js';
import { cosEvents } from './cos/cosEvents.js';
import { bulkUpdateAppTaskTypeOverride, createApp, deleteApp, getAllApps, getAppTaskTypeOverrides, getReservedPorts, invalidateCache, PORTOS_APP_ID, updateApp, updateAppTaskTypeOverride, updateAppTaskTypeOverrides } from './apps.js';

it('binds an explicit PR author list to the live origin and can clear it without GitHub', async () => {
  invalidateCache();
  readJSONFile.mockResolvedValue({ apps: { 'app-1': { name: 'Project', repoPath: '/example/project' } } });
  getOriginInfoMock.mockResolvedValueOnce({ host: 'ssh.github.com', fullName: 'Example/Project' });
  const configured = await updateApp('app-1', { prReviewerAuthors: ['octocat'] });
  expect(configured.prReviewerAuthorPolicy).toEqual({ repository: 'github.com/example/project', logins: ['octocat'] });
  expect(configured.prReviewerAuthors).toBeUndefined();
  const renamed = await updateApp('app-1', { name: 'Renamed' });
  expect(renamed.prReviewerAuthorPolicy).toEqual(configured.prReviewerAuthorPolicy);
  expect((await updateApp('app-1', { prReviewerAuthors: [] })).prReviewerAuthorPolicy).toBeNull();
  getOriginInfoMock.mockResolvedValueOnce(null);
  await expect(updateApp('app-1', { prReviewerAuthors: ['octocat'] })).rejects.toMatchObject({ code: 'PR_REVIEWER_ORIGIN_REQUIRED' });
});

it('keeps unsent task types and fields when one task override is patched', async () => {
  invalidateCache();
  readJSONFile.mockResolvedValue({
    apps: { 'app-1': { name: 'Project', taskTypeOverrides: {
      'claim-issue': { enabled: true, model: 'example-model' },
      'do-release': { enabled: true },
    } } },
  });
  const app = await updateAppTaskTypeOverrides('app-1', { 'claim-issue': { interval: '0 12 * * *' } });
  expect(app.taskTypeOverrides).toEqual({
    'claim-issue': { enabled: true, model: 'example-model', interval: '0 12 * * *' },
    'do-release': { enabled: true },
  });
});

it('wakes the improvement scheduler only after saving an app cadence override', async () => {
  invalidateCache();
  const appId = 'app-1';
  readJSONFile.mockResolvedValue({
    apps: { [appId]: { name: 'Project', taskTypeOverrides: { 'claim-issue': { enabled: true, interval: '30 1,7,13,19 * * *' } } } },
  });
  const rearm = vi.fn(() => {
    const saved = atomicWrite.mock.calls.at(-1)[1];
    expect(saved.apps[appId].taskTypeOverrides['claim-issue']).toEqual({ enabled: true, interval: '*/10 * * * *' });
  });
  cosEvents.on('schedule:changed', rearm);
  try {
    await updateAppTaskTypeOverride(appId, 'claim-issue', { interval: '*/10 * * * *' });
    expect(rearm).toHaveBeenCalledExactlyOnceWith({ source: 'app-task-types' });
  } finally {
    cosEvents.off('schedule:changed', rearm);
  }
});

describe('pr-watcher cooldown reset', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({
      apps: {
        'app-1': {
          name: 'App One',
          prWatcherState: { lastSeenPr: 42 },
          taskTypeOverrides: { 'pr-watcher': { enabled: true } },
        },
      },
    });
  });

  it('keeps the primary disable successful but logs a contextual storage failure', async () => {
    resetExecutionHistory.mockRejectedValueOnce(new Error('ENOSPC: schedule write failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const updated = await updateAppTaskTypeOverride('app-1', 'pr-watcher', { enabled: false });

    expect(updated.taskTypeOverrides['pr-watcher'].enabled).toBe(false);
    expect(updated.prWatcherState).toBeUndefined();
    expect(atomicWrite).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'Failed to reset pr-watcher cooldown for app app-1: ENOSPC: schedule write failed'
    ));
    errorSpy.mockRestore();
  });

  it('treats missing execution history as a quiet no-op', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const updated = await updateAppTaskTypeOverride('app-1', 'pr-watcher', { enabled: false });

    expect(updated.taskTypeOverrides['pr-watcher'].enabled).toBe(false);
    expect(resetExecutionHistory).toHaveBeenCalledWith('pr-watcher', 'app-1');
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

// A schedule write holds its own queue while it reads app overrides, so an app
// write that waits for that queue inside the apps lock deadlocks both.
it.each([['resetExecutionHistory', resetExecutionHistory], ['clearHeldSlots', clearHeldSlots]])(
  'releases the apps lock before %s', async (_name, scheduleWrite) => {
    invalidateCache();
    readJSONFile.mockResolvedValue({ apps: { 'app-1': { name: 'App One', taskTypeOverrides: { 'pr-watcher': { enabled: true } } } } });
    scheduleWrite.mockImplementationOnce(async () => {
      await getAppTaskTypeOverrides('app-1');
      return {};
    });
    await updateAppTaskTypeOverride('app-1', 'pr-watcher', { enabled: false });
    expect(scheduleWrite).toHaveBeenCalled();
  });

describe('issue-watcher cooldown reset', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({
      apps: {
        'app-1': {
          name: 'App One',
          issueWatcherState: { cursor: '2026-01-01T00:00:00.000Z' },
          taskTypeOverrides: { 'issue-watcher': { enabled: true } },
        },
      },
    });
  });

  it('clears its cursor and cooldown when disabled', async () => {
    const updated = await updateAppTaskTypeOverride('app-1', 'issue-watcher', { enabled: false });
    expect(updated.issueWatcherState).toBeUndefined();
    expect(resetExecutionHistory).toHaveBeenCalledWith('issue-watcher', 'app-1');
  });
});

describe('getReservedPorts', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it('reserves every per-process port (ports map values), not just uiPort/apiPort', async () => {
    // Mirror critical-mass: top-level apiPort/uiPort + engine processes that
    // expose IPC ports via the per-process `ports` map.
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS', uiPort: 5555, apiPort: 5555, devUiPort: 5554 },
        'critical-mass': {
          name: 'critical-mass',
          apiPort: 5563,
          uiPort: 5563,
          devUiPort: 5564,
          processes: [
            { name: 'critical-mass', ports: { api: 5563, coinbaseIpc: 5565, geminiIpc: 5566, cryptocomIpc: 5567 } },
            { name: 'critical-mass-coinbase', ports: { exchangeIpc: 5565 } },
            { name: 'critical-mass-gemini', ports: { geminiIpc: 5566 } },
            { name: 'critical-mass-cryptocom', ports: { cryptocomIpc: 5567 } },
            { name: 'critical-mass-ui', ports: { devUi: 5564 } },
          ],
        },
      },
    });

    const reserved = await getReservedPorts();

    // Includes engine IPC ports surfaced only through processes[].ports
    expect(reserved).toContain(5565);
    expect(reserved).toContain(5566);
    expect(reserved).toContain(5567);
    // Top-level port fields still reserved
    expect(reserved).toContain(5563);
    expect(reserved).toContain(5564);
    // PortOS baseline ports always reserved
    expect(reserved).toContain(5555);
    expect(reserved).toContain(5554);
    // De-duplicated and sorted ascending
    expect([...reserved]).toEqual([...new Set(reserved)].sort((a, b) => a - b));
  });

  it('ignores invalid port values in processes[].ports', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS' },
        'weird-app': {
          name: 'weird',
          processes: [
            { name: 'a', ports: { api: 5570, broken: null, alsoBroken: 'not-a-port', zero: 0 } },
          ],
        },
      },
    });

    const reserved = await getReservedPorts();
    expect(reserved).toContain(5570);
    expect(reserved).not.toContain(0);
    expect(reserved.every(p => Number.isInteger(p) && p > 0)).toBe(true);
  });

  it('rejects garbage strings (e.g. "5565abc") and out-of-range integers', async () => {
    // parseInt-style coercion would silently accept `'5565abc'` as 5565.
    // Strict /^\\d+$/ + range check is what keeps a hand-edited apps.json from
    // smuggling a bogus reservation.
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS' },
        'sketchy': {
          name: 'sketchy',
          apiPort: '5565abc',     // partially-numeric string
          uiPort: 99999,          // above 65535
          processes: [
            { name: 'a', ports: { api: 5571, weird: '12.5', neg: -1, big: 70000 } },
          ],
        },
      },
    });

    const reserved = await getReservedPorts();
    expect(reserved).toContain(5571);
    expect(reserved).not.toContain(5565);
    expect(reserved).not.toContain(99999);
    expect(reserved).not.toContain(70000);
    expect(reserved).not.toContain(-1);
    expect(reserved.every(p => Number.isInteger(p) && p >= 1 && p <= 65535)).toBe(true);
  });
});

describe('portless / desktop apps (#2991)', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it('never lets a portless desktop app contribute a port to the reserved set', async () => {
    // A desktop/GUI app (a game binary) has no HTTP port at all: all top-level
    // port fields are null and its supervised process carries no ports map.
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS', uiPort: 5555, apiPort: 5555, devUiPort: 5554 },
        'the-game': {
          name: 'The Game',
          type: 'desktop',
          uiPort: null,
          apiPort: null,
          devUiPort: null,
          tlsPort: null,
          pm2ProcessNames: ['the-game'],
          processes: [{ name: 'the-game' }], // no `port` / `ports` — portless
        },
      },
    });

    const reserved = await getReservedPorts();
    // Only PortOS baseline ports — the desktop app added nothing.
    expect(reserved).toContain(5555);
    expect(reserved).toContain(5554);
    expect(reserved).not.toContain(null);
    expect(reserved.every(p => Number.isInteger(p) && p >= 1 && p <= 65535)).toBe(true);
    expect(reserved).toEqual([5554, 5555, 5560]);
  });

  it('createApp stores a desktop app with null ports (no port ever synthesized)', async () => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });

    const created = await createApp({
      name: 'The Game',
      repoPath: '/tmp/the-game',
      type: 'desktop',
      startCommands: ['./scripts/game run'],
    });

    expect(created.type).toBe('desktop');
    expect(created.uiPort).toBeNull();
    expect(created.apiPort).toBeNull();
    expect(created.devUiPort).toBeNull();
    expect(created.startCommands).toEqual(['./scripts/game run']);

    // The persisted record carries no numeric port anywhere.
    const persisted = atomicWrite.mock.calls.at(-1)?.[1];
    const stored = persisted.apps[created.id];
    expect(stored.uiPort).toBeNull();
    expect(stored.apiPort).toBeNull();
    expect(stored.devUiPort).toBeNull();
  });

  it('createApp persists an explicit repo-state-audit opt-out, and leaves it absent otherwise', async () => {
    // Absent means ON (repoStateVerificationEnabled), so createApp must NOT stamp a
    // default — that would freeze the app against a later change of that default.
    // But an explicit `false` has to survive, or a new app cannot opt out via POST
    // at all: createApp builds the record field-by-field and drops anything it
    // doesn't name.
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });

    const optedOut = await createApp({
      name: 'Quiet App',
      repoPath: '/tmp/quiet-app',
      verifyRepoStateOnCompletion: false,
    });
    expect(optedOut.verifyRepoStateOnCompletion).toBe(false);
    expect(atomicWrite.mock.calls.at(-1)[1].apps[optedOut.id].verifyRepoStateOnCompletion).toBe(false);

    const unset = await createApp({ name: 'Default App', repoPath: '/tmp/default-app' });
    expect(unset).not.toHaveProperty('verifyRepoStateOnCompletion');
    expect(atomicWrite.mock.calls.at(-1)[1].apps[unset.id]).not.toHaveProperty('verifyRepoStateOnCompletion');
  });

  it('createApp preserves managed-app feature overrides', async () => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });
    const featureOverrides = { datadog: true, jira: null, gsd: false };

    const created = await createApp({
      name: 'Feature App',
      repoPath: '/tmp/feature-app',
      featureOverrides,
    });

    expect(created.featureOverrides).toEqual(featureOverrides);
    expect(atomicWrite.mock.calls.at(-1)[1].apps[created.id].featureOverrides).toEqual(featureOverrides);
  });

  it('createApp persists featurePriorities when sent and leaves the field absent otherwise', async () => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });
    const featurePriorities = [{ id: 'legacy', label: 'Legacy', paths: ['legacy/**'], priority: 'P3' }];

    const scoped = await createApp({ name: 'Scoped App', repoPath: '/tmp/scoped-app', featurePriorities });
    expect(atomicWrite.mock.calls.at(-1)[1].apps[scoped.id].featurePriorities).toEqual(featurePriorities);

    for (const value of [undefined, []]) {
      const plain = await createApp({ name: 'Plain App', repoPath: '/tmp/plain-app', featurePriorities: value });
      expect(atomicWrite.mock.calls.at(-1)[1].apps[plain.id]).not.toHaveProperty('featurePriorities');
    }
  });

  it('createApp preserves web ports when a separate native target is present', async () => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });
    const nativeLaunch = {
      label: 'Godot',
      command: './scripts/game run',
      processName: 'mixed-game',
    };

    const created = await createApp({
      name: 'Mixed App',
      repoPath: '/tmp/mixed-app',
      type: 'express',
      uiPort: 3000,
      pm2ProcessNames: ['mixed-web'],
      nativeLaunch,
    });

    expect(created).toMatchObject({
      type: 'express',
      uiPort: 3000,
      pm2ProcessNames: ['mixed-web'],
      nativeLaunch,
    });
    expect(atomicWrite.mock.calls.at(-1)?.[1].apps[created.id].nativeLaunch).toEqual(nativeLaunch);
  });

  it('createApp persists tlsPort, processes, pm2Home, publishQualitySnapshot, and datadog when provided and omits empty/null defaults', async () => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });
    const processes = [{ name: 'api', port: 4000, ports: { api: 4000 } }];
    const datadog = { enabled: true, instanceId: 'dd-1', serviceName: 'my-svc', environment: 'prod' };

    const created = await createApp({
      name: 'Full Schema App',
      repoPath: '/tmp/full-schema-app',
      tlsPort: 5443,
      processes,
      pm2Home: '/tmp/custom-pm2',
      publishQualitySnapshot: true,
      datadog,
    });

    expect(created).toMatchObject({
      tlsPort: 5443,
      processes,
      pm2Home: '/tmp/custom-pm2',
      publishQualitySnapshot: true,
      datadog,
    });
    const stored = atomicWrite.mock.calls.at(-1)[1].apps[created.id];
    expect(stored).toMatchObject({
      tlsPort: 5443,
      processes,
      pm2Home: '/tmp/custom-pm2',
      publishQualitySnapshot: true,
      datadog,
    });

    const optedOut = await createApp({
      name: 'Opted Out App',
      repoPath: '/tmp/opted-out-app',
      tlsPort: null,
      processes: [],
      pm2Home: '',
      publishQualitySnapshot: false,
      datadog: null,
    });
    expect(optedOut.publishQualitySnapshot).toBe(false);
    const optedOutStored = atomicWrite.mock.calls.at(-1)[1].apps[optedOut.id];
    expect(optedOutStored.publishQualitySnapshot).toBe(false);
    for (const omittedKey of ['tlsPort', 'processes', 'pm2Home', 'datadog']) {
      expect(optedOut).not.toHaveProperty(omittedKey);
      expect(optedOutStored).not.toHaveProperty(omittedKey);
    }
  });

  it.each([
    ['express', ['my-pm2-app']],
    [undefined, ['my-pm2-app']],
    ['ios-native', []],
    ['xcode', []],
  ])('createApp normalizes empty pm2ProcessNames: [] for type %s', async (type, expected) => {
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });

    const created = await createApp({
      name: 'My PM2 App',
      repoPath: '/tmp/my-pm2-app',
      ...(type ? { type } : {}),
      pm2ProcessNames: [],
    });

    expect(created.pm2ProcessNames).toEqual(expected);
    expect(atomicWrite.mock.calls.at(-1)[1].apps[created.id].pm2ProcessNames).toEqual(expected);
  });

});

describe('cleared app process names', () => {
  it.each([
    ['express', ['my-app']],
    ['xcode', []],
  ])('stores the default name for a %s app only when PM2 runs it', async (type, expected) => {
    readJSONFile.mockResolvedValue({ apps: { 'app-1': { name: 'My App', type, pm2ProcessNames: ['old-name'] } } });
    invalidateCache();
    expect((await updateApp('app-1', { pm2ProcessNames: [] })).pm2ProcessNames).toEqual(expected);
    expect((await updateApp('app-1', { description: 'x' })).pm2ProcessNames).toEqual(expected);
  });
});

describe('managed app PR completion settings', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' } } });
  });

  it.each(['draft', 'leave-open', 'merge-on-green', 'review-then-merge'])('round-trips explicit %s without an unrelated update changing it', async policy => {
    const created = await createApp({ name: 'Example', repoPath: '/repo', defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: policy });
    expect(created).toMatchObject({ defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: policy });
    const updated = await updateApp(created.id, { description: 'Updated description' });
    expect(updated.defaultPrCompletion).toBe(policy);
    expect((await getAllApps()).find(app => app.id === created.id).defaultPrCompletion).toBe(policy);
    expect(atomicWrite.mock.calls.at(-1)[1].apps[created.id].defaultPrCompletion).toBe(policy);
  });

  it('keeps an omitted preference absent and preserves explicit PR/worktree opt-outs', async () => {
    const created = await createApp({ name: 'Example', repoPath: '/repo', defaultUseWorktree: false, defaultOpenPR: false });
    expect(created).not.toHaveProperty('defaultPrCompletion');
    expect(created).toMatchObject({ defaultUseWorktree: false, defaultOpenPR: false });
  });
});

describe('managed app feature overrides', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it('merges partial updates without deleting sibling overrides', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS' },
        'app-1': {
          name: 'Feature App',
          featureOverrides: { datadog: true, gsd: false },
        },
      },
    });

    const updated = await updateApp('app-1', { featureOverrides: { jira: false } });

    expect(updated.featureOverrides).toEqual({ datadog: true, jira: false, gsd: false });
    expect(atomicWrite.mock.calls.at(-1)[1].apps['app-1'].featureOverrides).toEqual({
      datadog: true,
      jira: false,
      gsd: false,
    });
  });
});

describe('deleteApp', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it('removes only the PortOS registry record and preserves the app path data', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: { name: 'PortOS' },
        'app-1': { name: 'Example App', repoPath: '/mock/example-app' },
      },
    });

    await expect(deleteApp('app-1')).resolves.toBe(true);

    const persisted = atomicWrite.mock.calls.at(-1)[1];
    expect(persisted.apps['app-1']).toBeUndefined();
    expect(persisted.apps[PORTOS_APP_ID]).toMatchObject({ name: 'PortOS' });
  });

  it('logs the removed app id once the registry write lands', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      readJSONFile.mockResolvedValue({ apps: { [PORTOS_APP_ID]: { name: 'PortOS' }, 'app-1': { name: 'Example App' } } });
      await expect(deleteApp('app-1')).resolves.toBe(true);
      expect(log).toHaveBeenCalledWith('🗑️ Removed app app-1 from registry');
    } finally {
      log.mockRestore();
    }
  });

  it('protects the PortOS baseline record', async () => {
    await expect(deleteApp(PORTOS_APP_ID)).resolves.toBe(false);
    expect(readJSONFile).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });
});

describe('__PORTOS_ROOT__ placeholder expansion on load', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it('expands and persists placeholder repoPath and appIconPath', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: {
          name: 'PortOS',
          repoPath: '__PORTOS_ROOT__',
          appIconPath: '__PORTOS_ROOT__/client/public/portos-logo.png',
          type: 'express',
          pm2ProcessNames: ['portos-server'],
        },
      },
    });

    const apps = await getAllApps();
    const portos = apps.find((app) => app.id === PORTOS_APP_ID);
    expect(portos.repoPath).toBe('/mock/root');
    expect(portos.appIconPath).toBe('/mock/root/client/public/portos-logo.png');

    expect(atomicWrite).toHaveBeenCalled();
    const persisted = atomicWrite.mock.calls.at(-1)[1];
    expect(persisted.apps[PORTOS_APP_ID].repoPath).toBe('/mock/root');
    expect(persisted.apps[PORTOS_APP_ID].appIconPath).toBe('/mock/root/client/public/portos-logo.png');
    expect(JSON.stringify(persisted)).not.toContain('__PORTOS_ROOT__');
  });

  it('resets a PortOS repoPath that is not an existing directory (restored from another checkout)', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: {
          name: 'PortOS',
          repoPath: '/nonexistent/source/checkout',
          type: 'express',
          pm2ProcessNames: ['portos-server'],
        },
        'other-app': { name: 'Other', repoPath: '/nonexistent/other-app' },
      },
    });

    const apps = await getAllApps();
    expect(apps.find((app) => app.id === PORTOS_APP_ID).repoPath).toBe('/mock/root');
    const persisted = atomicWrite.mock.calls.at(-1)[1];
    expect(persisted.apps[PORTOS_APP_ID].repoPath).toBe('/mock/root');
    expect(persisted.apps['other-app'].repoPath).toBe('/nonexistent/other-app');
  });

  it('preserves a concrete user-overridden repoPath that exists', async () => {
    const override = tmpdir();
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: {
          name: 'PortOS',
          repoPath: override,
          type: 'express',
          pm2ProcessNames: ['portos-server'],
        },
      },
    });

    const apps = await getAllApps();
    const portos = apps.find((app) => app.id === PORTOS_APP_ID);
    expect(portos.repoPath).toBe(override);
  });

  it('expands placeholders on non-PortOS app records too', async () => {
    readJSONFile.mockResolvedValue({
      apps: {
        [PORTOS_APP_ID]: {
          name: 'PortOS',
          repoPath: '/mock/root',
          type: 'express',
          pm2ProcessNames: ['portos-server'],
        },
        'other-app': {
          name: 'Other',
          repoPath: '__PORTOS_ROOT__/../sibling',
          appIconPath: '__PORTOS_ROOT__/icon.png',
          type: 'node',
        },
      },
    });

    const apps = await getAllApps();
    const other = apps.find((app) => app.id === 'other-app');
    expect(other.repoPath).toBe('/mock/root/../sibling');
    expect(other.appIconPath).toBe('/mock/root/icon.png');

    const persisted = atomicWrite.mock.calls.at(-1)[1];
    expect(persisted.apps['other-app'].repoPath).toBe('/mock/root/../sibling');
    expect(persisted.apps['other-app'].appIconPath).toBe('/mock/root/icon.png');
  });
});


describe('PortOS production process manifest', () => {
  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
  });

  it.each([false, true])('matches production startup and repairs legacy manifests (existing: %s)', async (existing) => {
    const seed = JSON.parse(readFileSync(new URL('../../data.reference/apps.json', import.meta.url), 'utf8')).apps[PORTOS_APP_ID];
    const scripts = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).scripts;
    const startupSelection = scripts.start.match(/pm2-start\.js ([\w,-]+)$/);
    expect(startupSelection).not.toBeNull();
    const expectedNames = startupSelection[1].split(',');
    readJSONFile.mockResolvedValue({ apps: existing ? {
      [PORTOS_APP_ID]: {
        ...seed,
        description: 'Custom description',
        pm2ProcessNames: [...expectedNames, 'portos-ui', 'portos-autofixer-ui'],
        processes: [
          ...seed.processes.filter(({ name }) => name !== 'portos-autofixer'),
          { name: 'portos-autofixer', port: 5559, ports: { api: 5559 } },
          { name: 'portos-autofixer-ui', port: 5560, ports: { ui: 5560 } },
          { name: 'portos-ui', port: 5554 },
        ],
      },
    } : {} });

    const app = (await getAllApps()).find(({ id }) => id === PORTOS_APP_ID);
    expect(app.pm2ProcessNames).toEqual(expectedNames);
    expect(app.processes.map(({ name }) => name)).toEqual(expectedNames);
    expect(app).toMatchObject({ uiPort: 5555, apiPort: 5555, devUiPort: null, startCommands: ['npm start'] });
    expect(app.processes[0]).toMatchObject({ name: 'portos-server', port: 5555, ports: { api: 5555 } });
    const autofixer = { name: 'portos-autofixer', port: 5560, ports: { ui: 5560 } };
    expect(app.processes.find(({ name }) => name === autofixer.name)).toEqual(autofixer);
    expect(seed.processes.find(({ name }) => name === autofixer.name)).toEqual(autofixer);
    expect(seed.pm2ProcessNames).toEqual(expectedNames);
    expect(seed.processes.map(({ name }) => name)).toEqual(expectedNames);
    expect(seed).toMatchObject({ uiPort: app.uiPort, apiPort: app.apiPort, devUiPort: app.devUiPort, startCommands: app.startCommands, buildCommand: app.buildCommand });
    expect(seed.processes[0]).toEqual(app.processes[0]);
    if (existing) expect(app.description).toBe('Custom description');
    expect(atomicWrite.mock.calls.at(-1)[1].apps[PORTOS_APP_ID].pm2ProcessNames).toEqual(expectedNames);
  });
});

describe('bulkUpdateAppTaskTypeOverride legacy migration', () => {
  it('migrates a legacy disabledTaskTypes app instead of dropping its disable list', async () => {
    invalidateCache();
    vi.clearAllMocks();
    readJSONFile.mockResolvedValue({
      apps: { 'app-legacy': { name: 'Legacy', disabledTaskTypes: ['x'] } },
    });

    await bulkUpdateAppTaskTypeOverride('y', { enabled: true });

    const saved = atomicWrite.mock.calls.at(-1)[1].apps['app-legacy'];
    expect(saved.disabledTaskTypes).toBeUndefined();
    expect(saved.taskTypeOverrides.x.enabled).toBe(false);
    expect(saved.taskTypeOverrides.y.enabled).toBe(true);
  });
});

describe('apps.json write serialization', () => {
  // A stateful fake disk with real latency on read and write, so two writers
  // that are not serialized each start from their own snapshot of the file.
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  let disk;

  beforeEach(() => {
    invalidateCache();
    vi.clearAllMocks();
    disk = JSON.stringify({
      apps: {
        'app-a': { name: 'A', description: 'a0' },
        'app-b': { name: 'B', description: 'b0' },
      },
    });
    readJSONFile.mockImplementation(async () => { const snapshot = JSON.parse(disk); await tick(); return snapshot; });
    atomicWrite.mockImplementation(async (_file, data) => { const payload = JSON.stringify(data); await tick(); disk = payload; });
  });

  it('keeps both of two concurrent updates to different apps when the cache is cold', async () => {
    await Promise.all([
      updateApp('app-a', { description: 'a1' }),
      updateApp('app-b', { description: 'b1' }),
    ]);

    const saved = JSON.parse(disk).apps;
    expect(saved['app-a'].description).toBe('a1');
    expect(saved['app-b'].description).toBe('b1');
  });

  it('keeps an app created while a bulk task-type update is in flight', async () => {
    const [, created] = await Promise.all([
      bulkUpdateAppTaskTypeOverride('pr-watcher', { enabled: false }),
      createApp({ name: 'New App', repoPath: '/tmp/new-app' }),
    ]);

    const saved = JSON.parse(disk).apps;
    expect(saved[created.id]).toBeDefined();
    expect(saved['app-a'].taskTypeOverrides['pr-watcher'].enabled).toBe(false);
  });

  it('does not let a read that started before a write re-cache the stale snapshot', async () => {
    await getAllApps(); // warm the cache
    invalidateCache();
    const staleRead = getAllApps();
    await updateApp('app-a', { description: 'a1' });
    await staleRead;

    await updateApp('app-b', { description: 'b1' });

    const saved = JSON.parse(disk).apps;
    expect(saved['app-a'].description).toBe('a1');
    expect(saved['app-b'].description).toBe('b1');
  });

  it('drops uncommitted edits from the cache when the write fails', async () => {
    atomicWrite.mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(updateApp('app-a', { description: 'lost' })).rejects.toThrow('ENOSPC');

    const apps = await getAllApps();
    expect(apps.find(({ id }) => id === 'app-a').description).toBe('a0');
  });
});
