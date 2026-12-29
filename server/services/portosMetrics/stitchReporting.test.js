import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ enabled: false, settings: {} }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: vi.fn(async () => state.enabled) }));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    settingsEvents: new EventEmitter(),
    getSettings: vi.fn(async () => state.settings),
    dispatchWithSettingsSnapshot: vi.fn(async dispatch => ({ result: dispatch({ settings: {
      ...state.settings, instanceFeatures: { 'stitch-loop': { enabled: state.enabled } },
    }, corrupt: false }) })),
    updateSettingsWith: vi.fn(async (mutate) => { state.settings = mutate(state.settings); return state.settings; }),
  };
});

vi.mock('../credentialInventory.js', () => ({ loadInstallEnvFile: vi.fn(async () => new Map()) }));

const {
  STITCH_SETTINGS_KEY,
  buildStitchContextPayload,
  isStitchReportDue,
  normalizeStitchSettings,
  listStitchWorkspaces,
  parseStitchContextId,
  parseStitchWorkspaces,
  resolveStitchAuth,
  startStitchLogin,
  reconcileStitchReportingSchedule,
  saveStitchWorkspace,
  saveStitchReportingEnabled,
  sendStitchReport,
  stitchCliEnv,
  stopStitchReportingSchedule,
} = await import('./stitchReporting.js');

const report = { schema: 'portos.metrics', version: 1, post: { status: 'ok' } };
const ok = (stdout = '') => ({ success: true, stdout, stderr: '', code: 0 });
const deps = (spawn, apiKey = null) => ({
  spawn,
  loadCli: vi.fn(async () => '/runtime/stitch.js'),
  readReport: vi.fn(async () => report),
  resolveAuth: vi.fn(async () => ({ source: apiKey ? 'settings' : 'cli', apiKey })),
});

beforeEach(() => {
  state.enabled = false;
  state.settings = {};
  stopStitchReportingSchedule();
});

describe('sendStitchReport', () => {
  it('refuses while the feature is off or no workspace is saved, without installing or spawning', async () => {
    const spawn = vi.fn();
    const d = deps(spawn);
    await expect(sendStitchReport({ deps: d })).rejects.toMatchObject({ code: 'STITCH_REPORTING_DISABLED', status: 409 });
    state.enabled = true;
    await expect(sendStitchReport({ deps: d })).rejects.toMatchObject({ code: 'STITCH_WORKSPACE_MISSING' });
    expect(d.loadCli).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('generic Stitch and a saved destination never prepare metrics without explicit opt-in', async () => {
    state.enabled = true;
    const spawn = vi.fn();
    const d = deps(spawn);
    await saveStitchWorkspace('workspace-1');
    expect(await reconcileStitchReportingSchedule()).toBe(false);
    await expect(sendStitchReport({ deps: d })).rejects.toMatchObject({ code: 'STITCH_REPORTING_OPT_IN_REQUIRED' });
    await expect(sendStitchReport({ dryRun: true, deps: d })).rejects.toMatchObject({ code: 'STITCH_REPORTING_OPT_IN_REQUIRED' });
    expect(d.readReport).not.toHaveBeenCalled();
    expect(d.loadCli).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    await expect(saveStitchReportingEnabled(true, 'different-workspace')).rejects.toMatchObject({ code: 'STITCH_CONFIGURATION_CHANGED' });
    await saveStitchReportingEnabled(true, 'workspace-1');
    await saveStitchReportingEnabled(false);
    expect(state.settings[STITCH_SETTINGS_KEY]).toMatchObject({ workspaceId: 'workspace-1', reportingEnabled: false });
    expect(await reconcileStitchReportingSchedule()).toBe(false);
  });

  it('creates one rolling context, then edits it in place with only the aggregate report', async () => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-1');
    await saveStitchReportingEnabled(true, 'workspace-1');
    const spawn = vi.fn(async () => ok(JSON.stringify({ name: 'workspaces/workspace-1/contexts/ctx-9' })));
    await sendStitchReport({ deps: deps(spawn) });
    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe(process.execPath);
    expect(args.slice(0, 4)).toEqual(['/runtime/stitch.js', 'create', 'context', '--json']);
    expect(JSON.parse(args[4])).toEqual(buildStitchContextPayload(report));
    expect(options.env).toMatchObject({ STITCH_WORKSPACE: 'workspace-1', STITCH_NO_BROWSER: '1' });
    expect(options.shell).toBe(false);
    expect(state.settings[STITCH_SETTINGS_KEY]).toMatchObject({ workspaceId: 'workspace-1', contextId: 'ctx-9', lastError: null });

    await sendStitchReport({ deps: deps(spawn) });
    expect(spawn.mock.calls[1][1].slice(1, 4)).toEqual(['edit', 'context', 'ctx-9']);
  });

  it('records a sign-in failure with a fix, and a dry run writes nothing', async () => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-1');
    await saveStitchReportingEnabled(true, 'workspace-1');
    const failing = vi.fn(async () => ({ success: false, stdout: '', stderr: 'NEEDS_LOOP_AUTH', code: 1 }));
    await expect(sendStitchReport({ deps: deps(failing) })).rejects.toMatchObject({ code: 'STITCH_SEND_FAILED' });
    expect(state.settings[STITCH_SETTINGS_KEY].lastError).toMatch(/Sign in with Google/);
    expect(state.settings[STITCH_SETTINGS_KEY].lastSentAt).toBeNull();

    const before = JSON.stringify(state.settings);
    const dry = vi.fn(async () => ok('{}'));
    await expect(sendStitchReport({ dryRun: true, deps: deps(dry) })).resolves.toMatchObject({ dryRun: true });
    expect(dry.mock.calls[0][1]).toContain('--dry-run');
    expect(JSON.stringify(state.settings)).toBe(before);
  });

  it('starts a new context when the saved one no longer exists', async () => {
    state.enabled = true;
    state.settings = { [STITCH_SETTINGS_KEY]: { workspaceId: 'workspace-1', contextId: 'gone', reportingEnabled: true } };
    const spawn = vi.fn()
      .mockResolvedValueOnce({ success: false, stdout: '', stderr: 'NOT_FOUND', code: 1 })
      .mockResolvedValueOnce(ok(JSON.stringify({ id: 'ctx-2' })));
    await sendStitchReport({ deps: deps(spawn) });
    expect(spawn.mock.calls[1][1].slice(1, 3)).toEqual(['create', 'context']);
    expect(state.settings[STITCH_SETTINGS_KEY].contextId).toBe('ctx-2');
  });
});

describe('configuration changes during a send', () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };


  it.each([
    ['metrics opt-out', () => saveStitchReportingEnabled(false)],
    ['generic Stitch disable', async () => { state.enabled = false; }],
    ['different workspace', () => saveStitchWorkspace('workspace-b')],
  ])('does not dispatch when %s completes during credential resolution', async (_label, change) => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-a');
    await saveStitchReportingEnabled(true, 'workspace-a');
    const gate = deferred();
    const spawn = vi.fn(async () => ok('{"id":"ctx-a"}'));
    const d = { ...deps(spawn), resolveAuth: vi.fn(() => gate.promise) };
    const sending = sendStitchReport({ deps: d });
    await vi.waitFor(() => expect(d.resolveAuth).toHaveBeenCalled());
    await change();
    gate.resolve({ source: 'cli', apiKey: null });
    await expect(sending).rejects.toMatchObject({ status: 409 });
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each([
    ['switching the workspace', () => saveStitchWorkspace('workspace-b')],
    ['turning Stitch off', async () => { state.enabled = false; }],
    ['turning metrics reporting off', () => saveStitchReportingEnabled(false)],
  ])('spawns nothing after %s while the CLI is being prepared', async (_label, change) => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-a');
    await saveStitchReportingEnabled(true, 'workspace-a');
    const gate = deferred();
    const spawn = vi.fn(async () => ok('{"id":"ctx-a"}'));
    const d = { ...deps(spawn), loadCli: vi.fn(() => gate.promise) };
    const sending = sendStitchReport({ deps: d });
    await vi.waitFor(() => expect(d.loadCli).toHaveBeenCalled());
    await change();
    const afterChange = JSON.stringify(state.settings);
    gate.resolve('/runtime/stitch.js');
    await expect(sending).rejects.toMatchObject({ status: 409 });
    expect(spawn).not.toHaveBeenCalled();
    expect(JSON.stringify(state.settings)).toBe(afterChange);
  });

  it('does not stamp a late result onto a workspace saved while the CLI was running', async () => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-a');
    await saveStitchReportingEnabled(true, 'workspace-a');
    const gate = deferred();
    const spawn = vi.fn(() => gate.promise);
    const sending = sendStitchReport({ deps: deps(spawn) });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    await saveStitchWorkspace('workspace-b');
    gate.resolve(ok('{"id":"ctx-a"}'));
    await sending;
    expect(state.settings[STITCH_SETTINGS_KEY]).toMatchObject({ workspaceId: 'workspace-b', contextId: null, lastSentAt: null });
  });
});

describe('Stitch sign-in', () => {
  it('hands a saved key to the CLI and keeps it through the result write', async () => {
    state.enabled = true;
    await saveStitchWorkspace('workspace-1');
    await saveStitchReportingEnabled(true, 'workspace-1');
    state.settings[STITCH_SETTINGS_KEY].apiKey = 'saved-key';
    const spawn = vi.fn(async () => ok('{"id":"ctx-1"}'));
    await sendStitchReport({ deps: deps(spawn, 'saved-key') });
    expect(spawn.mock.calls[0][2].env.STITCH_API_KEY).toBe('saved-key');
    expect(state.settings[STITCH_SETTINGS_KEY]).toMatchObject({ apiKey: 'saved-key', contextId: 'ctx-1' });
    await saveStitchWorkspace('workspace-2');
    expect(state.settings[STITCH_SETTINGS_KEY].apiKey).toBe('saved-key');
  });

  it('prefers a Google sign-in, then the saved key, then the environment, then .env', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'stitch-home-'));
    const env = { HOME: home };
    const none = new Map();
    const saved = { [STITCH_SETTINGS_KEY]: { apiKey: ' saved ' } };
    expect(await resolveStitchAuth({ settings: {}, env, envFile: none })).toEqual({ source: 'none', apiKey: null });
    expect(await resolveStitchAuth({ settings: {}, env, envFile: new Map([['STITCH_API_KEY', 'file-key']]) })).toEqual({ source: 'env-file', apiKey: 'file-key' });
    expect(await resolveStitchAuth({ settings: {}, env: { ...env, STITCH_API_KEY: 'env-key' }, envFile: none })).toEqual({ source: 'env', apiKey: 'env-key' });
    expect(await resolveStitchAuth({ settings: saved, env: { ...env, STITCH_API_KEY: 'env-key' }, envFile: none })).toEqual({ source: 'settings', apiKey: 'saved' });
    await mkdir(join(home, '.stitch'));
    await writeFile(join(home, '.stitch', 'credentials.json'), '{}');
    // Loop's API refuses API keys, so a sign-in on the machine wins and no key is handed over.
    expect(await resolveStitchAuth({ settings: saved, env: { ...env, STITCH_API_KEY: 'env-key' }, envFile: none })).toEqual({ source: 'cli', apiKey: null });
    await rm(home, { recursive: true, force: true });
  });
});

describe('workspaces and Google sign-in', () => {
  it('lists workspaces from the CLI wrapper shape once signed in, and refuses before', async () => {
    state.enabled = true;
    const spawn = vi.fn(async () => ok(JSON.stringify({ success: true, data: [
      { name: 'workspaces/ws-1', displayName: 'PortOS' },
      { id: 'ws-2' },
      { name: 'not-a-workspace' },
    ] })));
    const signedOut = { ...deps(spawn), resolveAuth: vi.fn(async () => ({ source: 'none', apiKey: null })) };
    await expect(listStitchWorkspaces({ deps: signedOut })).rejects.toMatchObject({ code: 'STITCH_SIGN_IN_REQUIRED' });
    expect(spawn).not.toHaveBeenCalled();
    expect(await listStitchWorkspaces({ deps: deps(spawn) })).toEqual({ workspaces: [{ id: 'ws-1', label: 'PortOS' }, { id: 'ws-2', label: 'ws-2' }], complete: false });
    const [, args, options] = spawn.mock.calls[0];
    expect(args.slice(1, 4)).toEqual(['find', 'workspaces', '--no-cache']);
    expect(options.env.STITCH_YOLO).toBe('loop');
    expect(options.env).not.toHaveProperty('STITCH_WORKSPACE');
    state.enabled = false;
    await expect(listStitchWorkspaces({ deps: deps(spawn) })).rejects.toMatchObject({ code: 'STITCH_REPORTING_DISABLED' });
  });

  it.each([
    [{ success: true, data: { items: [{ id: 'ws' }], isTruncated: false, returnedCount: 1 } }, true],
    [{ success: true, data: { items: [{ id: 'ws' }], isTruncated: true } }, false],
    [{ success: true, data: { items: [{ id: 'ws' }, { id: 'bad/id' }], isTruncated: false } }, false],
    [{ success: true, data: { items: [{ id: 'ws' }], isTruncated: false, returnedCount: 2 } }, false],
    [{ success: true, data: [{ id: 'ws' }] }, false],
  ])('distinguishes complete and partial workspace response %j', async (response, complete) => {
    state.enabled = true;
    const spawn = vi.fn(async () => ok(JSON.stringify(response)));
    await expect(listStitchWorkspaces({ deps: deps(spawn) })).resolves.toEqual({ workspaces: [{ id: 'ws', label: 'ws' }], complete });
    expect(spawn.mock.calls[0][1]).toContain('--no-cache');
  });

  it.each(['{"success":false,"data":[]}', '{"success":true,"data":{"items":', '{"success":true,"data":{"unexpected":[]}}'])('refuses malformed or unsuccessful workspace reads', async (stdout) => {
    state.enabled = true;
    const spawn = vi.fn(async () => ok(stdout));
    await expect(listStitchWorkspaces({ deps: deps(spawn) })).rejects.toMatchObject({ code: 'STITCH_LIST_FAILED' });
  });

  it('starts the CLI sign-in without opening a browser on the server and returns the Google link', async () => {
    const { EventEmitter } = await import('node:events');
    state.enabled = true;
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), exitCode: null });
    const spawn = vi.fn(() => child);
    const started = startStitchLogin({ deps: { spawn, loadCli: vi.fn(async () => '/runtime/stitch.js') } });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    child.stdout.emit('data', 'If your browser does not open automatically, copy and paste this URL:\n\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y\n');
    await expect(started).resolves.toEqual({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y' });
    const [, args, options] = spawn.mock.calls[0];
    expect(args).toEqual(['/runtime/stitch.js', 'login']);
    expect(options.env).toMatchObject({ STITCH_NO_BROWSER: '1', STITCH_YOLO: 'loop' });
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('exit', 0);
  });
});

describe('helpers', () => {
  it('changing the workspace forgets the old context', async () => {
    state.enabled = true;
    state.settings = { [STITCH_SETTINGS_KEY]: { reportingEnabled: true, workspaceId: 'a', contextId: 'ctx', lastSentAt: '2026-08-30T00:00:00.000Z' } };
    await saveStitchWorkspace('b');
    expect(state.settings[STITCH_SETTINGS_KEY]).toMatchObject({ workspaceId: 'b', contextId: null, lastSentAt: null, reportingEnabled: false });
  });

  it('keeps PortOS secrets out of the CLI environment', () => {
    const inherited = { PATH: '/bin', HOME: '/home/fixture', STITCH_API_KEY: 'inherited', PORTOS_API_TOKEN: 'secret', PGPASSWORD: 'secret' };
    // Only the key resolveStitchAuth picked reaches the CLI.
    expect(stitchCliEnv('w', inherited)).not.toHaveProperty('STITCH_API_KEY');
    const env = stitchCliEnv('w', inherited, 'key');
    expect(env).toMatchObject({ STITCH_API_KEY: 'key', STITCH_WORKSPACE: 'w', HOME: '/home/fixture' });
    expect(env).not.toHaveProperty('PORTOS_API_TOKEN');
    expect(env).not.toHaveProperty('PGPASSWORD');
  });

  it('reads the context id inside the CLI result wrapper and rejects unknown workspace shapes', () => {
    expect(parseStitchContextId(JSON.stringify({ success: true, data: { name: 'workspaces/w/contexts/ctx-3' } }))).toBe('ctx-3');
    expect(parseStitchWorkspaces('{"success":true,"data":{"unexpected":1}}')).toBeNull();
    expect(parseStitchWorkspaces('nope')).toBeNull();
  });

  it('parses context ids defensively and normalizes malformed settings to unset', () => {
    expect(parseStitchContextId('{"item":{"id":"abc"}}')).toBe('abc');
    expect(parseStitchContextId('{"id":"../etc"}')).toBeNull();
    expect(parseStitchContextId('not json')).toBeNull();
    expect(normalizeStitchSettings({ workspaceId: 'bad id', lastSentAt: 'nope' })).toMatchObject({ workspaceId: null, lastSentAt: null });
  });

  it('is due daily, never without a workspace, and backs off after a failed attempt', () => {
    const now = Date.parse('2026-08-30T12:00:00.000Z');
    expect(isStitchReportDue({ workspaceId: null }, now)).toBe(false);
    expect(isStitchReportDue({ reportingEnabled: true, workspaceId: 'w', lastSentAt: null, lastAttemptAt: null }, now)).toBe(true);
    expect(isStitchReportDue({ reportingEnabled: true, workspaceId: 'w', lastSentAt: '2026-08-30T00:00:00.000Z' }, now)).toBe(false);
    expect(isStitchReportDue({ reportingEnabled: true, workspaceId: 'w', lastSentAt: '2026-08-29T10:00:00.000Z', lastAttemptAt: '2026-08-30T11:30:00.000Z' }, now)).toBe(false);
  });

  it('enabling reports schedules a later check, not an immediate send', async () => {
    vi.useFakeTimers();
    try {
      state.enabled = true;
      await saveStitchWorkspace('w');
      await saveStitchReportingEnabled(true, 'w');
      expect(await reconcileStitchReportingSchedule()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      await saveStitchReportingEnabled(false);
      expect(await reconcileStitchReportingSchedule()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { stopStitchReportingSchedule(); vi.useRealTimers(); }
  });

  it('runs no schedule while the feature is off', async () => {
    expect(await reconcileStitchReportingSchedule()).toBe(false);
  });
});
