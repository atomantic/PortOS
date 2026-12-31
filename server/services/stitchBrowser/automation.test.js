import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStitchBrowserStore } from './store.js';
import { createStitchBrowserAutomation as createAutomation, reserveStitchActivity } from './automation.js';
import { createMaintenanceAdmission } from '../../lib/maintenanceAdmission.js';
import { trackedRenderMap, listActiveRenders } from '../renderActivity.js';
import { summarizeSystemActivity } from '../../lib/systemIdle.js';
import { screenSelectedStitchPlans } from './selectedPlanScreening.js';
import { stitchRiskAllowed } from '../../lib/stitchEvaluationPolicy.js';
import { stitchBrowserConfigSchema } from '../../lib/stitchBrowserValidation.js';

const createStitchBrowserAutomation = options => createAutomation({ beginOperation: () => async () => {}, ...options });

const target = { appId: 'app-1', loopId: 'loop-1' };
const base = stitchBrowserConfigSchema.parse({ workspaceId: 'workspace-1', workspaceSlug: 'owner-123', loopName: 'Improve quality' });
const item = n => ({ itemId: `item-${n}`, insightId: `insight-${n}`, insightTitle: `Insight ${n}`, solutionTitle: `Solution ${n}`, active: true, taskCreated: false });
let dir, store, service, feature, readMetadata, browser, now, candidates, click, confirm, mode, sleep, createBrowserSession, session;
const identity = { repository: 'example/example-repo', repoSlug: 'example-repo' };
const repo = vi.fn(async () => identity);
const setup = (overrides = {}) => createStitchBrowserAutomation({ store, feature, repo, readMetadata, readAttempt: async entry => candidates.some(i => i.itemId === entry.lastStart.itemId && i.insightId === entry.lastStart.insightId && i.taskCreated), browser, health: async () => ({ connected: true }), cliAuth: async () => 'cli',
  runtimeReady: async () => true, instanceId: async () => 'fixture-install', notify: async () => {}, now: () => now, sleep, createBrowserSession, discover: async () => ({ workspaces: [] }), ...overrides });
const configure = (patch = {}) => service.save(target, { ...base, ...patch });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stitch-run-test-'));
  store = createStitchBrowserStore(join(dir, 'state.json'));
  now = Date.parse('2026-01-01T10:00:00Z');
  mode = 'CREATE_SUGGESTIONS';
  candidates = [item(1), item(2)];
  feature = vi.fn(async () => true);
  repo.mockResolvedValue(identity);
  readMetadata = vi.fn(async () => ({ mode, workspaceLabel: 'Example repo', recommendations: structuredClone(candidates), pending: candidates.filter(i => !i.taskCreated).map(i => ({ ...i })), candidate: candidates.find(i => !i.taskCreated) ?? null }));
  click = vi.fn();
  sleep = vi.fn(async ms => { now += ms; });
  session = { close: vi.fn(async () => {}) };
  createBrowserSession = vi.fn(() => session);
  confirm = true;
  browser = vi.fn(async (_entry, metadata, fn) => fn({ start: admit => admit({ verify: async () => {}, click: async onDispatch => {
    onDispatch();
    const state = await store.read();
    const current = state.entries.find(entry => entry.appId === _entry.appId && entry.loopId === _entry.loopId);
    expect(current.lastStart).toMatchObject({ itemId: metadata.candidate.itemId, state: 'pending' });
    click(metadata.candidate.itemId);
    if (confirm) candidates.find(i => i.itemId === metadata.candidate.itemId).taskCreated = true;
  } }) }));
  service = setup();
});
afterEach(async () => { service.stop(); await rm(dir, { recursive: true, force: true }); });

describe('Stitch browser automation', () => {
  it('discovers one complete roster, maps only exact current managed origins and never writes configuration', async () => {
    const workspace = { workspaceId: base.workspaceId, repository: identity.repository.toUpperCase(), label: 'Example', loops: [{ loopId: target.loopId, loopName: base.loopName, nativeMode: 'CREATE_ASSETS' }] };
    const other = { workspaceId: 'other', repository: 'example/unmanaged', label: 'Other', loops: [] };
    const multi = { workspaceId: 'multi', repository: null, repositories: [identity.repository, other.repository], label: 'Multiple', loops: [] };
    const discoverRoster = vi.fn(async () => ({ workspaces: [workspace, other, multi] }));
    const appRepo = vi.fn(async appId => appId === target.appId ? identity : null);
    const rosterService = createStitchBrowserAutomation({ store, feature, repo: appRepo, discoverRoster, activeApps: async () => [{ id: target.appId, name: 'Example app' }, { id: 'unavailable', name: 'Unavailable' }], browser });
    const [first, second] = await Promise.all([rosterService.roster(), rosterService.roster()]);
    expect(first).toEqual(second);
    expect(discoverRoster).toHaveBeenCalledTimes(1);
    expect(first.workspaces.map(w => w.apps)).toEqual([[{ appId: target.appId, appName: 'Example app', ...identity }], [], []]);
    expect(first.unavailableApps).toEqual([]);
    expect((await store.read()).entries).toEqual([]);
    expect(browser).not.toHaveBeenCalled();
    feature.mockResolvedValue(false);
    await expect(rosterService.roster()).rejects.toThrow(/Turn on Stitch/);
    expect(discoverRoster).toHaveBeenCalledTimes(1);
  });

  it('preserves discovered loops and verified bindings when one checkout was moved', async () => {
    const moved = { id: 'moved', name: 'Moved app' };
    const second = { id: 'second', name: 'Second app' };
    const secondIdentity = { repository: 'example/second', repoSlug: 'second' };
    const workspace = { workspaceId: base.workspaceId, repository: identity.repository, label: 'Example', loops: [{ loopId: target.loopId, loopName: base.loopName }] };
    const movedWorkspace = { workspaceId: 'moved-workspace', repository: 'example/moved', label: 'Moved', loops: [{ loopId: 'other-loop', loopName: 'Other loop' }] };
    const secondWorkspace = { workspaceId: 'second-workspace', repository: secondIdentity.repository, label: 'Second', loops: [] };
    const appRepo = vi.fn(async appId => {
      if (appId === moved.id) throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
      return appId === second.id ? secondIdentity : identity;
    });
    const discover = vi.fn();
    const local = createStitchBrowserAutomation({ store, feature, repo: appRepo, discover,
      discoverRoster: async () => ({ workspaces: [workspace, movedWorkspace, secondWorkspace] }),
      activeApps: async () => [{ id: target.appId, name: 'Example app' }, moved, second], browser });
    const result = await local.roster();
    expect(result.unavailableApps).toEqual([{ appId: moved.id, appName: moved.name }]);
    expect(result.workspaces.map(w => w.apps)).toEqual([[{ appId: target.appId, appName: 'Example app', ...identity }], [], [{ appId: second.id, appName: second.name, ...secondIdentity }]]);
    expect(result.workspaces.map(w => w.loops)).toEqual([workspace.loops, movedWorkspace.loops, secondWorkspace.loops]);
    await expect(local.discoverApp({ appId: moved.id })).rejects.toMatchObject({ message: expect.stringMatching(/repository path in Edit app/) });
    await expect(local.save({ appId: moved.id, loopId: 'other-loop' }, base)).rejects.toThrow();
    expect(discover).not.toHaveBeenCalled();
    expect((await store.read()).entries).toEqual([]);
    expect(browser).not.toHaveBeenCalled();
  });

  it('distinguishes failure to read the local app registry from a CLI sign-in failure', async () => {
    const local = createStitchBrowserAutomation({ store, feature, repo, discoverRoster: async () => ({ workspaces: [] }),
      activeApps: async () => { throw new Error('registry read failed'); }, browser });
    await expect(local.roster()).rejects.toThrow(/managed app registry/);
  });

  it('overlaps discoverRoster with bounded-concurrency repo lookups and preserves bindings and unavailableApps order', async () => {
    const remoteGate = Promise.withResolvers();
    let repoStartedWhileRemotePending = false;
    let inFlight = 0;
    let peak = 0;
    const apps = Array.from({ length: 6 }, (_, i) => ({ id: `app-${i + 1}`, name: `App ${i + 1}` }));
    const delays = [30, 5, 25, 10, 20, 1];
    const appRepo = vi.fn(async appId => {
      repoStartedWhileRemotePending = true;
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      const idx = Number(appId.split('-')[1]) - 1;
      await new Promise(resolve => setTimeout(resolve, delays[idx]));
      inFlight--;
      if (idx === 1 || idx === 4) throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
      return { repository: 'example/shared-repo', repoSlug: 'shared-repo' };
    });
    const discoverRoster = vi.fn(async () => {
      await remoteGate.promise;
      return { workspaces: [{ workspaceId: base.workspaceId, repository: 'example/shared-repo', label: 'Shared', loops: [] }] };
    });
    const local = createStitchBrowserAutomation({ store, feature, repo: appRepo, discoverRoster, activeApps: async () => apps, browser });
    const pending = local.roster();
    await vi.waitFor(() => expect(repoStartedWhileRemotePending).toBe(true));
    remoteGate.resolve();
    const result = await pending;
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(result.workspaces[0].apps.map(a => a.appId)).toEqual(['app-1', 'app-3', 'app-4', 'app-6']);
    expect(result.unavailableApps.map(a => a.appId)).toEqual(['app-2', 'app-5']);
  });

  it('avoids redundant getAppById reloads when activeApps supplies repoPath and archived, falling back when omitted', async () => {
    const getApp = vi.fn(async id => ({ id, name: 'Fallback app', repoPath: '/tmp/fallback', archived: false }));
    const readOrigin = vi.fn(async repoPath => ({
      host: 'github.com',
      fullName: repoPath === '/tmp/preloaded' ? 'example/preloaded' : 'example/fallback',
      repo: repoPath === '/tmp/preloaded' ? 'preloaded' : 'fallback',
    }));
    const local = createStitchBrowserAutomation({
      store, feature, getApp, readOrigin,
      discoverRoster: async () => ({
        workspaces: [
          { workspaceId: 'ws-1', repository: 'example/preloaded', label: 'Preloaded', loops: [] },
          { workspaceId: 'ws-2', repository: 'example/fallback', label: 'Fallback', loops: [] },
        ],
      }),
      activeApps: async () => [
        { id: 'app-preloaded', name: 'Preloaded app', repoPath: '/tmp/preloaded', archived: false },
        { id: 'app-fallback', name: 'Fallback app' },
      ],
      browser,
    });
    const result = await local.roster();
    expect(getApp).toHaveBeenCalledTimes(1);
    expect(getApp).toHaveBeenCalledWith('app-fallback');
    expect(readOrigin).toHaveBeenCalledWith('/tmp/preloaded');
    expect(readOrigin).toHaveBeenCalledWith('/tmp/fallback');
    expect(result.workspaces[0].apps.map(a => a.appId)).toEqual(['app-preloaded']);
    expect(result.workspaces[1].apps.map(a => a.appId)).toEqual(['app-fallback']);
  });

  it('preserves CLI discovery error precedence when both discoverRoster and activeApps fail', async () => {
    const local = createStitchBrowserAutomation({
      store, feature, repo,
      discoverRoster: async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        throw Object.assign(new Error('cli-login-required'), { stitchReason: 'cli-login-required' });
      },
      activeApps: async () => { throw new Error('registry read failed'); },
      browser,
    });
    await expect(local.roster()).rejects.toThrow(/Configure a Stitch CLI sign-in/);
  });

  it('preserves delayed CLI 429 rate-limit precedence over an earlier local app registry failure in roster', async () => {
    const remoteGate = Promise.withResolvers();
    let localFailed = false;
    const local = createStitchBrowserAutomation({
      store, feature, repo,
      discoverRoster: async () => {
        await remoteGate.promise;
        throw Object.assign(new Error('cli-rate-limited'), { stitchReason: 'cli-rate-limited' });
      },
      activeApps: async () => {
        localFailed = true;
        throw new Error('registry read failed');
      },
      browser,
    });
    const pending = local.roster();
    await vi.waitFor(() => expect(localFailed).toBe(true));
    remoteGate.resolve();
    await expect(pending).rejects.toThrow(/Stitch rate-limited this check/);
  });

  it('finds a URL only for a unique exact CLI workspace without saving or running', async () => {
    const workspace = { workspaceId: base.workspaceId, ...identity, label: 'Example', loops: [{ loopId: target.loopId, loopName: base.loopName }] };
    const discover = vi.fn(async () => ({ workspaces: [workspace] }));
    const resolveWorkspaceUrl = vi.fn(async (_workspace, { beforeOpen }) => { await beforeOpen(); return { url: 'https://stitch.google.com/loop/example/example-repo/loops' }; });
    const lookup = createStitchBrowserAutomation({ store, feature, repo, discover, resolveWorkspaceUrl, browser });
    expect(await lookup.findWorkspaceUrl({ appId: target.appId, workspaceId: base.workspaceId })).toHaveProperty('url');
    expect(resolveWorkspaceUrl).toHaveBeenCalledTimes(1);
    discover.mockResolvedValue({ workspaces: [workspace, { ...workspace, workspaceId: 'other' }] });
    await expect(lookup.findWorkspaceUrl({ appId: target.appId, workspaceId: base.workspaceId })).rejects.toThrow(/uniquely/);
    expect(resolveWorkspaceUrl).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries).toEqual([]);
    expect(browser).not.toHaveBeenCalled();
  });
  it('requires scoped browser proof for an alias and reuses saved exact route for another verified CLI loop without a second browser lookup', async () => {
    const workspace = { workspaceId: base.workspaceId, ...identity, label: 'Example', loops: [{ loopId: target.loopId, loopName: base.loopName }, { loopId: 'loop-2', loopName: 'Other' }] };
    const discover = vi.fn(async () => ({ workspaces: [workspace] }));
    const resolveWorkspaceUrl = vi.fn(async () => ({ url: 'https://stitch.google.com/loop/owner-123/browser-alias/loops' }));
    const make = () => createStitchBrowserAutomation({ store, feature, repo, discover, resolveWorkspaceUrl, now: () => now, browser, instanceId: async () => 'fixture-install', health: async () => ({ connected: false }), runtimeReady: async () => false, cliAuth: async () => 'none', notify: async () => {} });
    const lookup = make();
    const aliased = { ...base, browserRepoSlug: 'browser-alias' };
    await expect(lookup.save(target, aliased)).rejects.toThrow(/Find and verify/);
    await lookup.findWorkspaceUrl({ appId: target.appId, workspaceId: base.workspaceId });
    await expect(lookup.save({ ...target, appId: 'other-app' }, aliased)).rejects.toThrow(/Find and verify/);
    await expect(lookup.save({ ...target, loopId: 'wrong' }, aliased)).rejects.toThrow(/Find and verify/);
    expect((await lookup.save(target, aliased)).entries[0]).toMatchObject({ repoSlug: 'browser-alias', repository: identity.repository });
    expect((await store.read()).entries[0]).not.toHaveProperty('browserRepoSlug');
    await expect(lookup.save(target, { ...aliased, browserRepoSlug: 'bad-alias' })).rejects.toThrow(/identity is retained/);
    const resumed = make(); // no process-local locator proof remains
    const sibling = { ...target, loopId: 'loop-2' };
    discover.mockClear();
    feature.mockResolvedValue(false);
    await expect(resumed.save(sibling, { ...aliased, loopName: 'Other' })).rejects.toThrow(/Turn on Stitch/);
    expect(discover).not.toHaveBeenCalled();
    expect((await resumed.save(target, { ...aliased, intervalMinutes: 180 })).entries).toHaveLength(1);
    expect(discover).not.toHaveBeenCalled();
    feature.mockResolvedValue(true);
    await expect(resumed.save({ ...target, loopId: 'wrong' }, aliased)).rejects.toThrow(/Find and verify/);
    expect((await resumed.save(sibling, { ...aliased, loopName: 'Other' })).entries).toHaveLength(2);
    expect(resolveWorkspaceUrl).toHaveBeenCalledTimes(1);
    expect(browser).not.toHaveBeenCalled();
  });
  it('expires locator proof if no alias has been saved', async () => {
    const workspace = { workspaceId: base.workspaceId, ...identity, label: 'Example', loops: [{ loopId: target.loopId, loopName: base.loopName }] };
    const lookup = createStitchBrowserAutomation({ store, feature, repo, discover: async () => ({ workspaces: [workspace] }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/browser-alias/loops' }), now: () => now, instanceId: async () => 'fixture-install' });
    await lookup.findWorkspaceUrl({ appId: target.appId, workspaceId: base.workspaceId });
    now += 16 * 60_000;
    await expect(lookup.save(target, { ...base, browserRepoSlug: 'browser-alias' })).rejects.toThrow(/Find and verify/);
  });

  it('one-way native mode switch checks local feature/identity and does not configure or start a loop', async () => {
    const patch = vi.fn(async () => ({ nativeMode: 'CREATE_SUGGESTIONS' }));
    const switchNative = vi.fn(async (_entry, { dispatch }) => dispatch(patch));
    const nativeDispatch = vi.fn(async fn => ({ result: fn({ corrupt: false, settings: { instanceFeatures: { 'stitch-loop': { enabled: true } } } }) }));
    const native = createStitchBrowserAutomation({ store, feature, repo, switchNative, nativeDispatch, notify: async () => {}, browser });
    const config = { workspaceId: base.workspaceId, loopName: base.loopName, expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: '2026-01-01T00:01:00Z', confirmed: true };
    expect(await native.switchNativeMode(target, config)).toEqual({ nativeMode: 'CREATE_SUGGESTIONS' });
    expect(patch).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries).toEqual([]);
    await configure({ enabled: true, dryRun: false });
    await expect(native.switchNativeMode(target, config)).rejects.toThrow(/Disable live automation/);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(browser).not.toHaveBeenCalled();
  });
  it('refuses a native PATCH if the last serialized feature snapshot is disabled', async () => {
    const patch = vi.fn();
    const switchNative = vi.fn(async (_entry, { dispatch }) => dispatch(patch));
    const nativeDispatch = async fn => ({ result: fn({ corrupt: false, settings: { instanceFeatures: { 'stitch-loop': { enabled: false } } } }) });
    const native = createStitchBrowserAutomation({ store, feature, repo, switchNative, nativeDispatch, notify: async () => {} });
    await expect(native.switchNativeMode(target, { workspaceId: base.workspaceId, loopName: base.loopName, expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: '2026-01-01T00:01:00Z', confirmed: true })).rejects.toThrow(/disabled before/);
    expect(patch).not.toHaveBeenCalled();
  });

  it('prevents enabling live local automation while an explicit native change is in flight', async () => {
    const gate = Promise.withResolvers();
    const patch = vi.fn(async () => ({ nativeMode: 'CREATE_SUGGESTIONS' }));
    const switchNative = vi.fn(async (_entry, { dispatch }) => { await gate.promise; return dispatch(patch); });
    const nativeDispatch = vi.fn(async fn => ({ result: fn({ corrupt: false, settings: { instanceFeatures: { 'stitch-loop': { enabled: true } } } }) }));
    const native = createStitchBrowserAutomation({ store, feature, repo, switchNative, nativeDispatch, instanceId: async () => 'fixture-install', health: async () => ({ connected: false }), runtimeReady: async () => false, cliAuth: async () => 'none', notify: async () => {} });
    const switching = native.switchNativeMode(target, { workspaceId: base.workspaceId, loopName: base.loopName, expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: '2026-01-01T00:01:00Z', confirmed: true });
    await vi.waitFor(() => expect(switchNative).toHaveBeenCalled());
    await expect(native.save(target, { ...base, enabled: true, dryRun: false })).rejects.toThrow(/Wait for the native mode change/);
    expect((await store.read()).entries).toEqual([]);
    gate.resolve();
    await expect(switching).resolves.toMatchObject({ nativeMode: 'CREATE_SUGGESTIONS' });
    expect(patch).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries).toEqual([]);
  });

  it('defaults disabled/dry-run and does no reads on an off scheduler', async () => {
    feature.mockResolvedValue(false);
    expect((await configure()).entries[0]).toMatchObject({ enabled: false, dryRun: true, lastAttemptAt: null, history: [] });
    await service.tick();
    await expect(service.run(target)).rejects.toThrow(/Turn on/);
    expect(readMetadata).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
  });
  it('observes only the first current rank-one item in dry-run, never clicking', async () => {
    await configure();
    const status = await service.run(target);
    expect(status.entries[0].history).toEqual([expect.objectContaining({ outcome: 'dry-run', itemId: 'item-1', message: expect.stringContaining('1 of 2') })]);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(readMetadata).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();
    expect(status.entries[0].startedIds).toEqual([]);
  });
  it('Starts each current recommendation once, with a persisted fence before every click', async () => {
    await configure({ enabled: true, dryRun: false });
    const status = await service.run(target, { dryRun: false });
    expect(click.mock.calls).toEqual([['item-1'], ['item-2']]);
    expect(createBrowserSession).toHaveBeenCalledTimes(1);
    expect(browser.mock.calls.map(call => call[3].session)).toEqual([session, session]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(5_000, expect.any(AbortSignal));
    expect(Date.parse(status.entries[0].history[0].at) - Date.parse(status.entries[0].history[1].at)).toBeGreaterThanOrEqual(5_000);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(status.entries[0]).toMatchObject({ startedIds: ['item-1', 'item-2'], lastStart: { itemId: 'item-2', state: 'confirmed' }, history: [{ outcome: 'started', itemId: 'item-2' }, { outcome: 'started', itemId: 'item-1' }] });
    service.stop(); service = setup();
    await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(2);
    // Even a stale remote answer cannot replay an already-attempted item.
    candidates[0].taskCreated = false;
    expect((await service.run(target, { dryRun: false })).entries[0].lastResult.outcome).toBe('held');
    expect(click).toHaveBeenCalledTimes(2);
  });
  it('holds whole run on ambiguous click across restart; later exact task proof allows remaining candidate', async () => {
    await configure({ enabled: true, dryRun: false });
    confirm = false;
    let status = await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    expect(status.entries[0].lastResult.outcome).toBe('uncertain');
    service.stop(); service = setup();
    status = await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    expect(status.entries[0].lastStart.state).toBe('pending');
    candidates[0].taskCreated = true;
    confirm = true;
    status = await service.run(target, { dryRun: false });
    expect(click.mock.calls).toEqual([['item-1'], ['item-2']]);
    expect(status.entries[0].lastStart.state).toBe('confirmed');
  });
  it('uses bounded delayed CLI confirmation outside the browser callback without repeating a Start', async () => {
    const reads = [];
    let inBrowser = false;
    const originalBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => {
      inBrowser = true;
      try { return await originalBrowser(...args); } finally { inBrowser = false; }
    });
    service = setup({ readAttempt: async entry => {
      reads.push([entry.lastStart.itemId, now, inBrowser]);
      return candidates.some(value => value.itemId === entry.lastStart.itemId && value.insightId === entry.lastStart.insightId && value.taskCreated);
    } });
    await configure({ enabled: true, dryRun: false });
    confirm = false;
    const startAt = now;
    sleep.mockImplementationOnce(async ms => {
      expect(inBrowser).toBe(false);
      expect(ms).toBe(15_000);
      now += ms;
      candidates.find(value => value.itemId === 'item-1').taskCreated = true;
      confirm = true;
    });
    const result = await service.run(target, { dryRun: false });
    expect(click.mock.calls).toEqual([['item-1'], ['item-2']]);
    expect(reads).toEqual([['item-1', startAt, true], ['item-1', startAt + 15_000, false], ['item-2', startAt + 20_000, true]]);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([15_000, 5_000]);
    expect(result.entries[0].lastStart).toMatchObject({ itemId: 'item-2', state: 'confirmed' });
    expect(createBrowserSession).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
  });
  it('stops after two negative spaced readbacks and waits the full interval from final hold', async () => {
    const readAttempt = vi.fn(async () => false);
    service = setup({ readAttempt });
    await configure({ enabled: true, dryRun: false });
    confirm = false;
    const startAt = now;
    const result = await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledExactlyOnceWith('item-1');
    expect(readAttempt).toHaveBeenCalledTimes(3);
    expect(readAttempt.mock.calls.every(([entry]) => entry.lastStart.itemId === 'item-1')).toBe(true);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([15_000, 45_000]);
    expect(result.entries[0].lastResult).toMatchObject({ outcome: 'uncertain', at: new Date(startAt + 60_000).toISOString() });
    expect(result.entries[0].lastStart).toMatchObject({ itemId: 'item-1', state: 'pending' });
    now += 120 * 60_000 - 1;
    await service.tick();
    expect(readAttempt).toHaveBeenCalledTimes(3);
    expect(click).toHaveBeenCalledTimes(1);
  });
  it.each(['feature', 'settings', '429'])('halts delayed readback on %s without another remote read or click', async interruption => {
    const readAttempt = vi.fn(async () => false);
    service = setup({ readAttempt });
    await configure({ enabled: true, dryRun: false });
    confirm = false;
    sleep.mockImplementationOnce(async ms => {
      now += ms;
      if (interruption === 'feature') feature.mockResolvedValue(false);
      if (interruption === 'settings') await configure({ enabled: false, dryRun: true });
      if (interruption === '429') session.checkNavigation = () => { throw Object.assign(new Error('delayed 429'), { stitchReason: 'browser-rate-limited' }); };
    });
    const result = await service.run(target, { dryRun: false });
    expect(readAttempt).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-1');
    expect(result.entries[0].lastStart).toMatchObject({ itemId: 'item-1', state: 'pending' });
    expect(result.entries[0].lastResult.outcome).toBe('uncertain');
    if (interruption === '429') expect(result.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
  });
  it('blocks native asset creation mode and rechecks mode immediately before a Start', async () => {
    await configure({ enabled: true, dryRun: false });
    mode = 'CREATE_ASSETS';
    expect((await service.run(target, { dryRun: false })).entries[0].nativeMode).toBe(mode);
    expect(browser).not.toHaveBeenCalled();
    mode = 'CREATE_SUGGESTIONS';
    browser.mockImplementationOnce(async (_entry, _meta, fn) => { mode = 'SUBMIT_ASSETS'; return fn({ start: admit => admit({ verify: async () => {}, click: async () => {} }) }); });
    const status = await service.run(target, { dryRun: false });
    expect(status.entries[0].lastResult.outcome).toBe('held');
    expect(status.entries[0].startedIds).toEqual([]);
    expect(click).not.toHaveBeenCalled();
  });
  it('revalidates local saved config after browser preparation and refuses concurrent run', async () => {
    await configure({ enabled: true, dryRun: false });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    browser.mockImplementationOnce(async (_entry, _meta, fn) => { entered.resolve(); await release.promise; return fn({ start: admit => admit({ verify: async () => {}, click: async () => {} }) }); });
    const run = service.run(target, { dryRun: false });
    await entered.promise;
    await expect(service.run(target)).rejects.toThrow(/Another/);
    await configure({ enabled: false, dryRun: true });
    release.resolve();
    expect((await run).entries[0].lastResult.outcome).toBe('held');
    expect(click).not.toHaveBeenCalled();
  });
  it('an ambiguous Start blocks a different loop of the same repo and copied install state cannot Start', async () => {
    await configure({ enabled: true, dryRun: false });
    confirm = false;
    await service.run(target, { dryRun: false });
    const other = { ...target, loopId: 'loop-2' };
    await service.save(other, { ...base, loopName: 'Other loop', enabled: true, dryRun: false });
    await service.run(other, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    service.stop();
    service = createStitchBrowserAutomation({ store, feature, repo, readMetadata, browser, health: async () => ({ connected: true }), cliAuth: async () => 'cli',
      runtimeReady: async () => true, instanceId: async () => 'different-install', notify: async () => {}, now: () => now });
    expect((await service.run(target, { dryRun: false })).entries.find(e => e.loopId === target.loopId).lastResult.outcome).toBe('held');
    await expect(service.save(target, { ...base, enabled: true, dryRun: false })).rejects.toThrow(/different PortOS installation/);
    expect(click).toHaveBeenCalledTimes(1);
  });
  it('admits an HTTP run promptly and permits a saved disable while it is still checking', async () => {
    await configure({ enabled: true, dryRun: false });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    browser.mockImplementationOnce(async (_entry, _meta, fn) => { entered.resolve(); await release.promise; return fn({ start: admit => admit({ verify: async () => {}, click: async () => {} }) }); });
    const queued = await service.queueRun(target, { dryRun: false });
    expect(queued.running).toEqual([target]);
    await entered.promise;
    await expect(service.queueRun(target)).rejects.toThrow(/Another/);
    await configure({ enabled: false, dryRun: true });
    release.resolve();
    await vi.waitFor(async () => expect((await service.status()).running).toEqual([]));
    expect((await service.status()).entries[0].lastResult.outcome).toBe('held');
    expect(click).not.toHaveBeenCalled();
  });
  it('serializes a saved disable against final dispatch and never starts another item afterwards', async () => {
    await configure({ enabled: true, dryRun: false });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const order = [];
    browser.mockImplementationOnce(async (_entry, metadata, fn) => fn({ start: admit => admit({
      verify: (() => { let count = 0; return async () => { if (++count === 2) { entered.resolve(); await release.promise; } }; })(),
      click: async onDispatch => { onDispatch(); order.push('click'); click(metadata.candidate.itemId); candidates[0].taskCreated = true; },
    }) }));
    const run = service.run(target, { dryRun: false });
    await entered.promise;
    const disable = configure({ enabled: false, dryRun: true }).then(() => order.push('disabled'));
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([run, disable]);
    expect(order).toEqual(['click', 'disabled']);
    expect(click.mock.calls).toEqual([['item-1']]);
  });
  it('settles a known undispatched reservation when the feature is disabled during final DOM verification', async () => {
    await configure({ enabled: true, dryRun: false });
    browser.mockImplementationOnce(async (_entry, _metadata, fn) => fn({ start: admit => admit({
      verify: (() => { let count = 0; return async () => { if (++count === 2) feature.mockResolvedValue(false); }; })(),
      click: async onDispatch => { onDispatch(); click('unexpected'); },
    }) }));
    await expect(service.run(target, { dryRun: false })).rejects.toThrow(/Feature/);
    const entry = (await store.read()).entries[0];
    expect(entry.lastStart).toBeNull();
    expect(entry.startedIds).toEqual([]);
    expect(click).not.toHaveBeenCalled();
  });
  it('releases a pending receipt only when the final browser dispatch callback proves no click', async () => {
    await configure({ enabled: true, dryRun: false });
    browser.mockImplementationOnce(async (_entry, _metadata, fn) => fn({ start: admit => admit({
      verify: async () => {}, click: async () => { throw new Error('inner route drift before dispatch'); },
    }) }));
    const status = await service.run(target, { dryRun: false });
    expect(status.entries[0].lastStart).toBeNull();
    expect(status.entries[0].startedIds).toEqual([]);
    expect(status.entries[0].lastResult.outcome).toBe('held');
    browser.mockImplementationOnce(async (_entry, _metadata, fn) => fn({ start: admit => admit({
      verify: async () => {}, click: async onDispatch => { onDispatch(); throw new Error('click response lost'); },
    }) }));
    const ambiguous = await service.run(target, { dryRun: false });
    expect(ambiguous.entries[0].lastStart.state).toBe('pending');
    expect(ambiguous.entries[0].startedIds).toEqual(['item-1']);
    expect(ambiguous.entries[0].lastResult.outcome).toBe('uncertain');
  });
  it('honors interval and stops when disabled, even on a configured schedule', async () => {
    await configure({ enabled: true });
    await service.tick();
    expect(browser).toHaveBeenCalledTimes(1);
    now += 60 * 60 * 1000;
    await service.tick();
    expect(browser).toHaveBeenCalledTimes(1);
    now += 60 * 60 * 1000;
    await service.tick();
    expect(browser).toHaveBeenCalledTimes(2);
    await configure({ enabled: false });
    now += 3 * 60 * 60 * 1000;
    await service.tick();
    expect(browser).toHaveBeenCalledTimes(2);
  });
  it('keeps an empty loop CLI-only and does not create a browser session', async () => {
    candidates = [];
    await configure({ enabled: true, dryRun: false });
    const status = await service.run(target, { dryRun: false });
    expect(status.entries[0].lastResult.outcome).toBe('no-candidate');
    expect(readMetadata).toHaveBeenCalledTimes(1);
    expect(createBrowserSession).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });
  it('paces consecutive loops as well as members of the same live cohort', async () => {
    await configure({ enabled: true });
    await service.tick();
    const other = { ...target, loopId: 'loop-2' };
    await service.save(other, { ...base, loopName: 'Other loop', enabled: true });
    await service.tick();
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(60_000, expect.any(AbortSignal));
    expect(browser.mock.calls.map(call => call[0].loopId)).toEqual([target.loopId, other.loopId]);
    expect(click).not.toHaveBeenCalled();
  });
  it.each(['saved-disable', 'feature-disable'])('interrupts the quiet interval on %s without a second browser visit or CLI read', async invalidation => {
    await configure({ enabled: true, dryRun: false });
    const waitEntered = Promise.withResolvers();
    sleep.mockImplementationOnce((_ms, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      waitEntered.resolve();
    }));
    const run = service.run(target, { dryRun: false });
    // Attach before changing the feature; disabling the global feature
    // rejects the run, rather than writing another held outcome.
    const result = run.then(value => ({ value }), error => ({ error }));
    await waitEntered.promise;
    expect(click).toHaveBeenCalledTimes(1);
    expect(browser).toHaveBeenCalledTimes(1);
    const reads = readMetadata.mock.calls.length;
    if (invalidation === 'saved-disable') await configure({ enabled: false, dryRun: true });
    else {
      feature.mockResolvedValue(false);
      await service.reconcile();
    }
    const settled = await result;
    if (invalidation === 'saved-disable') expect(settled.value.entries[0].lastResult.outcome).toBe('held');
    else expect(settled.error).toBeDefined();
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(click).toHaveBeenCalledTimes(1);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
  });
  it('freshly checks native mode after the quiet interval and never dispatches the stale second recommendation', async () => {
    await configure({ enabled: true, dryRun: false });
    sleep.mockImplementationOnce(async ms => {
      now += ms;
      mode = 'CREATE_ASSETS';
    });
    const status = await service.run(target, { dryRun: false });
    expect(status.entries[0].lastResult.outcome).toBe('held');
    expect(click.mock.calls).toEqual([['item-1']]);
    expect(browser).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledTimes(1);
  });
  it('waits the full interval after the final outcome of a long live cohort', async () => {
    await configure({ enabled: true, dryRun: false });
    const startedAt = now;
    const originalBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => {
      now += 75 * 60_000;
      return originalBrowser(...args);
    });
    await service.tick();
    const [entry] = (await service.status()).entries;
    expect(click.mock.calls).toEqual([['item-1'], ['item-2']]);
    expect(entry.lastAttemptAt).toBe(new Date(startedAt).toISOString());
    expect(entry.lastResult).toMatchObject({ at: new Date(now).toISOString(), outcome: 'started', itemId: 'item-2' });
    const reads = readMetadata.mock.calls.length;

    // More than two hours elapsed while clearing the batch, not since the
    // final outcome. A restart preserves that distinction.
    service.stop();
    service = setup();
    await service.tick();
    now += 120 * 60_000 - 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    now += 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads + 1);
    expect(click).toHaveBeenCalledTimes(2);
    expect((await service.status()).entries[0].lastResult.outcome).toBe('no-candidate');
  });

  it.each(['held', 'uncertain', 'error'])('waits from a late %s outcome and rechecks without bypassing Start guards', async outcome => {
    await configure({ enabled: true, dryRun: false });
    const originalRead = readMetadata.getMockImplementation();
    readMetadata.mockImplementationOnce(async (...args) => {
      now += 130 * 60_000;
      if (outcome === 'error') throw Object.assign(new Error('rate-limited'), { stitchReason: 'cli-rate-limited' });
      if (outcome === 'held') mode = 'CREATE_ASSETS';
      if (outcome === 'uncertain') confirm = false;
      return originalRead(...args);
    });
    await service.tick();
    expect((await service.status()).entries[0].lastResult.outcome).toBe(outcome);
    const reads = readMetadata.mock.calls.length;
    const starts = click.mock.calls.length;
    now += 120 * 60_000 - 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    now += 1;
    await service.tick();
    expect(readMetadata.mock.calls.length).toBeGreaterThan(reads);
    if (outcome !== 'error') expect(click).toHaveBeenCalledTimes(starts);
    if (outcome === 'uncertain') expect((await service.status()).entries[0].lastStart.state).toBe('pending');
  });

  it.each([false, true])('uses a newer interrupted attempt or Start receipt after restart (receipt: %s)', async withReceipt => {
    await configure({ enabled: true, dryRun: false });
    candidates = [];
    await service.tick(); // an earlier completed outcome
    now += 180 * 60_000;
    const attempt = new Date(now).toISOString();
    const receipt = withReceipt ? { at: new Date(now + 60 * 60_000).toISOString(), itemId: 'item-1', insightId: 'insight-1', state: 'pending' } : null;
    await store.update(state => ({ ...state, entries: state.entries.map(entry => ({
      ...entry, lastAttemptAt: attempt, lastStart: receipt, startedIds: withReceipt ? ['item-1'] : [],
    })) }));
    if (receipt) now += 60 * 60_000;
    candidates = [item(1)];
    service.stop();
    service = setup();
    const reads = readMetadata.mock.calls.length;
    now += 120 * 60_000 - 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    now += 1;
    await service.tick();
    expect(readMetadata.mock.calls.length).toBeGreaterThan(reads);
    if (withReceipt) {
      expect(click).not.toHaveBeenCalled();
      expect((await service.status()).entries[0].lastStart.state).toBe('pending');
    } else {
      expect(click).toHaveBeenCalledWith('item-1');
    }
  });

  it('selects the oldest due loop by its latest outcome, not its initial attempt', async () => {
    const another = { ...target, loopId: 'loop-2' };
    await configure({ enabled: true });
    await service.save(another, { ...base, loopName: 'Other loop', enabled: true });
    const isoAgo = minutes => new Date(now - minutes * 60_000).toISOString();
    await store.update(state => ({ ...state, entries: state.entries.map(entry => ({
      ...entry,
      lastAttemptAt: isoAgo(entry.loopId === target.loopId ? 300 : 210),
      lastResult: { at: isoAgo(entry.loopId === target.loopId ? 130 : 200), outcome: 'no-candidate', message: 'No candidate' },
    })) }));
    candidates = [];
    await service.tick();
    expect(readMetadata.mock.calls[0][0]).toMatchObject(another);
    expect(readMetadata).toHaveBeenCalledTimes(1);
  });

  it.each(['cli-rate-limited', 'browser-rate-limited'])('persists an explicit %s global automatic cooldown across restart, disable, and a manual check', async stitchReason => {
    await configure({ enabled: true, intervalMinutes: 180 });
    const other = { ...target, loopId: 'loop-2' };
    await service.save(other, { ...base, loopName: 'Other loop', enabled: true });
    const error = Object.assign(new Error('rate limit'), { stitchReason });
    if (stitchReason === 'cli-rate-limited') readMetadata.mockRejectedValueOnce(error);
    else browser.mockRejectedValueOnce(error);
    await service.tick();
    const until = new Date(now + 180 * 60_000).toISOString();
    expect((await service.status())).toMatchObject({ automaticRateLimitUntil: until });
    expect((await store.read()).entries.find(entry => entry.loopId === target.loopId)).toMatchObject({
      rateLimitUntil: until, lastResult: { outcome: 'error', message: expect.stringContaining('180 minutes') },
    });
    const reads = readMetadata.mock.calls.length;
    service.stop();
    service = setup();
    await configure({ enabled: false }); // cannot implicitly reset provider cooldown
    now += 60_000;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    candidates = [];
    await service.run(other); // deliberate manual read is still available
    expect(readMetadata).toHaveBeenCalledTimes(reads + 1);
    expect((await service.status()).automaticRateLimitUntil).toBe(until);
    now += 179 * 60_000 - 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads + 1);
    now += 1;
    await service.tick();
    expect(readMetadata).toHaveBeenCalledTimes(reads + 2);
    expect((await service.status()).automaticRateLimitUntil).toBeNull();
    expect(click).not.toHaveBeenCalled();
  });
  it('also pauses automatic checks when a rate limit leaves a dispatched Start uncertain', async () => {
    service.stop();
    service = setup({ readAttempt: async () => {
      throw Object.assign(new Error('rate limit'), { stitchReason: 'cli-rate-limited' });
    } });
    await configure({ enabled: true, dryRun: false });
    await service.tick();
    const status = await service.status();
    expect(status.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(status.entries[0]).toMatchObject({ lastResult: { outcome: 'uncertain' }, lastStart: { state: 'pending' } });
    expect(click).toHaveBeenCalledTimes(1);
    expect(browser).toHaveBeenCalledTimes(1);
  });
  it('keeps a pending Start and global cooldown after a browser navigation rate limit at click dispatch', async () => {
    await configure({ enabled: true, dryRun: false });
    browser.mockImplementationOnce(async (_entry, _metadata, fn) => fn({ start: admit => admit({
      verify: async () => {},
      click: async onDispatch => {
        onDispatch();
        click('item-1');
        throw Object.assign(new Error('navigation rate limit'), { stitchReason: 'browser-rate-limited' });
      },
    }) }));
    const status = await service.run(target, { dryRun: false });
    expect(status.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(status.entries[0]).toMatchObject({ lastResult: { outcome: 'uncertain' }, lastStart: { state: 'pending' }, startedIds: ['item-1'] });
    expect(click.mock.calls).toEqual([['item-1']]);
    expect(browser).toHaveBeenCalledTimes(1);
  });
  it('preserves confirmed Start evidence if a rate limit surfaces after its positive readback', async () => {
    await configure({ enabled: true, dryRun: false });
    const originalBrowser = browser.getMockImplementation();
    browser.mockImplementationOnce(async (...args) => {
      await originalBrowser(...args);
      throw Object.assign(new Error('late navigation rate limit'), { stitchReason: 'browser-rate-limited' });
    });
    const status = await service.run(target, { dryRun: false });
    expect(status.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(status.entries[0]).toMatchObject({ lastResult: { outcome: 'error' }, lastStart: { state: 'confirmed' }, startedIds: ['item-1'],
      history: [expect.objectContaining({ outcome: 'error' }), expect.objectContaining({ outcome: 'started', itemId: 'item-1' })] });
    expect(click.mock.calls).toEqual([['item-1']]);
    expect(browser).toHaveBeenCalledTimes(1);
  });
  it('persists a delayed browser rate limit during the deliberate gap without dispatching another candidate', async () => {
    await configure({ enabled: true, dryRun: false });
    let limited = false;
    session.checkNavigation = () => {
      if (limited) throw Object.assign(new Error('late navigation rate limit'), { stitchReason: 'browser-rate-limited' });
    };
    sleep.mockImplementationOnce(async ms => { now += ms; limited = true; });
    const status = await service.run(target, { dryRun: false });
    expect(status.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(status.entries[0]).toMatchObject({ lastResult: { outcome: 'error' }, lastStart: { state: 'confirmed', itemId: 'item-1' }, startedIds: ['item-1'] });
    expect(click.mock.calls).toEqual([['item-1']]);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('persists terminal direct-close 429 after an exact %s confirmation, without retrying its receipt', async confirmed => {
    await configure({ enabled: true, dryRun: false });
    candidates = [item(1)];
    confirm = confirmed;
    let limited = false;
    session.checkNavigation = () => { if (limited) throw Object.assign(new Error('late final 429'), { stitchReason: 'browser-rate-limited' }); };
    session.close.mockImplementation(async () => { limited = true; });
    const result = await service.run(target, { dryRun: false });
    expect(result.automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(result.entries[0]).toMatchObject({ startedIds: ['item-1'], lastStart: { state: confirmed ? 'confirmed' : 'pending', itemId: 'item-1' },
      lastResult: { outcome: confirmed ? 'error' : 'uncertain' } });
    expect(result.entries[0].history.some(event => event.outcome === (confirmed ? 'started' : 'uncertain'))).toBe(true);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-1');
    expect(session.close).toHaveBeenCalledExactlyOnceWith();
  });
  it('refuses a changed repo or workspace and never rewrites an unreadable store', async () => {
    await configure();
    await expect(configure({ workspaceId: 'other' })).rejects.toThrow(/identity/);
    repo.mockResolvedValue({ repository: 'other/repo', repoSlug: 'repo' });
    expect((await service.run(target)).entries[0].lastResult.outcome).toBe('held');
    expect(browser).not.toHaveBeenCalled();
    await writeFile(join(dir, 'state.json'), '{bad');
    await expect(configure()).rejects.toThrow();
    await expect(service.run(target)).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });
});

describe('app-wide scheduled evaluator', () => {
  const binding = { workspaceId: base.workspaceId, workspaceSlug: base.workspaceSlug, browserRepoSlug: identity.repoSlug };
  const plan = (id) => `Detailed full server-only plan for ${id}.`;
  const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
  const cohortFor = (loop, policy = 'balanced', risk = 'LOW', planFor = plan) => [{ workspaceId: binding.workspaceId, loopId: loop, loopName: loop === target.loopId ? base.loopName : 'Other',
    insightId: loop === target.loopId ? 'insight-1' : 'insight-2', insightTitle: 'Relevant improvement', assessments: [
      { itemId: loop === target.loopId ? 'item-1' : 'item-3', rank: 1, solutionTitle: 'Default', axes: { risk: { level: 'LOW' } }, selectable: true },
      { itemId: loop === target.loopId ? 'item-2' : 'item-4', rank: 2, solutionTitle: 'Alternative', axes: { risk: { level: risk } }, selectable: stitchRiskAllowed(policy, risk) },
    ].map(assessment => ({ ...assessment, specSha256: hash(planFor(assessment.itemId)) })) }];
  const metadataFor = (entry, options = {}, mode = 'CREATE_SUGGESTIONS', risk = 'LOW', planFor = plan) => {
    const cohort = cohortFor(entry.loopId, options.policy, risk, planFor);
    return { mode, workspaceLabel: 'Example repo', cohort, ...(options.fullSpecIds ? { fullSpecs: cohort.flatMap(item => item.assessments.filter(assessment => options.fullSpecIds.includes(assessment.itemId)).map(assessment => ({ itemId: assessment.itemId, insightId: item.insightId, specMarkdown: planFor(assessment.itemId) }))) } : {}) };
  };
  const payload = { decisions: [
    { workspaceId: binding.workspaceId, insightId: 'insight-1', assessmentId: 'item-2', rationale: 'Smaller aligned scope' },
    { workspaceId: binding.workspaceId, insightId: 'insight-2', assessmentId: null, rationale: 'Already delivered' },
  ] };
  const setupEvaluation = async (dryRun = true, { policy = 'balanced', risk = 'LOW', screen = vi.fn(async () => ({ ok: true, safe: true })), maxChars = 100_000, planFor = plan, ...overrides } = {}) => {
    candidates[1].insightId = 'insight-1';
    const workspace = { workspaceId: binding.workspaceId, ...identity, label: 'Example repo',
      loops: [{ loopId: target.loopId, loopName: base.loopName }, { loopId: 'loop-2', loopName: 'Other' }] };
    const discover = vi.fn(async () => ({ workspaces: [workspace] }));
    readMetadata.mockImplementation(async (entry, options) => metadataFor(entry, options, 'CREATE_SUGGESTIONS', risk, planFor));
    service = setup({ discover, screenSelectedPlans: (selected, specs) => screenSelectedStitchPlans(selected, specs, { screen, getLimit: async () => maxChars }), resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }), ...overrides });
    await service.findWorkspaceUrl({ appId: target.appId, workspaceId: binding.workspaceId });
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun, policy, bindings: [binding] });
    return discover;
  };
  const setupGroupedEvaluation = async (overrides = {}) => {
    await setupEvaluation(false, overrides);
    const extra = { workspaceId: binding.workspaceId, loopId: target.loopId, loopName: base.loopName,
      insightId: 'insight-3', insightTitle: 'Another same-loop improvement', assessments: [{ itemId: 'item-5', rank: 1,
        solutionTitle: 'Another default', axes: { risk: { level: 'LOW' } }, selectable: true, specSha256: hash(plan('item-5')) }] };
    candidates.push({ ...item(4), insightId: 'insight-2' }, { ...item(5), insightId: extra.insightId });
    readMetadata.mockImplementation(async (entry, options) => {
      const result = metadataFor(entry, options);
      if (entry.loopId !== target.loopId) return result;
      return { ...result, cohort: [...result.cohort, extra], ...(options?.fullSpecIds ? {
        fullSpecs: [...result.fullSpecs, ...(options.fullSpecIds.includes('item-5') ? [{ itemId: 'item-5', insightId: extra.insightId, specMarkdown: plan('item-5') }] : [])],
      } : {}) };
    });
    const selected = { decisions: [payload.decisions[0], { ...payload.decisions[1], assessmentId: 'item-4', rationale: 'Aligned second loop' },
      { workspaceId: binding.workspaceId, insightId: extra.insightId, assessmentId: 'item-5', rationale: 'Aligned same loop' }] };
    const sessions = [];
    createBrowserSession.mockImplementation(entry => {
      const owned = { loopId: entry.loopId, close: vi.fn(async () => {}), checkNavigation: vi.fn() };
      sessions.push(owned);
      return owned;
    });
    return { snapshot: await service.prepareEvaluation(target.appId), selected, sessions };
  };
  function realActivityGate() {
    const admission = createMaintenanceAdmission(dir);
    const activity = trackedRenderMap('stitch-activity-test', { noun: 'Stitch operation', admission });
    return { admission, beginOperation: () => reserveStitchActivity(activity) };
  }

  it('fences the prepared-rank to durable-model handoff even after a nested read has released', async () => {
    const { admission, beginOperation } = realActivityGate();
    const releaseHandoff = beginOperation();
    let update;
    await releaseHandoff.run(async () => {
      update = admission.deferredUpdate.request();
      expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
      const releaseNested = beginOperation();
      try {
        expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
      } finally { await releaseNested(); }
      expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
    });
    await releaseHandoff();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
  });

  it('fences automatic update during post-model browser delivery, even with zero active CoS agents', async () => {
    const { admission, beginOperation } = realActivityGate();
    await setupEvaluation(false, { beginOperation });
    const snapshot = await service.prepareEvaluation(target.appId);
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await gate.promise;
      return actualBrowser(...args);
    });
    const delivery = service.executeEvaluation(snapshot, payload);
    await entered.promise;
    expect(summarizeSystemActivity({ agents: { active: 0, queued: 0 }, renders: listActiveRenders() }).blockers)
      .toContainEqual(expect.objectContaining({ kind: 'render:stitch-activity-test', label: '1 Stitch operation running' }));
    const update = admission.deferredUpdate.request();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
    gate.resolve();
    expect(await delivery).toBe(true);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect((await store.read()).evaluationApps[0].lastResult.outcome).toBe('completed');
    expect(listActiveRenders().some(row => row.kind === 'stitch-activity-test')).toBe(false);
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
    const calls = readMetadata.mock.calls.length;
    expect(await service.prepareEvaluation(target.appId)).toMatchObject({ skip: { recordExecution: false } });
    expect(readMetadata).toHaveBeenCalledTimes(calls);
  });

  it('keeps the update fence through the full inter-loop quiet gap and final report', async () => {
    const { admission, beginOperation } = realActivityGate();
    const { snapshot, selected } = await setupGroupedEvaluation({ beginOperation });
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    sleep.mockImplementation(async ms => {
      if (ms === 60_000) {
        entered.resolve();
        await gate.promise;
      }
      now += ms;
    });
    const delivery = service.executeEvaluation(snapshot, selected);
    await entered.promise;
    expect(click.mock.calls).toEqual([['item-2'], ['item-5']]);
    const update = admission.deferredUpdate.request();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
    gate.resolve();
    expect(await delivery).toBe(true);
    expect(click.mock.calls).toEqual([['item-2'], ['item-5'], ['item-4']]);
    expect((await store.read()).evaluationApps[0].lastResult.outcome).toBe('completed');
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
  });

  it.each([true, false])('fences update through both delayed confirmation waits and terminal cleanup (exact positive: %s)', async positive => {
    const { admission, beginOperation } = realActivityGate();
    const { snapshot, selected, sessions } = await setupGroupedEvaluation({ beginOperation });
    selected.decisions[1].assessmentId = null;
    selected.decisions[2].assessmentId = null;
    confirm = false;
    let update;
    const waits = [];
    sleep.mockImplementation(async ms => {
      waits.push(ms);
      expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
      if (!update) update = admission.deferredUpdate.request();
      expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
      expect(listActiveRenders().some(row => row.kind === 'stitch-activity-test')).toBe(true);
      now += ms;
      if (ms === 45_000 && positive) candidates.find(value => value.itemId === 'item-2').taskCreated = true;
      sessions[0].close.mockImplementation(async () => {
        expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
        expect((await store.read()).entries[0].lastStart.state).toBe(positive ? 'confirmed' : 'pending');
      });
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(positive);
    expect(waits).toEqual([15_000, 45_000]);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(sessions[0].close).toHaveBeenCalledExactlyOnceWith();
    const state = await store.read();
    expect(state.evaluationApps[0].lastResult.outcome).toBe(positive ? 'completed' : 'uncertain');
    expect(state.evaluationApps[0].lastDecisions[0].outcome).toBe(positive ? 'started' : 'uncertain');
    expect(listActiveRenders().some(row => row.kind === 'stitch-activity-test')).toBe(false);
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
  });

  it('holds completed model output without remote work if maintenance won before delivery admission', async () => {
    const { admission, beginOperation } = realActivityGate();
    await setupEvaluation(false, { beginOperation });
    const snapshot = await service.prepareEvaluation(target.appId);
    const update = admission.deferredUpdate.request();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
    const reads = readMetadata.mock.calls.length;
    expect(await service.executeEvaluation(snapshot, payload)).toBe(false);
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(browser).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect((await store.read()).evaluationApps[0].lastResult).toMatchObject({
      outcome: 'held', message: expect.stringMatching(/maintenance.*No Start was attempted/),
    });
  });

  it('refuses new native or direct browser work after an update wins admission', async () => {
    const { admission, beginOperation } = realActivityGate();
    service = setup({ beginOperation });
    await configure({ enabled: true, dryRun: false });
    const update = admission.deferredUpdate.request();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
    await expect(service.queueRun(target, { dryRun: false })).rejects.toHaveProperty('code', 'MAINTENANCE_HELD');
    await expect(service.switchNativeMode(target, { workspaceId: base.workspaceId })).rejects.toHaveProperty('code', 'MAINTENANCE_HELD');
    expect(readMetadata).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
    expect((await store.read()).entries[0].lastAttemptAt).toBeNull();
  });

  it('groups exact same-loop Starts in one session at five seconds, keeps the long cross-loop gap, and preserves report order', async () => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    const times = [];
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => { times.push(now); return actualBrowser(...args); });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(true);
    expect(click.mock.calls).toEqual([['item-2'], ['item-5'], ['item-4']]);
    expect(times).toEqual([times[0], times[0] + 5_000, times[0] + 65_000]);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([5_000, 60_000]);
    expect(sessions.map(value => value.loopId)).toEqual([target.loopId, 'loop-2']);
    expect(browser.mock.calls.map(call => call[3].session)).toEqual([sessions[0], sessions[0], sessions[1]]);
    for (const owned of sessions) expect(owned.close).toHaveBeenCalledExactlyOnceWith();
    const state = await store.read();
    expect(state.evaluationApps[0].lastDecisions.map(value => [value.assessmentId, value.outcome])).toEqual([['item-2', 'started'], ['item-4', 'started'], ['item-5', 'started']]);
    expect(state.entries.find(value => value.loopId === target.loopId).startedIds).toEqual(['item-2', 'item-5']);
    expect(state.entries.find(value => value.loopId === 'loop-2').startedIds).toEqual(['item-4']);
    for (const insightId of ['insight-1', 'insight-3', 'insight-2']) {
      expect(readMetadata.mock.calls.filter(([, options]) => options?.insightId === insightId)).toHaveLength(2);
    }
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(click).toHaveBeenCalledTimes(3);
    expect(sessions).toHaveLength(2);
  });
  it('delayed exact confirmation allows the rest of a freshly verified app cohort without clicking twice', async () => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    confirm = false;
    sleep.mockImplementationOnce(async ms => {
      expect(ms).toBe(15_000);
      expect(sessions[0].close).not.toHaveBeenCalled();
      // No other app/loop can enter delivery while the original receipt waits.
      await expect(service.run(target, { dryRun: false })).rejects.toThrow(/Another Stitch/);
      expect((await service.status()).running).toHaveLength(1);
      now += ms;
      candidates.find(value => value.itemId === 'item-2').taskCreated = true;
      confirm = true;
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(true);
    expect(click.mock.calls).toEqual([['item-2'], ['item-5'], ['item-4']]);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([15_000, 5_000, 60_000]);
    expect(sessions).toHaveLength(2);
    const state = await store.read();
    expect(state.evaluationApps[0].lastDecisions.every(value => value.outcome === 'started')).toBe(true);
    expect(state.entries[0].startedIds).toEqual(['item-2', 'item-5']);
  });
  it('reconciles only an exact historical uncertain receipt on the next due app evaluation without changing its cadence', async () => {
    const { snapshot, selected } = await setupGroupedEvaluation();
    confirm = false;
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    const prior = (await store.read()).evaluationApps[0].reports[0];
    expect(prior.decisions.map(value => value.outcome)).toEqual(['uncertain', 'held', 'held']);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    // A stale or wrong item cannot release the fence even after the bounded checks.
    candidates.find(value => value.itemId === 'item-1').taskCreated = true;
    now += 120 * 60_000 - 1;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true })).toHaveProperty('skip.reason', 'stitch-evaluation-cooldown');
    now += 1;
    candidates.find(value => value.itemId === 'item-2').taskCreated = true;
    // Recreate the service to prove no process-local acknowledgement is needed.
    service.stop();
    const workspace = { workspaceId: binding.workspaceId, ...identity, label: 'Example repo',
      loops: [{ loopId: target.loopId, loopName: base.loopName }, { loopId: 'loop-2', loopName: 'Other' }] };
    service = setup({ discover: async () => ({ workspaces: [workspace] }) });
    const fresh = await service.prepareEvaluation(target.appId, { scheduled: true });
    expect(fresh.cohort.find(value => value.insightId === 'insight-1').assessments.every(value => !value.selectable)).toBe(true);
    expect(fresh.cohort.find(value => value.insightId === 'insight-2').assessments.some(value => value.selectable)).toBe(true);
    const settled = await store.read();
    const historical = settled.evaluationApps[0].reports[0];
    expect(historical).toMatchObject({ id: prior.id, at: prior.at, outcome: 'held' });
    expect(historical.decisions.map(value => value.outcome)).toEqual(['started', 'held', 'held']);
    expect(historical.decisions[0].deliveryReason).toMatch(/Stitch now confirms/);
    expect(settled.evaluationApps[0].lastResult.at).toBe(prior.at);
    expect(settled.entries[0].lastStart).toMatchObject({ itemId: 'item-2', state: 'confirmed' });
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
  });
  it('keeps exact delayed confirmation when 429 arrives during readback and stops the remaining app delivery', async () => {
    let limited = false;
    const { snapshot, selected, sessions } = await setupGroupedEvaluation({ readAttempt: async entry => {
      const confirmed = candidates.some(value => value.itemId === entry.lastStart.itemId && value.insightId === entry.lastStart.insightId && value.taskCreated);
      if (confirmed) limited = true;
      return confirmed;
    } });
    confirm = false;
    sleep.mockImplementationOnce(async ms => {
      now += ms;
      candidates.find(value => value.itemId === 'item-2').taskCreated = true;
      // The read starts with a healthy listener, then observes the 429
      // while its already-dispatched receipt gets positive readback.
      sessions[0].checkNavigation.mockImplementation(() => {
        if (limited) throw Object.assign(new Error('delayed 429'), { stitchReason: 'browser-rate-limited' });
      });
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    const state = await store.read();
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(state.entries[0].lastStart).toMatchObject({ state: 'confirmed', itemId: 'item-2' });
    expect(state.evaluationApps[0].lastDecisions.map(value => value.outcome)).toEqual(['started', 'held', 'held']);
    expect((await service.status()).automaticRateLimitUntil).not.toBeNull();
  });
  it.each([5_000, 60_000])('retains the prior listener through a %d ms evaluation gap and persists delayed 429 without another Start', async gap => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    if (gap === 60_000) selected.decisions[2].assessmentId = null;
    sleep.mockImplementationOnce(async ms => {
      expect(ms).toBe(gap);
      expect(sessions[0].close).not.toHaveBeenCalled();
      now += ms;
      sessions[0].checkNavigation.mockImplementation(() => { throw Object.assign(new Error('late navigation 429'), { stitchReason: 'browser-rate-limited' }); });
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(browser).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].close).toHaveBeenCalledExactlyOnceWith();
    expect((await service.status()).automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    const state = await store.read();
    expect(state.entries.find(value => value.loopId === target.loopId).startedIds).toEqual(['item-2']);
    expect(state.evaluationApps[0].lastDecisions.find(value => value.assessmentId === 'item-2').outcome).toBe('started');
  });
  it('observes a delayed 429 while closing the previous loop tab before opening a new one', async () => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    selected.decisions[2].assessmentId = null;
    sleep.mockImplementationOnce(async ms => {
      expect(ms).toBe(60_000);
      now += ms;
      sessions[0].close.mockImplementation(async () => {
        sessions[0].checkNavigation.mockImplementation(() => { throw Object.assign(new Error('late 429 during close'), { stitchReason: 'browser-rate-limited' }); });
      });
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].close).toHaveBeenCalledExactlyOnceWith();
    expect((await service.status()).automaticRateLimitUntil).not.toBeNull();
  });
  it.each([true, false])('persists terminal evaluation-close 429 while preserving %s confirmed/uncertain receipts and decisions', async confirmed => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    selected.decisions[1].assessmentId = null;
    selected.decisions[2].assessmentId = null;
    confirm = confirmed;
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => {
      const result = await actualBrowser(...args);
      sessions[0].close.mockImplementation(async () => {
        sessions[0].checkNavigation.mockImplementation(() => { throw Object.assign(new Error('late final 429'), { stitchReason: 'browser-rate-limited' }); });
      });
      return result;
    });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(sessions[0].close).toHaveBeenCalledExactlyOnceWith();
    expect((await service.status()).automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    const state = await store.read();
    expect(state.entries[0]).toMatchObject({ startedIds: ['item-2'], lastStart: { state: confirmed ? 'confirmed' : 'pending' } });
    expect(state.evaluationApps[0].lastResult.outcome).toBe(confirmed ? 'held' : 'uncertain');
    expect(state.evaluationApps[0].lastDecisions[0].outcome).toBe(confirmed ? 'started' : 'uncertain');
    expect(await service.prepareEvaluation(target.appId)).toHaveProperty('skip.reason', 'stitch-evaluation-rate-limit');
  });
  it('revokes app authority during the short same-loop gap without another CLI read, browser visit, or receipt', async () => {
    const { snapshot, selected, sessions } = await setupGroupedEvaluation();
    const waiting = Promise.withResolvers();
    sleep.mockImplementationOnce((ms, signal) => new Promise((_resolve, reject) => {
      expect(ms).toBe(5_000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      waiting.resolve();
    }));
    const outcome = service.executeEvaluation(snapshot, selected);
    await waiting.promise;
    const reads = readMetadata.mock.calls.length;
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, bindings: [binding] });
    expect(await outcome).toBe(false);
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    expect(browser).toHaveBeenCalledTimes(1);
    expect(sessions[0].close).toHaveBeenCalledExactlyOnceWith();
    expect((await store.read()).entries[0].startedIds).toEqual(['item-2']);
  });
  it('evaluates both loops, chooses exact rank B or skip, dry-run never clicks, and stores separate choices and delivery', async () => {
    await setupEvaluation();
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(snapshot.loops).toHaveLength(2);
    expect(snapshot.cohort).toHaveLength(2);
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(browser.mock.calls[0][1].candidate).toMatchObject({ rank: 2, itemId: 'item-2' });
    expect(click).not.toHaveBeenCalled();
    const app = (await store.read()).evaluationApps[0];
    expect(app.lastDecisions).toMatchObject([
      { selection: 'alternative', chosenRank: 2, recommendedAssessmentId: 'item-1', outcome: 'dry-run', loopId: 'loop-1' },
      { selection: 'skip', outcome: 'skipped', loopId: 'loop-2' },
    ]);
    expect(app.reports).toHaveLength(1);
    expect(app.lastResult.outcome).toBe('dry-run');
    await expect(service.queueRun(target)).rejects.toThrow(/CoS evaluation/);
    expect(await service.executeEvaluation(snapshot, { decisions: [] })).toBe(false);
    const next = (await store.read()).evaluationApps[0];
    expect(next.lastResult.outcome).toBe('invalid');
    expect(next.lastDecisions).toEqual([]);
    expect(next.reports).toHaveLength(2);
    expect(next.reports[1].decisions).toHaveLength(2);
  });
  it('anchors the automatic two-hour cooldown to batch completion, not its earlier queue time, and leaves manual Run Now unchanged', async () => {
    await setupEvaluation();
    const queuedAt = now;
    const snapshot = await service.prepareEvaluation(target.appId, { scheduled: true });
    // A slow model finishes 95 minutes after queueing.
    now += 95 * 60_000;
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    const completedAt = now;
    expect(completedAt).toBeGreaterThan(queuedAt);
    const reads = readMetadata.mock.calls.length;
    now = queuedAt + 120 * 60_000;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true })).toEqual({ skip: {
      reason: 'stitch-evaluation-cooldown', recordExecution: false, until: new Date(completedAt + 120 * 60_000).toISOString(),
    } });
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(await service.prepareEvaluation(target.appId, { scheduled: false })).toHaveProperty('cohort');
    now = completedAt + 120 * 60_000 - 1;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true })).toHaveProperty('skip.reason', 'stitch-evaluation-cooldown');
    now += 1;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true })).toHaveProperty('cohort');
  });
  it('anchors a held batch cooldown and distinguishes the failed recommendation from remaining unattempted selections', async () => {
    await setupEvaluation(false);
    const selected = structuredClone(payload);
    selected.decisions[1].assessmentId = 'item-4';
    browser.mockRejectedValueOnce(Object.assign(new Error('secret-raw-browser-debug https://example.invalid/private?token=never-persist'), { name: 'TimeoutError' }));
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    const state = await store.read();
    expect(state.evaluationApps[0].lastDecisions).toMatchObject([
      { outcome: 'held', deliveryReason: expect.stringContaining('browser timed out') },
      { outcome: 'held', deliveryReason: expect.stringContaining('Not checked because a preceding') },
    ]);
    expect(JSON.stringify(state)).not.toMatch(/secret-raw-browser-debug|never-persist/);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();
    expect((await service.prepareEvaluation(target.appId, { scheduled: true })).skip.reason).toBe('stitch-evaluation-cooldown');
  });
  it('holds every selected Start if an omitted full plan fails mandatory screening, without putting raw plans in prompt snapshots or reports', async () => {
    const hidden = 'SYNTHETIC-UNSAFE-FULL-PLAN';
    const screen = vi.fn(async ({ content }) => ({ ok: true, safe: !content.includes(hidden) }));
    await setupEvaluation(false, { screen, planFor: id => id === 'item-4' ? hidden : plan(id) });
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(JSON.stringify(snapshot)).not.toContain(hidden);
    const selected = structuredClone(payload);
    selected.decisions[1].assessmentId = 'item-4';
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(screen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: expect.stringContaining(hidden), source: 'stitch-recommendation', policy: { classifierMode: 'required' } }));
    expect(screen.mock.calls[0][0].content).toContain(plan('item-2'));
    expect(browser).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    const state = await store.read();
    expect(state.entries).toEqual([]);
    expect(state.evaluationApps[0].lastResult.message).toMatch(/security screening/);
    expect(state.evaluationApps[0].lastDecisions.map(decision => decision.outcome)).toEqual(['held', 'held']);
    expect(JSON.stringify(state)).not.toContain(hidden);
  });
  it('screens all batches before any Start and refuses a mismatched full plan hash before screening', async () => {
    const screen = vi.fn(async () => ({ ok: true, safe: true }));
    await setupEvaluation(false, { screen, maxChars: 150 });
    const snapshot = await service.prepareEvaluation(target.appId);
    const selected = structuredClone(payload);
    selected.decisions[1].assessmentId = 'item-4';
    screen.mockResolvedValueOnce({ ok: true, safe: true }).mockResolvedValueOnce({ ok: false });
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(screen).toHaveBeenCalledTimes(2);
    expect(click).not.toHaveBeenCalled();
    const prior = screen.mock.calls.length;
    readMetadata.mockImplementation(async (entry, options) => ({
      ...metadataFor(entry, options), fullSpecs: (metadataFor(entry, options).fullSpecs || []).map(spec => ({ ...spec, specMarkdown: 'mismatched bytes' })),
    }));
    expect(await service.executeEvaluation(snapshot, selected)).toBe(false);
    expect(screen).toHaveBeenCalledTimes(prior);
    expect(click).not.toHaveBeenCalled();
  });
  it('holds unknown and high risk under balanced; explicit long-term policy permits exact known high only and invalidates older grants', async () => {
    const screen = vi.fn(async () => ({ ok: true, safe: true }));
    await setupEvaluation(false, { risk: 'HIGH', screen });
    const balanced = await service.prepareEvaluation(target.appId);
    expect(balanced.cohort[0].assessments[1].selectable).toBe(false);
    expect(await service.executeEvaluation(balanced, payload)).toBe(false);
    expect(screen).not.toHaveBeenCalled();
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: false, policy: 'long-term-correctness', bindings: [binding] });
    expect(await service.executeEvaluation(balanced, { decisions: payload.decisions.map(decision => ({ ...decision, assessmentId: null })) })).toBe(false);
    const longTerm = await service.prepareEvaluation(target.appId);
    expect(longTerm.cohort[0].assessments[1].selectable).toBe(true);
    const justified = { decisions: payload.decisions.map(decision => ({ ...decision, rationale: 'Root cause fix corrects shared design despite larger engineering risk' })) };
    expect(await service.executeEvaluation(longTerm, justified)).toBe(true);
    const app = (await store.read()).evaluationApps[0];
    expect(app.lastResult.policy).toBe('long-term-correctness');
    expect(app.lastDecisions[0]).toMatchObject({ chosenRisk: 'HIGH', recommendedRisk: 'LOW', outcome: 'started' });
    expect(screen).toHaveBeenCalledTimes(1);
  });
  const unrankedMetadata = async (entry, options, selectedLoop = null) => {
    const metadata = metadataFor(entry, options);
    if (!selectedLoop || entry.loopId === selectedLoop) metadata.cohort = metadata.cohort.map(item => ({
      ...item, rankStatus: 'unranked', unavailableReason: 'Stitch did not supply explicit recommendation ranks',
      assessments: item.assessments.map(option => ({ ...option, generation: 'generation-1', rank: null, selectable: false })),
    }));
    return metadata;
  };
  const observedRanks = [{ title: 'Default', rank: 2 }, { title: 'Alternative', rank: 1 }];
  it('passes real preparation no-cohort, failure and manual cooldown reasons through the evaluator task-input hook', async () => {
    const { buildTaskInput } = await import('./evaluationTask.js');
    await setupEvaluation();
    const screening = vi.fn();
    const collect = vi.fn();
    const input = scheduled => buildTaskInput({ app: { id: target.appId }, scheduled }, {
      prepare: service.prepareEvaluation, collect, screen: screening,
    });
    const metadata = readMetadata.getMockImplementation();
    readMetadata.mockImplementation(async (entry, options) => ({ ...await metadata(entry, options), cohort: [] }));
    expect(await input(false)).toEqual({ skip: { reason: 'stitch-evaluation-no-active-insights', detail: 'No active insights to evaluate in 2 loops.' } });
    expect((await store.read()).evaluationApps[0].lastResult.message).toBe('No active insights to evaluate in 2 loops.');
    expect(await input(true)).toHaveProperty('skip.recordExecution', false);
    readMetadata.mockRejectedValueOnce(Object.assign(new Error('SECRET raw CLI value'), { stitchReason: 'cli-rate-limited' }));
    expect(await input(false)).toMatchObject({ skip: { reason: 'stitch-evaluation-held', detail: expect.stringMatching(/rate.limit/i) } });
    expect(await input(false)).toMatchObject({ skip: { reason: 'stitch-evaluation-rate-limit', detail: expect.stringMatching(/paused/) } });
    expect(await input(true)).toMatchObject({ skip: { reason: 'stitch-evaluation-rate-limit', recordExecution: false } });
    expect(screening).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(JSON.stringify(await store.read())).not.toContain('SECRET');
  });
  it('reads the explicit missing ranks in paced read-only visits, then verifies the exact selected raw generation and browser proof', async () => {
    await setupEvaluation();
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => args[1].rankDiscoveryTitles ? observedRanks : actualBrowser(...args));
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(snapshot.cohort).toHaveLength(2);
    expect(snapshot.rankProofs).toHaveLength(2);
    expect(snapshot.cohort[0]).toMatchObject({ rankSource: 'browser', assessments: [
      expect.objectContaining({ itemId: 'item-2', rank: 1, selectable: true }),
      expect.objectContaining({ itemId: 'item-1', rank: 2, selectable: true }),
    ] });
    expect(browser.mock.calls.map(call => call[1].rankDiscoveryTitles)).toEqual([['Default', 'Alternative'], ['Default', 'Alternative']]);
    expect(sleep).toHaveBeenCalledWith(60_000, expect.anything());
    expect((await store.read()).entries).toEqual([]);
    expect(click).not.toHaveBeenCalled();
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    expect(browser).toHaveBeenCalledTimes(3); // no second rank discovery
    expect(browser.mock.calls[2][1]).toMatchObject({ visibleRankProof: observedRanks, candidate: { rank: 1, itemId: 'item-2' } });
    expect((await store.read()).evaluationApps[0].lastDecisions[0]).toMatchObject({ selection: 'default', chosenRank: 1, outcome: 'dry-run' });
    expect(click).not.toHaveBeenCalled();
  });
  it('detaches paced rank preparation, wakes once, and consumes exact evidence without another browser visit', async () => {
    let wake;
    const finished = new Promise(resolve => { wake = vi.fn(resolve); });
    await setupEvaluation(true, { wakeEvaluation: wake });
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    let release;
    const gap = new Promise(resolve => { release = resolve; });
    sleep.mockImplementation(async ms => { await gap; now += ms; });
    const waiting = await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true });
    expect(waiting).toMatchObject({ skip: { reason: 'stitch-evaluation-preparing', recordExecution: false } });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    const reads = readMetadata.mock.calls.length;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toMatchObject(waiting);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(await service.preflightEvaluationRequest(target.appId)).toBe(true);
    release();
    await finished;
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-active');
    expect(await service.preflightEvaluationRequest(target.appId)).toBe(false);
    const snapshot = await service.prepareEvaluation(target.appId, { deferRanks: true });
    expect(snapshot.rankProofs).toHaveLength(2);
    expect(browser).toHaveBeenCalledTimes(2);
    expect(readMetadata).toHaveBeenCalledTimes(reads + 2);
    expect(click).not.toHaveBeenCalled();
    expect((await store.read()).entries).toEqual([]);
  });
  it('releases a cancelled manual rank reservation without breaking a live acquisition handoff', async () => {
    const manualPending = vi.fn(async () => false);
    const discover = await setupEvaluation(true, { manualPending });
    // Fully ranked input stages synchronously, preserving the same cache and
    // manual reservation as a completed background rank collection.
    expect(await service.preflightEvaluationRequest(target.appId)).toBe(false);
    const other = { repository: 'example/other-repo', repoSlug: 'other-repo' };
    const otherWorkspace = { workspaceId: 'other-workspace', ...other, label: 'Other app', loops: [] };
    repo.mockImplementation(async appId => appId === 'other-app' ? other : identity);
    discover.mockImplementation(async repoIdentity => ({ workspaces: repoIdentity.repository === other.repository ? [otherWorkspace] : [] }));
    await store.update(state => ({ ...state, evaluationApps: [...state.evaluationApps, { ...state.evaluationApps[0], appId: 'other-app', repository: other.repository,
      bindings: [{ workspaceId: otherWorkspace.workspaceId, workspaceSlug: 'owner-123', repoSlug: other.repoSlug }] }] }));
    const endHandoff = service.beginManualRankHandoff(target.appId);
    expect(await service.prepareEvaluation('other-app', { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-active');
    expect(manualPending).not.toHaveBeenCalled();
    endHandoff();
    expect(await service.prepareEvaluation('other-app', { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-no-active-insights');
    expect(manualPending).toHaveBeenCalledExactlyOnceWith(target.appId);
    expect(browser).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
  it('does not enter remote rank collection while another app model owns a prepared input', async () => {
    const modelBusy = vi.fn(async () => true);
    await setupEvaluation(true, { modelBusy });
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-active');
    expect(await service.preflightEvaluationRequest(target.appId)).toBe(true);
    expect(readMetadata).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
  });
  it('holds maintenance admission until detached rank browser work has finished and revalidates before consuming', async () => {
    const { admission, beginOperation } = realActivityGate();
    const woke = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    await setupEvaluation(false, { beginOperation, wakeEvaluation: woke.resolve });
    readMetadata.mockImplementation(async (entry, options) => unrankedMetadata(entry, options));
    browser.mockImplementation(async () => {
      entered.resolve();
      await gate.promise;
      return observedRanks;
    });
    expect(await service.prepareEvaluation(target.appId, { deferRanks: true })).toMatchObject({ skip: { reason: 'stitch-evaluation-preparing' } });
    await entered.promise;
    const update = admission.deferredUpdate.request();
    expect(admission.deferredUpdate.acquire(update.id)).toBe(false);
    gate.resolve();
    await woke.promise;
    expect(admission.deferredUpdate.acquire(update.id)).toBe(true);
    const reads = readMetadata.mock.calls.length;
    expect(await service.prepareEvaluation(target.appId, { deferRanks: true })).toMatchObject({ skip: { recordExecution: false } });
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(click).not.toHaveBeenCalled();
  });

  it('holds a detached rank proof if CLI generation changed before its model is prepared', async () => {
    let done;
    const finished = new Promise(resolve => { done = resolve; });
    await setupEvaluation(true, { wakeEvaluation: done });
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-preparing');
    await finished;
    readMetadata.mockImplementation(async (entry, options) => {
      const metadata = await unrankedMetadata(entry, options);
      metadata.cohort[0].insightTitle = 'Changed after rank collection';
      return metadata;
    });
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-held');
    expect(browser).toHaveBeenCalledTimes(2);
    expect(click).not.toHaveBeenCalled();
  });
  it('records a detached 429 before releasing the scheduler and never retries within the cooldown', async () => {
    let done;
    const finished = new Promise(resolve => { done = resolve; });
    await setupEvaluation(true, { wakeEvaluation: done });
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockRejectedValueOnce(Object.assign(new Error('429'), { stitchReason: 'browser-rate-limited' }));
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-preparing');
    await finished;
    const reads = readMetadata.mock.calls.length;
    expect((await service.status()).automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-held');
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-rate-limit');
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();
  });

  it('does not deliver a cached rank proof after the app grant is revoked', async () => {
    let done;
    const finished = new Promise(resolve => { done = resolve; });
    await setupEvaluation(true, { wakeEvaluation: done });
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-preparing');
    await finished;
    await service.saveEvaluation({ appId: target.appId }, { mode: 'direct', dryRun: true, bindings: [binding] });
    const reads = readMetadata.mock.calls.length;
    expect(await service.prepareEvaluation(target.appId, { scheduled: true, deferRanks: true })).toHaveProperty('skip.reason', 'stitch-evaluation-not-ready');
    expect(readMetadata).toHaveBeenCalledTimes(reads);
    expect(browser).toHaveBeenCalledTimes(2);
    expect(click).not.toHaveBeenCalled();
  });
  it('refuses any changed raw generation rather than reusing a prior visible rank proof', async () => {
    await setupEvaluation(false);
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    const snapshot = await service.prepareEvaluation(target.appId);
    readMetadata.mockImplementation(async (entry, options) => {
      const metadata = await unrankedMetadata(entry, options);
      metadata.cohort[0].assessments[0].generation = 'new-generation';
      return metadata;
    });
    expect(await service.executeEvaluation(snapshot, payload)).toBe(false);
    expect(browser).toHaveBeenCalledTimes(2);
    expect(click).not.toHaveBeenCalled();
    expect((await store.read()).entries).toEqual([]);
  });
  it('a browser rank-discovery rate limit holds the whole cohort and persists the global cooldown', async () => {
    await setupEvaluation();
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValueOnce(observedRanks).mockRejectedValueOnce(Object.assign(new Error('429'), { stitchReason: 'browser-rate-limited' }));
    expect(await service.prepareEvaluation(target.appId)).toHaveProperty('skip.reason', 'stitch-evaluation-held');
    expect(browser).toHaveBeenCalledTimes(2);
    expect((await service.status()).automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect((await store.read()).entries).toEqual([]);
    expect(click).not.toHaveBeenCalled();
  });

  it('observes delayed 429 from the prior tab during a cross-loop quiet gap', async () => {
    await setupEvaluation();
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    let limited = false;
    session.checkNavigation = vi.fn(() => {
      if (limited) throw Object.assign(new Error('429'), { stitchReason: 'browser-rate-limited' });
    });
    sleep.mockImplementation(async ms => { now += ms; limited = true; });
    expect(await service.prepareEvaluation(target.appId)).toHaveProperty('skip.reason', 'stitch-evaluation-held');
    expect(browser).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect((await service.status()).automaticRateLimitUntil).not.toBeNull();
    expect((await store.read()).entries).toEqual([]);
  });
  it('revokes rank discovery while waiting without another visit, or a Start receipt', async () => {
    await setupEvaluation(false);
    readMetadata.mockImplementation((entry, options) => unrankedMetadata(entry, options));
    browser.mockResolvedValue(observedRanks);
    sleep.mockImplementation(async (_ms, signal) => {
      expect((await service.status()).running).toEqual([{ appId: target.appId, loopId: 'evaluation' }]);
      const { buildTaskInput } = await import('./evaluationTask.js');
      expect(await buildTaskInput({ app: { id: target.appId } }, { prepare: service.prepareEvaluation })).toMatchObject({
        skip: { reason: 'stitch-evaluation-active', detail: expect.stringMatching(/running/) },
      });
      expect(await service.prepareEvaluation(target.appId, { scheduled: true })).toMatchObject({ skip: { reason: 'stitch-evaluation-active', recordExecution: false } });
      await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, bindings: [binding] });
      expect(signal.aborted).toBe(true);
      throw new Error('aborted');
    });
    expect(await service.prepareEvaluation(target.appId)).toHaveProperty('skip.reason', 'stitch-evaluation-held');
    expect(browser).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries).toEqual([]);
    expect((await service.status()).running).toEqual([]);
  });

  it('starts only ranked peers and reports an unranked insight held without inventing a rank A', async () => {
    await setupEvaluation();
    const old = readMetadata.getMockImplementation();
    readMetadata.mockImplementation(async (entry, options) => {
      const metadata = await old(entry, options);
      if (entry.loopId === 'loop-2') metadata.cohort = metadata.cohort.map(item => ({ ...item, description: null,
        rankStatus: 'unranked', unavailableReason: 'Stitch did not supply explicit recommendation ranks',
        assessments: item.assessments.map(assessment => ({ ...assessment, rank: null, selectable: false })) }));
      return metadata;
    });
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => args[1].rankDiscoveryTitles ? [{ title: 'Default', rank: 1 }] : actualBrowser(...args));
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(snapshot.cohort).toHaveLength(2);
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    expect(browser).toHaveBeenCalledTimes(2);
    const held = (await store.read()).evaluationApps[0].lastDecisions[1];
    expect(held).toMatchObject({ selection: 'held', outcome: 'held', rationale: expect.stringContaining('complete visible title/rank set') });
    expect(held).not.toHaveProperty('recommendedAssessmentId');
    expect(held).not.toHaveProperty('recommendedTitle');
  });

  it('distinguishes deterministic ineligible insights from voluntary model skips', async () => {
    await setupEvaluation();
    readMetadata.mockImplementation(async (entry, options) => metadataFor(entry, options, entry.loopId === 'loop-2' ? 'CREATE_ASSETS' : 'CREATE_SUGGESTIONS'));
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    const decisions = (await store.read()).evaluationApps[0].lastDecisions;
    expect(decisions[0]).toMatchObject({ selection: 'alternative', outcome: 'dry-run' });
    expect(decisions[1]).toMatchObject({ selection: 'held', outcome: 'held', rationale: expect.stringContaining('Native Stitch') });
    expect(browser).toHaveBeenCalledTimes(1);
  });
  it('holds a changed cohort, and local dry-run revocation does not need discovery', async () => {
    const discover = await setupEvaluation(false);
    const snapshot = await service.prepareEvaluation(target.appId);
    readMetadata.mockImplementation(async entry => ({ mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo',
      cohort: cohortFor(entry.loopId).map(value => ({ ...value, insightTitle: 'Changed after judgment' })) }));
    expect(await service.executeEvaluation(snapshot, payload)).toBe(false);
    expect(click).not.toHaveBeenCalled();
    expect((await store.read()).evaluationApps[0].lastDecisions[0].outcome).toBe('held');
    discover.mockRejectedValue(new Error('offline'));
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, bindings: [binding] });
    expect((await store.read()).evaluationApps[0].dryRun).toBe(true);
    expect(await service.executeEvaluation(snapshot, payload)).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });
  it('releases an unsent receipt if committed context changes at final admission', async () => {
    await setupEvaluation(false);
    const snapshot = await service.prepareEvaluation(target.appId);
    const current = vi.fn().mockResolvedValue(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await service.executeEvaluation(snapshot, payload, { contextStillCurrent: current })).toBe(false);
    expect(click).not.toHaveBeenCalled();
    const state = await store.read();
    expect(state.entries[0].lastStart).toBeNull();
    expect(state.entries[0].startedIds).toEqual([]);
    expect(state.evaluationApps[0].lastDecisions[0].outcome).toBe('held');
  });
  it('stops a multi-loop delivery on rate-limit, preserving the first confirmed receipt and install-wide cooldown', async () => {
    await setupEvaluation(false);
    const second = structuredClone(payload);
    second.decisions[1].assessmentId = 'item-4';
    const actualBrowser = browser.getMockImplementation();
    browser.mockImplementation(async (...args) => {
      if (args[0].loopId === 'loop-2') throw Object.assign(new Error('429'), { stitchReason: 'browser-rate-limited' });
      return actualBrowser(...args);
    });
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(await service.executeEvaluation(snapshot, second)).toBe(false);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    const state = await store.read();
    expect(state.entries.find(entry => entry.loopId === target.loopId).lastStart).toMatchObject({ state: 'confirmed', itemId: 'item-2' });
    expect(state.entries.find(entry => entry.loopId === 'loop-2').lastStart).toBeNull();
    expect(state.evaluationApps[0].lastDecisions.map(decision => decision.outcome)).toEqual(['started', 'held']);
    expect((await service.status()).automaticRateLimitUntil).not.toBeNull();
    expect(await service.prepareEvaluation(target.appId)).toHaveProperty('skip.reason', 'stitch-evaluation-rate-limit');
  });
  it('rejects direct enable and native mutation while app mode is evaluate; confirms exact B once', async () => {
    await setupEvaluation(false);
    await expect(configure({ enabled: true, dryRun: false })).rejects.toThrow(/CoS evaluation/);
    await expect(service.switchNativeMode(target, { workspaceId: binding.workspaceId })).rejects.toThrow(/direct mode/);
    const snapshot = await service.prepareEvaluation(target.appId);
    const outcome = await service.executeEvaluation(snapshot, payload);
    expect(outcome, JSON.stringify(await store.read())).toBe(true);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');
    const state = await store.read();
    expect(state.entries[0].startedInsightIds).toContain('insight-1');
    expect(state.evaluationApps[0].lastDecisions[0].outcome).toBe('started');
    const next = await service.prepareEvaluation(target.appId);
    expect(next.cohort[0].assessments.every(item => !item.selectable)).toBe(true);
    expect(await service.executeEvaluation(next, payload)).toBe(false);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('reads multi-loop cohorts serially in canonical order with per-loop grant checks and deterministic merge/fingerprinting', async () => {
    const readOrigin = vi.fn(async () => ({ host: 'github.com', fullName: identity.repository, repo: identity.repoSlug }));
    const getApp = vi.fn(async id => ({ id, repoPath: '/tmp/example-repo', archived: false }));
    const makeWorkspace = (wsId, label, startIdx, count) => ({
      workspaceId: wsId,
      ...identity,
      label,
      loops: Array.from({ length: count }, (_, idx) => {
        const n = startIdx + idx;
        return { loopId: `loop-${String(n).padStart(2, '0')}`, loopName: `Loop ${n}` };
      }).reverse(),
    });
    const workspaces = [
      makeWorkspace('workspace-2', 'Workspace Two', 4, 3),
      makeWorkspace('workspace-1', 'Workspace One', 1, 3),
    ];
    const bindings = [
      { workspaceId: 'workspace-1', workspaceSlug: 'owner-123', browserRepoSlug: identity.repoSlug },
      { workspaceId: 'workspace-2', workspaceSlug: 'owner-123', browserRepoSlug: identity.repoSlug },
    ];
    let inFlight = 0;
    let peak = 0;
    const readOrder = [];
    const sharedInsight = (entry, mode) => ({
      workspaceId: entry.workspaceId,
      loopId: entry.loopId,
      loopName: entry.loopName,
      insightId: 'insight-shared',
      insightTitle: 'Shared insight',
      assessments: [
        { itemId: 'item-shared-1', rank: 1, solutionTitle: 'Shared Default', axes: { risk: { level: 'LOW' } }, selectable: mode === 'CREATE_SUGGESTIONS', specSha256: hash(plan('item-shared-1')) },
      ],
    });
    const cohortReader = vi.fn(async entry => {
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      readOrder.push(`${entry.workspaceId}/${entry.loopId}`);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight -= 1;
      const mode = entry.loopId === 'loop-01' ? 'CREATE_ASSETS' : 'CREATE_SUGGESTIONS';
      const label = entry.workspaceId === 'workspace-1' ? 'Workspace One' : 'Workspace Two';
      const cohort = [{
        workspaceId: entry.workspaceId,
        loopId: entry.loopId,
        loopName: entry.loopName,
        insightId: `insight-${entry.loopId}`,
        insightTitle: `Insight ${entry.loopId}`,
        assessments: [
          { itemId: `item-${entry.loopId}-1`, rank: 1, solutionTitle: 'Default', axes: { risk: { level: 'LOW' } }, selectable: true, specSha256: hash(plan(`item-${entry.loopId}-1`)) },
        ],
      }];
      if (entry.loopId === 'loop-01' || entry.loopId === 'loop-02') cohort.push(sharedInsight(entry, mode));
      return { mode, workspaceLabel: label, cohort };
    });
    service = createStitchBrowserAutomation({
      store, feature, getApp, readOrigin, readMetadata: cohortReader, browser,
      health: async () => ({ connected: true }), cliAuth: async () => 'cli', runtimeReady: async () => true,
      instanceId: async () => 'fixture-install', notify: async () => {}, now: () => now, sleep, createBrowserSession,
      discover: async () => ({ workspaces }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }),
    });
    for (const b of bindings) await service.findWorkspaceUrl({ appId: target.appId, workspaceId: b.workspaceId });
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, policy: 'balanced', bindings });

    readOrigin.mockClear();
    cohortReader.mockClear();
    const firstSnapshot = await service.prepareEvaluation(target.appId);
    expect(firstSnapshot.loops).toHaveLength(6);
    expect(cohortReader).toHaveBeenCalledTimes(6);
    expect(peak).toBe(1);
    expect(readOrder).toEqual([
      'workspace-1/loop-01',
      'workspace-1/loop-02',
      'workspace-1/loop-03',
      'workspace-2/loop-04',
      'workspace-2/loop-05',
      'workspace-2/loop-06',
    ]);
    // 1 initial grant check (reusing identity) + 6 per-loop grant checks + 1 final grant check = 8.
    expect(readOrigin).toHaveBeenCalledTimes(8);
    // Shared insight in workspace-1 must be owned by loop-02 (selectable) rather than loop-01 (CREATE_ASSETS).
    expect(firstSnapshot.cohort.find(item => item.insightId === 'insight-shared')).toMatchObject({ loopId: 'loop-02' });

    const secondSnapshot = await service.prepareEvaluation(target.appId);
    expect(secondSnapshot.fingerprint).toBe(firstSnapshot.fingerprint);
    expect(secondSnapshot.loops).toEqual(firstSnapshot.loops);
    expect(secondSnapshot.cohort).toEqual(firstSnapshot.cohort);
  });

  it('stops immediately on the first cli-rate-limited 429 with zero subsequent remote reads and persists the 120-minute cooldown', async () => {
    const loops = Array.from({ length: 6 }, (_, idx) => ({ loopId: `loop-${String(idx + 1).padStart(2, '0')}`, loopName: `Loop ${idx + 1}` }));
    const workspace = { workspaceId: binding.workspaceId, ...identity, label: 'Example repo', loops };
    let inFlight = 0;
    let peak = 0;
    const readOrder = [];
    readMetadata.mockImplementation(async entry => {
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      readOrder.push(entry.loopId);
      try {
        if (entry.loopId === 'loop-02') throw Object.assign(new Error('429'), { stitchReason: 'cli-rate-limited' });
        return { mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', cohort: [] };
      } finally {
        inFlight -= 1;
      }
    });
    service = setup({
      discover: async () => ({ workspaces: [workspace] }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }),
    });
    await service.findWorkspaceUrl({ appId: target.appId, workspaceId: binding.workspaceId });
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, policy: 'balanced', bindings: [binding] });

    readMetadata.mockClear();
    const result = await service.prepareEvaluation(target.appId);
    expect(result).toMatchObject({ skip: { reason: 'stitch-evaluation-held', detail: expect.stringMatching(/rate-limited/i) } });
    expect(peak).toBe(1);
    expect(readOrder).toEqual(['loop-01', 'loop-02']);
    expect(readMetadata).toHaveBeenCalledTimes(2);
    expect((await service.status()).automaticRateLimitUntil).toBe(new Date(now + 120 * 60_000).toISOString());
    expect(await service.prepareEvaluation(target.appId)).toMatchObject({ skip: { reason: 'stitch-evaluation-rate-limit' } });
    expect(readMetadata).toHaveBeenCalledTimes(2);
  });

  it('issues zero subsequent remote reads when the evaluation grant is revoked mid-cohort', async () => {
    const loops = Array.from({ length: 4 }, (_, idx) => ({ loopId: `loop-${String(idx + 1).padStart(2, '0')}`, loopName: `Loop ${idx + 1}` }));
    const workspace = { workspaceId: binding.workspaceId, ...identity, label: 'Example repo', loops };
    const readOrder = [];
    readMetadata.mockImplementation(async entry => {
      readOrder.push(entry.loopId);
      if (entry.loopId === 'loop-01') {
        await store.update(state => ({
          ...state,
          evaluationApps: state.evaluationApps.map(app => app.appId === target.appId ? { ...app, mode: 'direct', revision: app.revision + 1 } : app),
        }));
      }
      return { mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', cohort: [] };
    });
    service = setup({
      discover: async () => ({ workspaces: [workspace] }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }),
    });
    await service.findWorkspaceUrl({ appId: target.appId, workspaceId: binding.workspaceId });
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, policy: 'balanced', bindings: [binding] });

    readMetadata.mockClear();
    const result = await service.prepareEvaluation(target.appId);
    expect(result).toMatchObject({ skip: { reason: 'stitch-evaluation-held', detail: 'App evaluation authority or cooldown changed; no Start was attempted.' } });
    expect(readOrder).toEqual(['loop-01']);
    expect(readMetadata).toHaveBeenCalledTimes(1);
  });

  it('issues zero subsequent remote reads when a rate-limit cooldown is recorded mid-cohort', async () => {
    const loops = Array.from({ length: 4 }, (_, idx) => ({ loopId: `loop-${String(idx + 1).padStart(2, '0')}`, loopName: `Loop ${idx + 1}` }));
    const workspace = { workspaceId: binding.workspaceId, ...identity, label: 'Example repo', loops };
    const readOrder = [];
    readMetadata.mockImplementation(async entry => {
      readOrder.push(entry.loopId);
      if (entry.loopId === 'loop-01') {
        await store.update(state => ({
          ...state,
          evaluationApps: state.evaluationApps.map(app => app.appId === target.appId
            ? { ...app, rateLimitUntil: new Date(now + 120 * 60_000).toISOString() } : app),
        }));
      }
      return { mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', cohort: [] };
    });
    service = setup({
      discover: async () => ({ workspaces: [workspace] }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }),
    });
    await service.findWorkspaceUrl({ appId: target.appId, workspaceId: binding.workspaceId });
    await service.saveEvaluation({ appId: target.appId }, { mode: 'evaluate', dryRun: true, policy: 'balanced', bindings: [binding] });

    readMetadata.mockClear();
    const result = await service.prepareEvaluation(target.appId);
    expect(result).toMatchObject({ skip: { reason: 'stitch-evaluation-held', detail: 'App evaluation authority or cooldown changed; no Start was attempted.' } });
    expect(readOrder).toEqual(['loop-01']);
    expect(readMetadata).toHaveBeenCalledTimes(1);
  });

  it('runs checkEvaluationGrant identity lookups concurrently, then reads state and feature last after identity settles', async () => {
    await setupEvaluation();
    const grant = (await store.read()).evaluationApps[0];
    const storeGate = Promise.withResolvers();
    const repoGate = Promise.withResolvers();
    const instanceGate = Promise.withResolvers();
    const featureGate = Promise.withResolvers();
    const entered = [];
    const concurrentService = createStitchBrowserAutomation({
      store: {
        read: async () => { entered.push('store'); await storeGate.promise; return store.read(); },
        update: fn => store.update(fn),
      },
      repo: async () => { entered.push('repo'); await repoGate.promise; return identity; },
      instanceId: async () => { entered.push('instanceId'); await instanceGate.promise; return 'fixture-install'; },
      feature: async () => { entered.push('feature'); await featureGate.promise; return true; },
      now: () => now,
    });
    try {
      const pending = concurrentService.checkEvaluationGrant(grant);
      // Identity lookups start concurrently; state and feature must wait until identity settles.
      await vi.waitFor(() => expect(entered).toHaveLength(2));
      expect(new Set(entered)).toEqual(new Set(['repo', 'instanceId']));
      repoGate.resolve();
      instanceGate.resolve();
      await vi.waitFor(() => expect(entered).toContain('store'));
      expect(entered).not.toContain('feature');
      storeGate.resolve();
      await vi.waitFor(() => expect(entered).toContain('feature'));
      expect(entered.slice(2)).toEqual(['store', 'feature']);
      featureGate.resolve();
      const state = await pending;
      expect(state.evaluationApps[0].appId).toBe(target.appId);
    } finally {
      concurrentService.stop();
    }
  });

  it('rejects authorization and skips remote reads when feature is disabled during a deferred repo lookup', async () => {
    await setupEvaluation();
    const repoGate = Promise.withResolvers();
    let repoEntered = false;
    let featureEnabled = true;
    const deferredReadMetadata = vi.fn(async () => ({ mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', cohort: [] }));
    const deferredService = createStitchBrowserAutomation({
      store,
      feature: async () => featureEnabled,
      repo: async () => {
        repoEntered = true;
        await repoGate.promise;
        return identity;
      },
      readMetadata: deferredReadMetadata,
      browser,
      health: async () => ({ connected: true }),
      cliAuth: async () => 'cli',
      runtimeReady: async () => true,
      instanceId: async () => 'fixture-install',
      notify: async () => {},
      now: () => now,
      sleep,
      createBrowserSession,
      discover: async () => ({ workspaces: [{ workspaceId: binding.workspaceId, ...identity, label: 'Example repo', loops: [{ loopId: 'loop-01', loopName: 'Loop 1' }] }] }),
      resolveWorkspaceUrl: async () => ({ url: 'https://stitch.google.com/loop/owner-123/example-repo/loops' }),
    });
    try {
      const pending = deferredService.prepareEvaluation(target.appId);
      await vi.waitFor(() => expect(repoEntered).toBe(true));
      // Operator disables integration before repo identity resolves.
      featureEnabled = false;
      repoGate.resolve();
      const result = await pending;
      expect(result).toMatchObject({ skip: { reason: 'stitch-evaluation-held', detail: 'App evaluation authority or cooldown changed; no Start was attempted.' } });
      expect(deferredReadMetadata).not.toHaveBeenCalled();
    } finally {
      deferredService.stop();
    }
  });

  it('rejects authorization and skips remote reads when grant or hold changes during a deferred repo lookup', async () => {
    await setupEvaluation();
    const grant = (await store.read()).evaluationApps[0];
    const holdGate = Promise.withResolvers();
    const revokeGate = Promise.withResolvers();
    let repoCall = 0;
    const deferredService = createStitchBrowserAutomation({
      store,
      feature: async () => true,
      repo: async () => {
        repoCall += 1;
        await (repoCall === 1 ? holdGate.promise : revokeGate.promise);
        return identity;
      },
      instanceId: async () => 'fixture-install',
      now: () => now,
    });
    try {
      // Case 1: cooldown/hold recorded while repo lookup is pending.
      const pendingHold = deferredService.checkEvaluationGrant(grant);
      await vi.waitFor(() => expect(repoCall).toBe(1));
      await store.update(state => ({
        ...state,
        evaluationApps: state.evaluationApps.map(app => app.appId === target.appId
          ? { ...app, rateLimitUntil: new Date(now + 120 * 60_000).toISOString() } : app),
      }));
      holdGate.resolve();
      await expect(pendingHold).rejects.toThrow('App evaluation authority or cooldown changed; no Start was attempted.');

      // Clear cooldown, then verify grant revocation while repo lookup is pending.
      await store.update(state => ({
        ...state,
        evaluationApps: state.evaluationApps.map(({ rateLimitUntil: _cleared, ...app }) => app),
      }));
      const pendingRevoke = deferredService.checkEvaluationGrant(grant);
      await vi.waitFor(() => expect(repoCall).toBe(2));
      await store.update(state => ({
        ...state,
        evaluationApps: state.evaluationApps.map(app => app.appId === target.appId
          ? { ...app, mode: 'direct', revision: app.revision + 1 } : app),
      }));
      revokeGate.resolve();
      await expect(pendingRevoke).rejects.toThrow('App evaluation authority or cooldown changed; no Start was attempted.');
    } finally {
      deferredService.stop();
    }
  });

  it('removes an idle saved loop, notifies listeners, and returns updated status', async () => {
    const notify = vi.fn(async () => {});
    service = setup({ notify });
    await configure({ enabled: true, dryRun: true });
    notify.mockClear();
    const updated = await service.remove(target);
    expect(updated.entries).toEqual([]);
    expect((await store.read()).entries).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    await expect(service.remove(target)).rejects.toMatchObject({ status: 404, code: 'STITCH_BROWSER_NOT_FOUND' });
  });

  it('rejects removing a saved loop when running, pending Start, or holding an active rate-limit cooldown', async () => {
    await configure({ enabled: true, dryRun: true });
    // 1. Running loop blocks removal.
    let releaseRun;
    const blockedMetadata = vi.fn(() => new Promise(resolve => {
      releaseRun = () => resolve({ mode, workspaceLabel: 'Example repo', recommendations: [], pending: [], candidate: null });
    }));
    service = setup({ readMetadata: blockedMetadata });
    const inFlight = service.run(target, { dryRun: true });
    await vi.waitFor(() => expect(blockedMetadata).toHaveBeenCalledTimes(1));
    await expect(service.remove(target)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/currently running/i) });
    releaseRun();
    await inFlight;

    // 2. Pending Start blocks removal until confirmed.
    await store.update(state => ({
      ...state,
      entries: state.entries.map(entry => ({
        ...entry,
        lastStart: { at: new Date(now).toISOString(), itemId: 'item-1', insightId: 'insight-1', state: 'pending' },
      })),
    }));
    await expect(service.remove(target)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/pending Start/i) });

    // Confirming the Start clears the pending block, but an active rate-limit cooldown still blocks removal.
    const cooldownUntil = new Date(now + 60 * 60_000).toISOString();
    await store.update(state => ({
      ...state,
      entries: state.entries.map(entry => ({
        ...entry,
        lastStart: { ...entry.lastStart, state: 'confirmed' },
        rateLimitUntil: cooldownUntil,
      })),
    }));
    await expect(service.remove(target)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/rate-limit cooldown/i) });

    // Once the cooldown expires, removal succeeds and retains a durable receipt tombstone.
    now += 61 * 60_000;
    const removed = await service.remove(target);
    expect(removed.entries).toEqual([]);
    expect((await store.read()).receipts).toEqual([
      expect.objectContaining({
        appId: target.appId,
        loopId: target.loopId,
        workspaceId: base.workspaceId,
        repository: identity.repository,
        lastStart: expect.objectContaining({ itemId: 'item-1', insightId: 'insight-1', state: 'confirmed' }),
      }),
    ]);
  });

  it('preserves Start receipts, audit history, and identity fencing across delete and re-register', async () => {
    candidates = [item(1)];
    await configure({ enabled: true, dryRun: false });
    await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    const beforeDelete = (await store.read()).entries[0];
    expect(beforeDelete.lastStart).toMatchObject({ itemId: 'item-1', insightId: 'insight-1', state: 'confirmed' });
    expect(beforeDelete.startedIds).toEqual(['item-1']);
    expect(beforeDelete.startedInsightIds).toEqual(['insight-1']);
    expect(beforeDelete.history.length).toBeGreaterThan(0);

    // Deleting revokes visible registration while preserving durable receipts and history.
    const afterDelete = await service.remove(target);
    expect(afterDelete.entries).toEqual([]);
    const storedAfterDelete = await store.read();
    expect(storedAfterDelete.entries).toEqual([]);
    expect(storedAfterDelete.receipts).toHaveLength(1);
    expect(storedAfterDelete.receipts[0]).toMatchObject({
      appId: target.appId,
      loopId: target.loopId,
      workspaceId: base.workspaceId,
      repository: identity.repository,
      lastStart: beforeDelete.lastStart,
      startedIds: ['item-1'],
      startedInsightIds: ['insight-1'],
      history: beforeDelete.history,
    });

    // Identity fencing remains enforced while deleted.
    await expect(configure({ workspaceId: 'other-workspace' })).rejects.toThrow(/retained for Start deduplication/);
    await expect(configure({ workspaceSlug: 'other-slug' })).rejects.toThrow(/retained for Start deduplication/);
    await expect(service.save({ appId: 'other-app', loopId: target.loopId }, base)).rejects.toThrow(/already configured on another app/);

    // Re-registering with the verified identity restores receipts, history, and monotonic revision.
    await configure({ enabled: true, dryRun: false });
    const storedAfterReregister = await store.read();
    expect(storedAfterReregister.receipts).toEqual([]);
    expect(storedAfterReregister.entries[0]).toMatchObject({
      revision: beforeDelete.revision + 1,
      lastStart: beforeDelete.lastStart,
      startedIds: ['item-1'],
      startedInsightIds: ['insight-1'],
      history: beforeDelete.history,
    });

    // If the previously started insight (or an alternative for it) reappears, live run refuses to dispatch again.
    const alternative = { itemId: 'item-alt', insightId: 'insight-1', insightTitle: 'Insight 1', solutionTitle: 'Alternative' };
    readMetadata.mockResolvedValue({ mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', recommendations: [alternative], pending: [alternative], candidate: alternative });
    await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries[0].lastResult).toMatchObject({ outcome: 'held', message: expect.stringMatching(/already attempted/i) });
  });

  it('preserves Start dedup, evaluation reports, and audit history across delete, prepareEvaluation, and ensureEvaluationEntry auto-recreate', async () => {
    await setupEvaluation(false);
    const snapshot = await service.prepareEvaluation(target.appId);
    expect(await service.executeEvaluation(snapshot, payload)).toBe(true);
    expect(click).toHaveBeenCalledExactlyOnceWith('item-2');

    const beforeDelete = await store.read();
    expect(beforeDelete.entries).toHaveLength(1);
    const originalEntry = beforeDelete.entries[0];
    const originalReports = beforeDelete.evaluationApps[0].reports;
    expect(originalEntry.startedIds).toEqual(['item-2']);
    expect(originalEntry.startedInsightIds).toEqual(['insight-1']);
    expect(originalEntry.history.length).toBeGreaterThan(0);

    // Delete the evaluator-created loop entry; visible registration is revoked, reports and receipts remain.
    const afterDelete = await service.remove(target);
    expect(afterDelete.entries).toEqual([]);
    const storedAfterDelete = await store.read();
    expect(storedAfterDelete.entries).toEqual([]);
    expect(storedAfterDelete.evaluationApps[0].reports).toEqual(originalReports);
    expect(storedAfterDelete.receipts).toHaveLength(1);
    expect(storedAfterDelete.receipts[0]).toMatchObject({
      loopId: target.loopId,
      startedIds: ['item-2'],
      startedInsightIds: ['insight-1'],
      lastStart: originalEntry.lastStart,
      history: originalEntry.history,
    });

    // prepareEvaluation still fences the previously started insight and its alternative while deleted.
    const fencedSnapshot = await service.prepareEvaluation(target.appId);
    expect(fencedSnapshot.cohort[0].assessments.every(item => !item.selectable)).toBe(true);
    expect(fencedSnapshot.cohort[0].unavailableReason).toMatch(/already exists or a Start was attempted/i);
    expect(await service.executeEvaluation(fencedSnapshot, payload)).toBe(false);
    expect(click).toHaveBeenCalledTimes(1);

    // Auto-recreating the loop via ensureEvaluationEntry for a new insight restores prior receipts and history.
    const extra = {
      workspaceId: binding.workspaceId,
      loopId: target.loopId,
      loopName: base.loopName,
      insightId: 'insight-3',
      insightTitle: 'New insight on recreated loop',
      assessments: [
        { itemId: 'item-5', rank: 1, solutionTitle: 'New Fix', axes: { risk: { level: 'LOW' } }, selectable: true, specSha256: hash(plan('item-5')) },
      ],
    };
    candidates.push({ ...item(5), insightId: extra.insightId });
    readMetadata.mockImplementation(async (entry, options) => {
      const result = metadataFor(entry, options);
      if (entry.loopId !== target.loopId) return result;
      return {
        ...result,
        cohort: [...result.cohort, extra],
        ...(options?.fullSpecIds ? {
          fullSpecs: [...result.fullSpecs, ...(options.fullSpecIds.includes('item-5') ? [{ itemId: 'item-5', insightId: extra.insightId, specMarkdown: plan('item-5') }] : [])],
        } : {}),
      };
    });
    const nextSnapshot = await service.prepareEvaluation(target.appId);
    expect(nextSnapshot.cohort.find(item => item.insightId === 'insight-1').assessments.every(item => !item.selectable)).toBe(true);
    expect(nextSnapshot.cohort.find(item => item.insightId === 'insight-3').assessments[0].selectable).toBe(true);
    const nextPayload = {
      decisions: [
        { workspaceId: binding.workspaceId, insightId: 'insight-1', assessmentId: null, rationale: 'Already attempted previously' },
        { workspaceId: binding.workspaceId, insightId: 'insight-2', assessmentId: null, rationale: 'Skip second loop insight' },
        { workspaceId: binding.workspaceId, insightId: 'insight-3', assessmentId: 'item-5', rationale: 'Start new verified low-risk insight' },
      ],
    };
    expect(await service.executeEvaluation(nextSnapshot, nextPayload)).toBe(true);
    expect(click).toHaveBeenCalledTimes(2);
    expect(click).toHaveBeenLastCalledWith('item-5');

    const restoredState = await store.read();
    expect(restoredState.receipts).toEqual([]);
    const recreated = restoredState.entries.find(entry => entry.loopId === target.loopId);
    expect(recreated.revision).toBe(originalEntry.revision + 1);
    expect(recreated.startedIds).toEqual(['item-2', 'item-5']);
    expect(recreated.startedInsightIds).toEqual(['insight-1', 'insight-3']);
    expect(recreated.history.length).toBeGreaterThan(originalEntry.history.length);
    expect(recreated.history.slice(-originalEntry.history.length)).toEqual(originalEntry.history);
  });

  it('enforces rate-limit and cross-loop dedup fencing from durable receipts independently of registration', async () => {
    candidates = [item(1)];
    await configure({ enabled: true, dryRun: false });
    await service.run(target, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    await service.remove(target);

    // Another loop on the same repository cannot dispatch an alternative for the deleted loop's started insight.
    const secondTarget = { appId: target.appId, loopId: 'loop-2' };
    await service.save(secondTarget, { ...base, loopName: 'Second Loop', enabled: true, dryRun: false });
    const alternative = { itemId: 'item-alt', insightId: 'insight-1', insightTitle: 'Insight 1', solutionTitle: 'Alternative' };
    readMetadata.mockResolvedValue({ mode: 'CREATE_SUGGESTIONS', workspaceLabel: 'Example repo', recommendations: [alternative], pending: [alternative], candidate: alternative });
    await service.run(secondTarget, { dryRun: false });
    expect(click).toHaveBeenCalledTimes(1);
    expect((await store.read()).entries.find(e => e.loopId === 'loop-2').lastResult).toMatchObject({ outcome: 'held' });

    // A persisted rate-limit hold on a tombstone receipt still gates automatic checks independently of entries.
    const holdUntil = new Date(now + 45 * 60_000).toISOString();
    await store.update(state => ({
      ...state,
      receipts: state.receipts.map(receipt => ({ ...receipt, rateLimitUntil: holdUntil })),
    }));
    expect((await service.status()).automaticRateLimitUntil).toBe(holdUntil);
  });

  it('honors the ownerInstanceId transfer fence on remove() and across deleted tombstones between two installations', async () => {
    await configure({ enabled: true, dryRun: false });
    const foreign = setup({ instanceId: async () => 'different-install' });
    const unready = setup({ instanceId: async () => 'unknown' });
    try {
      // Unready installation identity cannot delete saved loops.
      await expect(unready.remove(target)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/installation identity is not ready/i) });

      // A foreign installation cannot delete an inherited entry to bypass the transfer fence.
      await expect(foreign.remove(target)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/different PortOS installation/i) });
      expect((await store.read()).entries).toEqual([expect.objectContaining({ appId: target.appId, loopId: target.loopId, ownerInstanceId: 'fixture-install', enabled: true })]);
      expect((await store.read()).receipts).toEqual([]);
      await expect(foreign.save(target, { ...base, enabled: true, dryRun: false })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/different PortOS installation/i) });

      // Following the established transfer flow (save disabled on the new installation) transfers ownership,
      // allowing subsequent enable and removal by that installation.
      await foreign.save(target, { ...base, enabled: false, dryRun: true });
      expect((await store.read()).entries[0]).toMatchObject({ ownerInstanceId: 'different-install', enabled: false });
      await foreign.save(target, { ...base, enabled: true, dryRun: false });
      expect((await store.read()).entries[0]).toMatchObject({ ownerInstanceId: 'different-install', enabled: true, dryRun: false });
      const removedByNewOwner = await foreign.remove(target);
      expect(removedByNewOwner.entries).toEqual([]);
      expect((await store.read()).receipts).toEqual([expect.objectContaining({ appId: target.appId, loopId: target.loopId, ownerInstanceId: 'different-install' })]);

      // Ownership is also retained on tombstones after the owning installation deletes a loop:
      // a foreign installation still cannot re-enable it without first saving it disabled.
      const secondTarget = { appId: target.appId, loopId: 'loop-2' };
      const secondConfig = { ...base, loopName: 'Second Loop' };
      await service.save(secondTarget, { ...secondConfig, enabled: true, dryRun: false });
      await service.remove(secondTarget);
      expect((await store.read()).receipts).toContainEqual(expect.objectContaining({ appId: secondTarget.appId, loopId: secondTarget.loopId, ownerInstanceId: 'fixture-install' }));
      await expect(foreign.save(secondTarget, { ...secondConfig, enabled: true, dryRun: false })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/different PortOS installation/i) });
      await foreign.save(secondTarget, { ...secondConfig, enabled: false, dryRun: true });
      await foreign.save(secondTarget, { ...secondConfig, enabled: true, dryRun: false });
      expect((await store.read()).entries.find(e => e.loopId === 'loop-2')).toMatchObject({ ownerInstanceId: 'different-install', enabled: true, dryRun: false });
    } finally {
      foreign.stop();
      unready.stop();
    }
  });
});
