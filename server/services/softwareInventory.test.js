import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testing, getInstalledBlenderCandidates, getSoftwareInventory } from './softwareInventory.js';
import { NAV_COMMANDS } from '../lib/navManifest.js';
import { ytDlpJobs } from './ytdlpUpdate.js';

const statusReads = vi.hoisted(() => ({ jev: vi.fn(), laya: vi.fn(), guard: vi.fn(), candidate: vi.fn() }));
const ffmpegProbe = vi.hoisted(() => vi.fn());
vi.mock('./ffmpegInstall.js', () => ({
  ffmpegJobs: { status: () => ({ job: null, lastJob: null }) }, getLastFfmpegInstallProbe: ffmpegProbe,
}));
vi.mock('./jev.js', () => ({ getJevStatus: statusReads.jev }));
vi.mock('./layaMlx.js', () => ({ getLayaStatus: statusReads.laya }));
vi.mock('./modelAbuseGuard.js', () => ({ getModelAbuseGuardStatus: statusReads.guard }));
vi.mock('./modelAbuseGuardCandidate.js', () => ({ getModelAbuseGuardCandidateStatus: statusReads.candidate }));

const { COLLECTORS, HOMES, blenderRow, browserRow, postgresRow, condaRows, decisionEngineRow, ffmpegRow, ghCliRow, guardCandidateRow, superColliderRows, harnessRows, localLlmRows, nodeRows, promptGuardRow, readBlenderVersion, ytDlpRow } = __testing;

const runtime = (overrides = {}) => ({
  node: { version: 'v26.12.1', inSupportedRange: true, securityBaseline: { compliant: true }, pinned: '/x/node' },
  nvm: { dir: '/x/.nvm', defaultVersion: 'v26.12.1', installed: ['v26.12.1'] },
  pm2: { shipped: '7.1.0', latest: '7.1.0', daemon: { pm2Version: '7.1.0' }, cli: '7.1.0', cliBehind: false, daemonStale: false },
  releases: { latestInLine: { version: 'v26.12.1' }, securityUpdate: false, offers: [] },
  canUpdate: true,
  ...overrides,
});

describe('software inventory snapshot', () => {
  const nowMs = 1_700_000_000_000;
  const freshCheckedAt = new Date(nowMs).toISOString();
  const row = { id: 'ok', state: 'current', name: 'Ok' };
  const collectorsFor = (read) => [{ id: 'ok', name: 'Ok', group: 'Runtime', read }];
  const cacheDeps = (overrides) => ({
    cache: true,
    ttlMs: 60_000,
    now: () => nowMs,
    readCache: vi.fn(async () => null),
    writeCache: vi.fn(async () => {}),
    emitChange: vi.fn(),
    softwareChangedAt: () => 0,
    ...overrides,
  });

  afterEach(async () => {
    const pending = __testing.inventoryRefresh();
    if (pending) await pending.catch(() => {});
  });

  it('shows what an install run found over an older cached FFmpeg row', async () => {
    const deps = cacheDeps({ readCache: vi.fn(async () => ({
      components: [{ id: 'ffmpeg', state: 'missing' }], groups: ['Media tools'], checkedAt: freshCheckedAt,
    })) });
    ffmpegProbe.mockReturnValue({ at: nowMs + 1, status: { installed: true, version: '8.0.1' } });
    const { components } = await getSoftwareInventory({ collectors: collectorsFor(vi.fn()), deps });
    expect(components[0]).toMatchObject({ state: 'current', version: '8.0.1', action: null });
  });

  it('covers the managed runtimes and decision classifiers the review monitor observes', () => {
    expect([...__testing.UPDATE_COLLECTOR_IDS]).toEqual(expect.arrayContaining([
      'postgresql', 'local-llm', 'splash', 'omlx', 'supercollider', 'prompt-guard', 'jev', 'laya-mlx', 'embedding-head', 'yt-dlp', 'blender',
    ]));
    expect(__testing.UPDATE_COLLECTOR_IDS.has('prompt-guard-candidate')).toBe(false);
    expect(__testing.UPDATE_COLLECTOR_IDS.has('conda')).toBe(false);
  });

  it('paints a fresh snapshot without probing and does not revalidate it', async () => {
    const read = vi.fn();
    const deps = cacheDeps({
      readCache: vi.fn(async () => ({ components: [row], groups: ['Runtime'], checkedAt: freshCheckedAt })),
    });
    await expect(getSoftwareInventory({ collectors: collectorsFor(read), deps })).resolves.toEqual({
      components: [row], groups: ['Runtime'], checkedAt: freshCheckedAt,
    });
    expect(read).not.toHaveBeenCalled();
    expect(deps.writeCache).not.toHaveBeenCalled();
    expect(deps.emitChange).not.toHaveBeenCalled();
  });

  it('drops old lifecycle actions from a cached Local AI snapshot without probing', async () => {
    const read = vi.fn();
    const cached = [{ id: 'splash', verb: 'start' }, { id: 'omlx', verb: 'stop' }].map(({ id, verb }) => ({
      id, state: 'current', action: { kind: 'managed-local-runtime', verb },
    }));
    const deps = cacheDeps({ readCache: vi.fn(async () => ({
      components: cached, groups: ['Local AI'], checkedAt: freshCheckedAt,
    })), readJobs: async () => new Map() });
    const result = await getSoftwareInventory({ collectors: collectorsFor(read), deps });
    expect(result.components).toEqual(cached.map(({ id, state }) => ({
      id, state, home: { path: `/models/llms-runtimes/${id}`, label: 'Model runtimes' }, action: null,
    })));
    expect(read).not.toHaveBeenCalled();
  });

  it('paints a stale snapshot immediately, then refreshes and announces a real change', async () => {
    let finish;
    const read = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const deps = cacheDeps({
      readCache: vi.fn(async () => ({ components: [row], groups: ['Runtime'], checkedAt: '2020-01-01T00:00:00.000Z' })),
    });
    const painted = await getSoftwareInventory({ collectors: collectorsFor(read), deps });
    expect(painted).toMatchObject({ stale: true, components: [row] });
    expect(deps.writeCache).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith({ fresh: true });
    finish([{ ...row, state: 'update' }]);
    await __testing.inventoryRefresh();
    expect(deps.writeCache).toHaveBeenCalledWith(expect.objectContaining({
      components: [{ ...row, state: 'update' }],
    }));
    expect(deps.emitChange).toHaveBeenCalledTimes(1);
  });

  it('refreshes a stale snapshot without announcing when nothing changed, and skips a failed write', async () => {
    const read = vi.fn(async () => [row]);
    const quiet = cacheDeps({
      readCache: async () => ({ components: [row], groups: ['Runtime'], checkedAt: '2020-01-01T00:00:00.000Z' }),
    });
    await getSoftwareInventory({ collectors: collectorsFor(read), deps: quiet });
    await __testing.inventoryRefresh();
    expect(quiet.writeCache).toHaveBeenCalledTimes(1);
    expect(quiet.emitChange).not.toHaveBeenCalled();

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = cacheDeps({
      readCache: async () => ({ components: [row], groups: ['Runtime'], checkedAt: '2020-01-01T00:00:00.000Z' }),
      writeCache: vi.fn(async () => { throw new Error('disk full'); }),
    });
    await getSoftwareInventory({ collectors: collectorsFor(read), fresh: true, deps: failing });
    expect(failing.emitChange).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('bypasses the snapshot when fresh and probes when the cache is missing or unusable', async () => {
    const read = vi.fn(async () => [row]);
    const deps = cacheDeps({
      readCache: vi.fn(async () => ({ components: [{ id: 'old', state: 'update' }], groups: ['Runtime'], checkedAt: freshCheckedAt })),
    });
    const fresh = await getSoftwareInventory({ collectors: collectorsFor(read), fresh: true, deps });
    expect(fresh.components).toEqual([row]);
    expect(fresh.stale).toBeUndefined();
    expect(read).toHaveBeenCalledWith({ fresh: true });
    expect(deps.emitChange).toHaveBeenCalledTimes(1);

    read.mockClear();
    deps.readCache.mockResolvedValue(null);
    await getSoftwareInventory({ collectors: collectorsFor(read), deps });
    expect(read).toHaveBeenCalledWith({ fresh: false });

    read.mockClear();
    deps.readCache.mockResolvedValue({ components: 'nope' });
    await getSoftwareInventory({ collectors: collectorsFor(read), deps });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('strips job logs unless the caller is allowed to see them, including a cached paint', async () => {
    const logged = { ...row, activeJobId: 'job-1', activeJobLines: [{ message: 'working' }], recentJobLines: [] };
    const read = vi.fn(async () => [logged]);
    const live = await getSoftwareInventory({ collectors: collectorsFor(read), includeJobLogs: false, deps: { cache: false } });
    expect(live.components).toEqual([row]);
    const deps = cacheDeps({
      readCache: async () => ({ components: [logged], groups: ['Runtime'], checkedAt: freshCheckedAt }),
    });
    await expect(getSoftwareInventory({ collectors: collectorsFor(read), includeJobLogs: false, deps })).resolves.toMatchObject({
      components: [row],
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not read the page snapshot for a partial collector set', async () => {
    const read = vi.fn(async () => [{ id: 'ok', state: 'current' }]);
    const readCache = vi.fn(async () => { throw new Error('cache should not be read'); });
    const { components } = await getSoftwareInventory({
      collectors: collectorsFor(read), deps: { cache: false, readCache },
    });
    expect(components.map(({ id, state }) => [id, state])).toEqual([['ok', 'current']]);
    expect(readCache).not.toHaveBeenCalled();
  });

  it('overlays live job state and bounded output on cached reads without rerunning probes, and respects host-control filtering', async () => {
    const idleYtDlp = ytDlpRow({
      installed: true, version: '2026.01.01', latestVersion: '2026.02.01', updateAvailable: true, canUpdate: true,
    });
    const probe = vi.fn(async () => [idleYtDlp]);
    const collectors = [{ id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', read: probe }];
    const cachedSnapshot = { components: [idleYtDlp], groups: ['Media tools'], checkedAt: new Date(nowMs - 60_000).toISOString() };
    const deps = cacheDeps({ ttlMs: 15 * 60_000, readCache: vi.fn(async () => cachedSnapshot) });

    let releaseWork;
    let progressSent;
    let settled;
    const progressReady = new Promise((resolve) => { progressSent = resolve; });
    const settledDone = new Promise((resolve) => { settled = resolve; });
    const { jobId } = ytDlpJobs.start({
      kind: 'ytdlp-update',
      current: 'yt-dlp',
      lease: { release: vi.fn() },
      work: (onProgress) => {
        onProgress({ event: 'progress', message: 'Downloading package.' });
        progressSent();
        return new Promise((resolve) => { releaseWork = resolve; });
      },
      completeMessage: ({ version }) => `yt-dlp update completed (${version})`,
      failureMessage: 'yt-dlp update failed',
      emit: () => {},
      onSettled: (terminal) => settled(terminal),
    });
    await progressReady;

    // Host-control ordinary read sees active job and buffered output with zero probes.
    const active = await getSoftwareInventory({ collectors, deps });
    expect(probe).not.toHaveBeenCalled();
    expect(active.components[0]).toMatchObject({
      id: 'yt-dlp',
      version: '2026.01.01',
      busy: 'Updating yt-dlp',
      action: null,
      activeJobId: jobId,
      recentJobLines: [],
    });
    expect(active.components[0].activeJobLines).toEqual([
      expect.objectContaining({ jobId, event: 'progress', message: 'Downloading package.' }),
    ]);

    // Caller without host control sees busy state but no job log fields.
    const limitedActive = await getSoftwareInventory({ collectors, includeJobLogs: false, deps });
    expect(probe).not.toHaveBeenCalled();
    expect(limitedActive.components[0]).toMatchObject({ id: 'yt-dlp', busy: 'Updating yt-dlp', action: null });
    expect(limitedActive.components[0]).not.toHaveProperty('activeJobId');
    expect(limitedActive.components[0]).not.toHaveProperty('activeJobLines');
    expect(limitedActive.components[0]).not.toHaveProperty('recentJobLines');

    // Complete the job and verify the next ordinary read releases busy state and returns terminal output.
    releaseWork({ success: true, version: '2026.02.01' });
    await settledDone;

    const finished = await getSoftwareInventory({ collectors, deps });
    expect(probe).not.toHaveBeenCalled();
    expect(finished.components[0]).toMatchObject({
      id: 'yt-dlp',
      busy: null,
      activeJobId: null,
      activeJobLines: [],
      action: { kind: 'ytdlp-update' },
    });
    expect(finished.components[0].recentJobLines).toEqual([
      expect.objectContaining({ jobId, event: 'progress', message: 'Downloading package.' }),
      expect.objectContaining({ jobId, event: 'complete', message: 'yt-dlp update completed (2026.02.01)' }),
    ]);

    // Caller without host control sees idle state and still no job log fields.
    const limitedFinished = await getSoftwareInventory({ collectors, includeJobLogs: false, deps });
    expect(limitedFinished.components[0]).toMatchObject({ id: 'yt-dlp', busy: null });
    expect(limitedFinished.components[0]).not.toHaveProperty('activeJobId');
    expect(limitedFinished.components[0]).not.toHaveProperty('activeJobLines');
    expect(limitedFinished.components[0]).not.toHaveProperty('recentJobLines');
  });

  describe('after a software job', () => {
    const missing = ytDlpRow({ installed: false, canInstall: true });
    const installed = ytDlpRow({ installed: true, version: '2026.02.01', latestVersion: '2026.02.01' });
    const realDeps = (checkedAt) => {
      let saved = { components: [missing], groups: ['Media tools'], checkedAt: new Date(checkedAt).toISOString() };
      return cacheDeps({
        ttlMs: 15 * 60_000, now: Date.now, softwareChangedAt: undefined,
        readCache: async () => saved,
        writeCache: async (snapshot) => { saved = snapshot; },
      });
    };
    const runInstall = (result) => new Promise((resolve) => {
      ytDlpJobs.start({
        kind: 'ytdlp-install', current: 'yt-dlp', lease: { release: vi.fn() },
        work: async () => result, completeMessage: () => 'Installed', failureMessage: 'Failed', emit: () => {}, onSettled: resolve,
      });
    });
    // A later millisecond, so "before" and "after" the job are never the same instant.
    const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

    it.each([
      ['a finished install', { success: true }, installed],
      ['a failed install', { success: false, error: 'No network' }, missing],
    ])('probes once more after %s, then paints the new snapshot', async (_name, result, after) => {
      const read = vi.fn(async () => [after]);
      const collectors = [{ id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', read }];
      const deps = realDeps(Date.now());
      await tick();
      await runInstall(result);
      await tick();

      const painted = await getSoftwareInventory({ collectors, deps });
      expect(painted).toMatchObject({ stale: true, components: [{ id: 'yt-dlp', state: 'missing' }] });
      await __testing.inventoryRefresh();
      expect(deps.emitChange).toHaveBeenCalledTimes(after === installed ? 1 : 0);

      const next = await getSoftwareInventory({ collectors, deps });
      expect(next.stale).toBeUndefined();
      expect(next.components[0]).toMatchObject({ state: after.state, version: after.version, action: after.action });
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('keeps a snapshot taken after the job finished', async () => {
      const read = vi.fn();
      await runInstall({ success: true });
      await tick();
      const result = await getSoftwareInventory({
        collectors: [{ id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', read }], deps: realDeps(Date.now()),
      });
      expect(result.stale).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    });

    it('does not take the answer of a probe that began before the job finished', async () => {
      let finishFirst;
      const read = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
        .mockImplementation(async () => [installed]);
      const collectors = [{ id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', read }];
      const deps = realDeps(0);
      await getSoftwareInventory({ collectors, deps });
      const first = __testing.inventoryRefresh();
      await tick();
      await runInstall({ success: true });
      await tick();
      await getSoftwareInventory({ collectors, deps });
      await __testing.inventoryRefresh();
      expect((await getSoftwareInventory({ collectors, deps })).components[0]).toMatchObject({ state: 'current', action: null });

      // The older probe saves its answer last; the next read still corrects it.
      finishFirst([missing]);
      await first;
      expect(await getSoftwareInventory({ collectors, deps })).toMatchObject({ stale: true });
      await __testing.inventoryRefresh();
      expect((await getSoftwareInventory({ collectors, deps })).components[0]).toMatchObject({ state: 'current' });
    });
  });

  it('releases a stale cached busy state once the job is no longer active', async () => {
    const cachedBusy = {
      ...ytDlpRow({ installed: true, version: '2026.01.01', latestVersion: '2026.02.01', updateAvailable: true, canUpdate: true }),
      busy: 'Updating yt-dlp',
      action: null,
      activeJobId: 'stale-job',
      activeJobLines: [{ jobId: 'stale-job', message: 'Old progress' }],
      recentJobLines: [],
    };
    const probe = vi.fn();
    const deps = cacheDeps({
      ttlMs: 15 * 60_000,
      readCache: vi.fn(async () => ({ components: [cachedBusy], groups: ['Media tools'], checkedAt: freshCheckedAt })),
      readJobs: async () => new Map([
        ['yt-dlp', (row) => ({
          ...row, busy: null, activeJobId: null, activeJobLines: [],
          recentJobLines: [{ jobId: 'stale-job', event: 'complete', message: 'Done' }],
        })],
      ]),
    });
    const result = await getSoftwareInventory({ collectors: [{ id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', read: probe }], deps });
    expect(probe).not.toHaveBeenCalled();
    expect(result.components[0]).toMatchObject({
      id: 'yt-dlp',
      busy: null,
      activeJobId: null,
      activeJobLines: [],
      recentJobLines: [{ jobId: 'stale-job', event: 'complete', message: 'Done' }],
    });
  });
});

describe('getSoftwareInventory', () => {
  it('finds installed macOS Blender apps from bundle metadata without launching them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'blender-discovery-'));
    try {
      const contents = join(root, 'Blender.app', 'Contents');
      await mkdir(join(contents, 'MacOS'), { recursive: true });
      await writeFile(join(contents, 'Info.plist'), '<key>CFBundleShortVersionString</key><string>5.2.3</string>');
      await writeFile(join(contents, 'MacOS', 'Blender'), 'not an executable');
      expect(await getInstalledBlenderCandidates({ platform: 'darwin', roots: [root] })).toEqual([
        { executable: join(contents, 'MacOS', 'Blender'), version: '5.2.3' },
      ]);
      expect(await getInstalledBlenderCandidates({ platform: 'linux', roots: [root] })).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps healthy rows when one probe throws and another hangs', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const collectors = [
      { id: 'ok', name: 'Ok', group: 'Runtime', read: async () => [{ id: 'ok', state: 'current' }] },
      { id: 'boom', name: 'Boom', group: 'Media tools', home: { path: '/x' }, read: async () => { throw new Error('nope'); } },
      { id: 'slow', name: 'Slow', group: 'Local AI', read: () => new Promise(() => {}) },
    ];
    const { components } = await getSoftwareInventory({ collectors, timeoutMs: 20 });
    expect(components.map((c) => [c.id, c.state])).toEqual([['ok', 'current'], ['boom', 'unknown'], ['slow', 'unknown']]);
    expect(components[1]).toMatchObject({ home: { path: '/x' }, summary: 'Status could not be read: nope' });
    expect(components[2].summary).toMatch(/timed out/);
  });
});

describe('decision classifier and Prompt Guard rows', () => {
  const JEV_REVISION = 'f8187e6e11d413d0771bcc7970b85f78e194264c';
  const LAYA_REVISION = 'ba40c87fcb357f1643d04d71323af9cdc3b9e591';
  const GUARD_REVISION = 'a8ded8e697ce7c355e395a0df51f94adb4a2fd27';
  const mismatch = { code: 'package-version-mismatch', message: 'Installed scorer package versions do not match the pinned runtime.', action: 'Repair jev to install the expected versions.' };

  it('maps the Jev status to current, attention with its repair message, missing and unknown', () => {
    const home = { path: '/models/decision-classifiers/jev', label: 'Local Classifier' };
    expect(decisionEngineRow('jev', { revision: JEV_REVISION, ready: true, setupState: 'ready' })).toMatchObject({
      id: 'jev', name: 'Local Classifier', group: 'Local AI', home, state: 'current', installed: true, version: 'f8187e6', action: null,
    });
    expect(decisionEngineRow('jev', { revision: JEV_REVISION, ready: false, setupState: 'incomplete', runtimeIssue: mismatch })).toMatchObject({
      state: 'attention', installed: true, version: null, action: null,
      summary: 'Installed scorer package versions do not match the pinned runtime. Repair jev to install the expected versions.',
    });
    expect(decisionEngineRow('jev', { revision: JEV_REVISION, ready: false, setupState: 'not-installed' })).toMatchObject({
      state: 'missing', installed: false, version: null, summary: expect.stringContaining('9 GB'),
    });
    expect(decisionEngineRow('jev', { revision: JEV_REVISION, ready: false, available: false, reason: 'Sidecars belong to the primary install.' })).toMatchObject({
      state: 'unknown', installed: null, version: null, summary: 'Sidecars belong to the primary install.',
    });
  });

  it('maps the Laya-MLX status to unsupported, current, attention and missing', () => {
    const base = { revision: LAYA_REVISION, supported: true, ready: false, installing: false, installError: null };
    expect(decisionEngineRow('laya-mlx', { ...base, supported: false })).toMatchObject({
      id: 'laya-mlx', name: 'Fast Local Model', group: 'Local AI', state: 'unsupported', installed: false,
      home: { path: '/models/decision-classifiers/laya-mlx', label: 'Fast Local Model' },
    });
    expect(decisionEngineRow('laya-mlx', { ...base, ready: true })).toMatchObject({ state: 'current', installed: true, version: 'ba40c87', action: null });
    expect(decisionEngineRow('laya-mlx', { ...base, installError: 'laya-install-model-failed' })).toMatchObject({
      state: 'attention', version: null, summary: 'The last Laya-MLX install failed at the model stage. Repair Laya-MLX to retry.',
    });
    expect(decisionEngineRow('laya-mlx', base)).toMatchObject({ state: 'missing', installed: false, busy: null });
    expect(decisionEngineRow('laya-mlx', { ...base, installing: true })).toMatchObject({ state: 'missing', busy: 'Installing' });
    // A repair that failed before it replaced a working install leaves that install usable.
    expect(decisionEngineRow('laya-mlx', { ...base, ready: true, installError: 'laya-install-python-failed' })).toMatchObject({ state: 'current', version: 'ba40c87' });
  });

  it('maps the embedding head to unsupported off this machine, current with an adopted head, attention when every head is stale, and missing', () => {
    const local = { ok: true, provider: 'ollama', model: 'example-embed' };
    expect(decisionEngineRow('embedding-head', { embeddings: { ok: false, code: 'embedding-head-provider-not-local' } })).toMatchObject({
      id: 'embedding-head', name: 'Embedding head', group: 'Local AI', state: 'unsupported', installed: false,
      home: { path: '/models/decision-classifiers/embedding-head', label: 'Embedding head' }, summary: expect.stringContaining('never leave'),
    });
    expect(decisionEngineRow('embedding-head', { embeddings: local, adopted: 1, stale: 0 })).toMatchObject({ state: 'current', installed: true, version: null, action: null });
    expect(decisionEngineRow('embedding-head', { embeddings: local, adopted: 0, stale: 2 })).toMatchObject({ state: 'attention', summary: expect.stringContaining('Retrain') });
    expect(decisionEngineRow('embedding-head', { embeddings: local, adopted: 0, stale: 0 })).toMatchObject({ state: 'missing', installed: false });
  });

  it('maps the Prompt Guard status to current, attention for a failed self-test or incomplete setup, and missing', () => {
    const base = { revision: GUARD_REVISION, ready: false, selfTestFailed: false, setupState: 'not-installed', runtimeIssue: null, lastInstallFailure: null };
    expect(promptGuardRow({ ...base, ready: true, setupState: 'ready' })).toMatchObject({
      id: 'prompt-guard', name: 'Prompt Guard', group: 'Local AI', home: { path: '/models/llms/abuse' }, state: 'current', installed: true, version: 'a8ded8e', action: null,
    });
    expect(promptGuardRow({ ...base, selfTestFailed: true, setupState: 'incomplete' })).toMatchObject({ state: 'attention', version: null, summary: expect.stringContaining('self-test') });
    expect(promptGuardRow({ ...base, setupState: 'incomplete', runtimeIssue: { message: 'Classifier package is missing.', action: 'Repair model-abuse guard.' } }))
      .toMatchObject({ state: 'attention', summary: 'Classifier package is missing. Repair model-abuse guard.' });
    expect(promptGuardRow({ ...base, setupState: 'incomplete' })).toMatchObject({ state: 'attention', summary: expect.stringContaining('Setup is incomplete') });
    expect(promptGuardRow(base)).toMatchObject({ state: 'missing', installed: false, version: null });
  });

  it('maps the shadow guard candidate to current, attention for an unfinished install, and missing, with no action of its own', async () => {
    const CANDIDATE_REVISION = 'd5d8ba88141092774af5f18d645a07ffb4585bfa';
    const base = { name: 'Example candidate', revision: CANDIDATE_REVISION, ready: false, installing: false, setupState: 'not-installed', lastInstallFailure: null };
    expect(guardCandidateRow({ ...base, ready: true, setupState: 'ready' })).toMatchObject({
      id: 'prompt-guard-candidate', name: 'Injection guard candidate', group: 'Local AI', home: { path: '/models/llms/abuse' },
      state: 'current', installed: true, version: 'd5d8ba8', action: null, summary: expect.stringContaining('shadow'),
    });
    expect(guardCandidateRow({ ...base, setupState: 'incomplete' })).toMatchObject({ state: 'attention', installed: true, version: null, summary: expect.stringContaining('Setup is incomplete') });
    expect(guardCandidateRow({ ...base, setupState: 'incomplete', lastInstallFailure: { message: 'A package index was unreachable.', action: 'Check the network and retry.' } }))
      .toMatchObject({ state: 'attention', summary: 'A package index was unreachable. Check the network and retry.' });
    expect(guardCandidateRow(base)).toMatchObject({ state: 'missing', installed: false, version: null, busy: null, summary: expect.stringContaining('Optional') });
    expect(guardCandidateRow({ ...base, installing: true })).toMatchObject({ state: 'missing', busy: 'Installing' });

    statusReads.candidate.mockResolvedValue(base);
    const { components } = await getSoftwareInventory({ collectors: COLLECTORS.filter(({ id }) => id === 'prompt-guard-candidate') });
    expect(components.map(({ id, state, group, action }) => [id, state, group, action])).toEqual([['prompt-guard-candidate', 'missing', 'Local AI', null]]);
  });

  it('lists the three rows under Local AI from lazily loaded status reads, reusing a recent failed probe unless refreshed', async () => {
    statusReads.jev.mockResolvedValue({ revision: JEV_REVISION, ready: false, setupState: 'incomplete', runtimeIssue: mismatch });
    statusReads.laya.mockResolvedValue({ revision: LAYA_REVISION, supported: true, ready: true, installing: false, installError: null });
    statusReads.guard.mockResolvedValue({ revision: GUARD_REVISION, ready: true, selfTestFailed: false, setupState: 'ready' });
    const collectors = COLLECTORS.filter(({ id }) => ['jev', 'laya-mlx', 'prompt-guard'].includes(id));
    expect(collectors.map(({ group }) => group)).toEqual(['Local AI', 'Local AI', 'Local AI']);

    const { components } = await getSoftwareInventory({ collectors });
    expect(components.map(({ id, state, group, action }) => [id, state, group, action])).toEqual([
      ['jev', 'attention', 'Local AI', null], ['laya-mlx', 'current', 'Local AI', null], ['prompt-guard', 'current', 'Local AI', null],
    ]);
    expect(statusReads.jev).toHaveBeenLastCalledWith({ reuseProbe: true });
    expect(statusReads.guard).toHaveBeenLastCalledWith({ reuseProbe: true });

    await getSoftwareInventory({ collectors, fresh: true });
    expect(statusReads.jev).toHaveBeenLastCalledWith({ reuseProbe: false });
    expect(statusReads.guard).toHaveBeenLastCalledWith({ reuseProbe: false });
  });

  it('reports an engine whose status read fails as unknown, with the page that repairs it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    statusReads.jev.mockRejectedValue(new Error('probe failed'));
    const { components } = await getSoftwareInventory({ collectors: COLLECTORS.filter(({ id }) => id === 'jev') });
    expect(components).toEqual([expect.objectContaining({ id: 'jev', name: 'Local Classifier', state: 'unknown', home: { path: '/models/decision-classifiers/jev', label: 'Local Classifier' } })]);
  });
});

describe('FFmpeg row', () => {
  const missing = { installed: false, version: null, canInstall: true, blockedReason: null };

  it('shows installed, installable and not-installable states, staying listed when missing', () => {
    expect(ffmpegRow({ ...missing, installed: true, version: '8.0.1', canInstall: false }))
      .toMatchObject({ state: 'current', version: '8.0.1', action: null });
    expect(ffmpegRow(missing)).toMatchObject({ state: 'missing', required: true, action: { kind: 'ffmpeg-install' } });
    expect(ffmpegRow({ ...missing, canInstall: false, blockedReason: 'Needs Homebrew.' }))
      .toMatchObject({ state: 'missing', summary: 'Needs Homebrew.', action: null });
  });
});

describe('runtime rows', () => {
  it('offers the Node update only when a newer release exists, flagging security first', () => {
    expect(nodeRows(runtime())[0]).toMatchObject({ state: 'current', action: null });
    const [node] = nodeRows(runtime({
      releases: { latestInLine: { version: 'v26.13.0' }, securityUpdate: true, offers: [{ version: 'v26.13.0' }] },
    }));
    expect(node).toMatchObject({ state: 'security', latest: 'v26.13.0', action: { kind: 'node-update', version: 'v26.13.0', restarts: true } });
  });

  it('withholds the Node action when nvm cannot run it, and reports a missing release index as unknown', () => {
    const blocked = nodeRows(runtime({ canUpdate: false, nvm: null, blockedReason: 'nvm is not installed.',
      releases: { latestInLine: { version: 'v26.13.0' }, offers: [{ version: 'v26.13.0' }] } }));
    expect(blocked[0]).toMatchObject({ state: 'update', action: null });
    expect(blocked[1]).toMatchObject({ id: 'nvm', state: 'missing', summary: 'nvm is not installed.' });
    expect(nodeRows(runtime({ releases: null, releasesError: 'offline' }))[0]).toMatchObject({ state: 'unknown', summary: 'offline' });
  });

  it('withholds Node and pm2 actions while one of their jobs is running', () => {
    const rows = nodeRows(runtime({ job: { kind: 'pm2-update' }, pm2: { ...runtime().pm2, cliBehind: true },
      releases: { latestInLine: { version: 'v26.13.0' }, offers: [{ version: 'v26.13.0' }] } }));
    expect(rows[0]).toMatchObject({ busy: 'pm2 update running', action: null });
    expect(rows[2]).toMatchObject({ state: 'attention', busy: 'pm2 update running', action: null });
  });

  it('offers a pm2 sync that says whether it restarts PortOS', () => {
    const [, , pm2] = nodeRows(runtime({ pm2: { ...runtime().pm2, daemon: { pm2Version: '7.0.0' }, daemonStale: true } }));
    expect(pm2).toMatchObject({ state: 'attention', version: '7.0.0', latest: '7.1.0', action: { kind: 'pm2-sync', restarts: true } });
  });

  it('offers explicit privacy repair with a current daemon and reports the boot service independently', () => {
    const pm2 = runtime().pm2;
    const [, , daemon, boot] = nodeRows(runtime({ pm2: {
      ...pm2,
      daemon: { ...pm2.daemon, privacy: { missing: ['PM2_DISCRETE_MODE'], overrides: [] } },
      bootPrivacy: { state: 'attention', repairable: false, instructions: 'Exact edit for the protected service' },
    } }));
    expect(daemon).toMatchObject({
      state: 'attention',
      detail: expect.stringContaining('including apps outside PortOS'),
      action: { kind: 'pm2-sync', applyPrivacy: true, restarts: true },
    });
    expect(boot).toMatchObject({ id: 'pm2-boot-privacy', state: 'attention', detail: 'Exact edit for the protected service', action: null });
    expect(nodeRows(runtime())[2]).toMatchObject({
      state: 'unknown', detail: 'Daemon privacy status is unavailable.', action: null,
    });
  });
});

describe('PostgreSQL row', () => {
  const now = Date.parse('2026-11-13T00:00:00Z');
  const pg = (overrides = {}) => ({ version: '17.12', major: 17, build: 'Homebrew', mode: 'native',
    line: { latestMinor: '12', eolDate: '2029-11-08', supported: true }, releasesError: null, ...overrides });

  it('flags a lagging patch release with the update command for how the server is installed', () => {
    expect(postgresRow(pg(), now)).toMatchObject({ state: 'current', version: '17.12', latest: '17.12', home: { path: '/settings/database' } });
    const native = postgresRow(pg({ version: '17.11' }), now);
    expect(native).toMatchObject({ state: 'update', latest: '17.12', action: null });
    expect(native.summary).toContain('Upgrade postgresql@17 and pgvector in the Homebrew section');
    expect(postgresRow(pg({ version: '17.9', mode: 'docker' }), now).summary).toContain('Update PortOS. The update brings the pinned image');
    expect(postgresRow(pg({ version: '17.9', mode: 'docker' }), now).summary).not.toMatch(/setup:db/);
  });

  it('warns a year before end of life and treats an ended line as a security risk', () => {
    const ending = postgresRow(pg({ version: '15.20', major: 15, line: { latestMinor: '20', eolDate: '2027-11-11', supported: true } }), now);
    expect(ending.state).toBe('attention');
    expect(ending.summary).toMatch(/end of life on 2027-11-11.*dump and restore/);
    expect(postgresRow(pg({ version: '14.25', major: 14, line: { latestMinor: '25', eolDate: '2026-11-12', supported: true } }), now).state).toBe('security');
  });

  it('keeps the running version when the release index is unavailable', () => {
    expect(postgresRow(pg({ line: null, releasesError: 'HTTP 503' }), now)).toMatchObject({ state: 'unknown', version: '17.12', summary: 'HTTP 503' });
  });
});

describe('component rows', () => {
  it('maps the browser restart state to an update and picks the published build for this arch', () => {
    const row = browserRow({ state: 'restart-required', runningVersion: '140.0.1', installedVersion: '140.0.2',
      publishedVersions: { mac_arm64: '140.0.3', mac: '140.0.4' } }, 'arm64');
    expect(row).toMatchObject({ state: 'update', version: '140.0.1', latest: '140.0.3', usedBy: 'Browsing',
      action: { kind: 'restart-browser', label: 'Restart browser', restarts: false } });
    expect(browserRow(null)).toMatchObject({ state: 'unknown', action: null });
  });

  it('names the Homebrew package and the release Homebrew has not published yet', () => {
    const lmstudio = { installed: false };
    const ollama = { installed: true, available: true, modelCount: 3, version: '0.40.14', latestVersion: '0.40.14',
      latestVersionSource: 'homebrew', upstreamAheadVersion: '0.40.15', installChannel: { kind: 'formula', name: 'ollama' }, updateAvailable: false, canUpgrade: true };
    const [row] = localLlmRows({ ollama, lmstudio });
    expect(row).toMatchObject({ state: 'current', latest: '0.40.14', action: null });
    expect(row.summary).toBe('3 models. Homebrew formula ollama. GitHub has 0.40.15; it can be installed once Homebrew publishes it.');
    expect(localLlmRows({ ollama: { ...ollama, latestVersionSource: 'github', upstreamAheadVersion: null, installChannel: null }, lmstudio })[0].summary).toBe('3 models.');

    const harness = { id: 'codex', label: 'Codex', installed: true, version: '1.0.0', latestVersion: '1.0.0', package: '@openai/codex' };
    expect(harnessRows([{ ...harness, latestVersionSource: 'npm' }])[0].summary).toBe('npm @openai/codex');
    const outdated = harnessRows([{ ...harness, latestVersion: '1.2.0', updateAvailable: true }])[0];
    expect(outdated.action).toEqual({ kind: 'harness-update', runtime: 'codex', label: 'Update to 1.2.0', restarts: false });
    expect(outdated.usedBy).toBe('Agent runs');
    expect(harnessRows([{ ...harness, latestVersionSource: 'homebrew', installChannel: { kind: 'cask', name: 'codex' }, npmAheadVersion: '1.1.0' }])[0].summary)
      .toBe('Homebrew cask codex. npm has 1.1.0; it can be installed once Homebrew publishes it.');
  });

  it('points the GitHub CLI row at /devtools/github and every non-app HOMES path at a declared route', () => {
    expect(ghCliRow({ installed: true, version: '2.65.0', canInstall: false }).home).toEqual({
      path: '/devtools/github',
      label: 'GitHub',
    });
    const declaredPaths = new Set(NAV_COMMANDS.map((command) => command.path));
    for (const [key, home] of Object.entries(HOMES)) {
      if (key === 'update') continue;
      // Music Designer's step is a route param under its declared page.
      const path = key === 'supercollider' ? home.path.replace(/\/render\?.*$/, '') : home.path;
      expect(declaredPaths.has(path), `HOMES.${key}.path (${home.path}) should match NAV_COMMANDS`).toBe(true);
    }
  });

  it('compares runtime image versions for an out-of-date SuperCollider image and offers its rebuild', () => {
    const status = {
      state: 'image-stale', message: 'The SuperCollider runtime image is out of date.', docker: { installed: true, running: true },
      image: { runtimeVersion: '3.14.1-portos.3' }, runtime: { version: '3.14.1-portos.4', supercollider: '3.14.1' },
    };
    expect(superColliderRows(status)[0]).toMatchObject({
      installed: true, state: 'update', version: '3.14.1-portos.3', latest: '3.14.1-portos.4', action: { kind: 'supercollider-rebuild' },
    });
    expect(superColliderRows(status, { job: { id: 'job-1', lines: [] } })[0]).toMatchObject({ busy: 'Rebuilding SuperCollider', action: null });
    const missing = { ...status, docker: { installed: false } };
    expect(superColliderRows(missing, { dockerInstall: { canInstall: true } })[1]).toMatchObject({ id: 'docker', state: 'missing', action: { kind: 'docker-install' } });
    expect(superColliderRows(missing, { dockerInstall: { blockedReason: 'Needs Homebrew.' } })[1]).toMatchObject({ summary: 'Needs Homebrew.', action: null });
    expect(superColliderRows(missing, { dockerInstall: { canInstall: true }, dockerJobs: { job: { id: 'job-2', kind: 'docker-install', lines: [] } } })[1]).toMatchObject({ busy: 'Installing Docker', action: null });
    expect(superColliderRows({ ...status, state: 'ready' })[0]).toMatchObject({ state: 'current', version: '3.14.1', latest: '3.14.1', action: null });
  });

  it('offers yt-dlp updates only when its updater can run', () => {
    const status = { installed: true, version: '2026.01.01', latestVersion: '2026.02.01', updateAvailable: true, canUpdate: true };
    expect(ytDlpRow(status).action).toMatchObject({ kind: 'ytdlp-update' });
    expect(ytDlpRow({ ...status, canUpdate: false, blockedReason: 'pinned' })).toMatchObject({ action: null, summary: 'pinned' });
    expect(ytDlpRow({ installed: false, canInstall: true }).action).toEqual({ kind: 'ytdlp-install', label: 'Install yt-dlp', restarts: false });
    expect(ytDlpRow({ installed: false, canInstall: false }).action).toBeNull();
  });

  it('lists CUDA conda envs only on Linux unless they exist', () => {
    const mac = condaRows({ platform: 'darwin', resolve: () => null }).map((row) => row.id);
    expect(mac).toEqual(['conda:rigging']);
    const present = condaRows({ platform: 'darwin', resolve: (env) => (env === 'pixal3d' ? '/c/envs/pixal3d/bin/python' : null) });
    expect(present.map((row) => [row.id, row.state])).toEqual([['conda:rigging', 'missing'], ['conda:pixal3d', 'current']]);
  });

  it('reads the Blender version from the app bundle or the install directory without running it', async () => {
    const read = async (path) => (path === '/Applications/Blender.app/Contents/Info.plist'
      ? '<key>CFBundleShortVersionString</key>\n\t<string>5.2.4</string>' : '');
    expect(await readBlenderVersion('/Applications/Blender.app/Contents/MacOS/Blender', { read })).toBe('5.2.4');
    expect(await readBlenderVersion('/opt/blender-4.2.0-linux-x64/blender', { read })).toBe('4.2.0');
    expect(await readBlenderVersion(null, { read })).toBeNull();
  });

  describe('Blender row', () => {
    const offer = { version: '5.2.3', series: '5.2', newestSeries: '5.2' };
    const configured = (executable, ready = true) => ({ tools: { blender: { executable, executionMode: 'contained', problem: executable ? null : 'Not configured.' } },
      lanes: { blender: ready ? { ready: true } : { ready: false, reason: 'check not run' } } });
    const read = async () => '';

    it('flags an installed but unselected Blender and offers the managed install', async () => {
      const row = await blenderRow(configured(null), { offer, platform: 'darwin', read,
        candidates: [{ executable: '/Applications/Blender.app/Contents/MacOS/Blender', version: '4.3.2' }] });
      expect(row).toMatchObject({ state: 'attention', version: '4.3.2', latest: '5.2.3',
        action: { kind: 'blender-install', label: 'Install Blender 5.2.3' } });
      expect(row.summary).toMatch(/4\.3\.2 is installed at .* no Blender selected/);
    });

    it('offers an update for an older patch, and none while installing or off macOS', async () => {
      const older = configured('/x/blender-5.2.1-macos/Blender');
      expect(await blenderRow(older, { offer, platform: 'darwin', read })).toMatchObject({ state: 'update', version: '5.2.1', action: { label: 'Update to 5.2.3' } });
      expect(await blenderRow(older, { offer, platform: 'darwin', read, job: { version: '5.2.3' } })).toMatchObject({ busy: 'Installing Blender 5.2.3', action: null });
      expect((await blenderRow(older, { offer, platform: 'linux', read })).action).toBeNull();
      expect(await blenderRow(configured('/x/blender-5.2.3-macos/Blender'), { offer, platform: 'darwin', read })).toMatchObject({ state: 'current', action: null });
    });

    it('marks a Blender older than the supported series as needing attention', async () => {
      const row = await blenderRow(configured('/x/blender-4.1.0/blender'), { offer, platform: 'darwin', read });
      expect(row).toMatchObject({ state: 'attention', action: { kind: 'blender-install' } });
      expect(row.summary).toMatch(/older than the 4\.2 series/);
    });

    it('offers the execution check in place when running it is the fix, and keeps a newer series as a hint', async () => {
      const unchecked = configured('/x/blender-5.2.3-macos/Blender', false);
      unchecked.lanes.blender.checkable = true;
      const newer = { ...offer, newestSeries: '5.3' };
      const row = await blenderRow(unchecked, { offer: newer, platform: 'darwin', read });
      expect(row).toMatchObject({ state: 'attention', summary: 'check not run', action: { kind: 'blender-check', label: 'Run check' },
        hint: 'Blender 5.3 is out; PortOS is checked against 5.2.' });
      expect((await blenderRow(unchecked, { offer, platform: 'darwin', read, job: { version: '5.2.3' } })).action).toBeNull();
      expect((await blenderRow(configured('/x/blender-5.2.3-macos/Blender', false), { offer, platform: 'darwin', read })).action).toBeNull();
      expect(await blenderRow(configured('/x/blender-5.2.3-macos/Blender'), { offer: newer, platform: 'darwin', read }))
        .toMatchObject({ state: 'current', summary: 'Renders in contained mode.', hint: expect.stringMatching(/5\.3 is out/) });
    });
  });
});

describe('managed runtime Software rows', () => {
  const fixture = { supported: true, installed: true, version: '1.2.2', targetVersion: '1.2.3', updateAvailable: true };
  it.each([['splash', 'Splash'], ['omlx', 'oMLX']])('keeps %s install and update in Software but delegates start and stop', (id, name) => {
    const row = (status) => __testing.managedRuntimeRow({ id, name, home: null }, status);
    expect(row(fixture)).toMatchObject({
      state: 'update', action: { kind: 'managed-local-runtime', runtime: id, verb: 'upgrade' },
    });
    if (id === 'splash') {
      expect(row({ ...fixture, managed: true, state: 'running' })).toMatchObject({
        state: 'update',
        action: { kind: 'managed-local-runtime', runtime: 'splash', verb: 'upgrade' },
        summary: expect.stringContaining('stops Splash and restarts it'),
      });
    } else {
      expect(row({ ...fixture, managed: true, state: 'running' })).toMatchObject({
        state: 'update', action: null, summary: expect.stringContaining('in Model runtimes'),
      });
    }
    expect(row({ ...fixture, updateAvailable: false })).toMatchObject({ action: null, summary: 'Managed server stopped.' });
    expect(row({ ...fixture, updateAvailable: false, managed: true })).toMatchObject({ action: null, summary: 'Managed server running.' });
    expect(__testing.COLLECTORS.find((collector) => collector.id === id).home.path).toBe(`/models/llms-runtimes/${id}`);
    expect(row({ ...fixture, state: 'external' }).action).toBeNull();
    expect(row({ ...fixture, operation: 'install' })).toMatchObject({ busy: expect.any(String), action: null });
    expect(row({ supported: true, state: 'missing', installed: false })).toMatchObject({ action: { verb: 'install' } });
  });
});
