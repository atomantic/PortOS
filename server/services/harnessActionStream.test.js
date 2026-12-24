/**
 * The install half of this loop is covered end-to-end through the real
 * `/api/providers/runtimes/install` route (`routes/providers.runtimeInstall.test.js`).
 * These cases cover what the extraction ADDED: the update and remove lanes, and
 * the guards that keep them from doing an install's thing.
 */
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { acquireSoftwareJob } from './softwareJobLock.js';

const RUNTIMES = {
  grok: { id: 'grok', vendor: 'grok', label: 'Grok Build CLI', command: 'grok', selfUpdate: ['update'] },
  opencode: { id: 'opencode', label: 'OpenCode CLI', command: 'opencode', install: { kind: 'npm', package: 'opencode-ai@latest' }, selfUpdate: ['upgrade'] },
  agy: { id: 'agy', label: 'Antigravity CLI', command: 'agy', install: { kind: 'script', url: 'https://example.invalid/i.sh' }, selfUpdate: ['update'] },
};

const statusOf = (id, overrides) => ({
  ...RUNTIMES[id], installed: true, version: '1.18.27', method: 'npm', installable: true, blockedReason: null, ...overrides,
});

const installer = vi.hoisted(() => ({
  getProviderRuntime: vi.fn(),
  getProviderRuntimeStatus: vi.fn(),
  getRuntimeUninstallTarget: vi.fn(),
  spawnRuntimeInstaller: vi.fn(),
  stopRuntimeInstaller: vi.fn(),
  describeRuntimeInstall: vi.fn(),
  buildRuntimeActionCommand: vi.fn(),
  RUNTIME_ACTIONS: ['install', 'update', 'uninstall'],
}));
vi.mock('./provider/providerRuntimeInstaller.js', () => installer);
const gate = vi.hoisted(() => ({ status: vi.fn(), active: null, admit: () => ({ finish: async () => {} }), harnessActions: { reserve: vi.fn(), finish: vi.fn(), operation: vi.fn() } }));
vi.mock('../lib/maintenanceAdmission.js', () => ({ maintenance: gate }));
const settlement = vi.hoisted(() => ({ processAbsent: vi.fn() }));
vi.mock('../lib/maintenanceDeferredUpdate.js', () => settlement);
const supervisor = vi.hoisted(() => ({ spawnHarnessActionSupervisor: vi.fn() }));
vi.mock('./harnessActionSupervisor.js', () => supervisor);
const group = vi.hoisted(() => ({ isSupervisorOnly: vi.fn() }));
vi.mock('./harnessProcessGroup.js', () => group);
const reference = vi.hoisted(() => ({ matchesHarnessUpdateTicket: vi.fn() }));
vi.mock('./harnessUpdateReference.js', () => reference);
const review = vi.hoisted(() => ({ getRuntimeUpdateReviewSnapshot: vi.fn() }));
vi.mock('./runtimeUpdateReview.js', () => review);
const snitch = vi.hoisted(() => ({
  snapshotManagedGrokForLittleSnitch: vi.fn(),
  publishGrokLittleSnitchReview: vi.fn(),
}));
vi.mock('./grokLittleSnitchReview.js', () => snitch);
const history = vi.hoisted(() => ({ recordSoftwareMaintenance: vi.fn(async () => {}) }));
vi.mock('./softwareHistory.js', () => history);
afterEach(() => vi.unstubAllEnvs());


import { streamHarnessAction, __resetHarnessActionGuard } from './harnessActionStream.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';
import { runSoftwareAutoMaintenanceTick } from './software/softwareAutoMaintenance.js';
const supervised = ['darwin', 'linux'].includes(process.platform);
const launch = supervised ? supervisor.spawnHarnessActionSupervisor : installer.spawnRuntimeInstaller;
const expectLaunch = (id, action) => supervised
  ? expect(launch).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'fixture-owner', runtime: id, action }))
  : expect(launch).toHaveBeenCalledWith(id, expect.objectContaining({ action }));

const makeChild = () => {
  const child = new EventEmitter();
  child.pid = 123;
  child.killed = false;
  child.connected = true;
  child.send = vi.fn((_message, callback) => callback?.());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
};

const makeResponse = () => {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.writeHead = vi.fn();
  res.write = vi.fn();
  res.end = vi.fn(() => { res.writableEnded = true; });
  return res;
};

const responseText = (res) => res.write.mock.calls.flat().join('');

const withActionChild = async (params, inspect) => {
  const child = makeChild();
  const res = makeResponse();
  launch.mockReturnValueOnce(child);
  try {
    await streamHarnessAction({}, res, params);
    expectLaunch(params.runtime, params.action);
    await inspect?.(child);
  } finally {
    // The coordinator can outlive the response. Observe release even when an
    // assertion interrupts the protocol before the child exits.
    const settled = child.listenerCount('close') ? once(runtimeUpdateEvents, 'changed') : null;
    child.emit('exit', 0);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0);
    await settled;
  }
  expect(res.end).toHaveBeenCalledOnce();
  return responseText(res);
};

const app = () => {
  const server = express();
  server.post('/action', (req, res, next) => {
    streamHarnessAction(req, res, { runtime: req.query.runtime, action: req.query.action,
      ...(req.query.requireSupervisor === '1' ? { requireSupervisor: true, reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } } } : {}),
      ...(req.query.expectedVersion ? { expectedVersion: req.query.expectedVersion } : {}) }).catch(next);
  });
  server.use(errorMiddleware);
  return server;
};

/** Drive one action to completion with a fake child that exits `code`. */
const runAction = async (query, { code = 0, stdout = '' } = {}) => {
  const child = makeChild();
  launch.mockReturnValueOnce(child);
  const responsePromise = request(app()).post(`/action?${query}`).then((r) => r);
  await vi.waitFor(() => expect(launch).toHaveBeenCalled());
  child.stdout.end(stdout);
  child.stderr.end();
  child.emit('close', code);
  return responsePromise;
};

beforeEach(() => {
  vi.clearAllMocks();
  launch.mockReset();
  __resetHarnessActionGuard();
  installer.getProviderRuntime.mockImplementation((id) => RUNTIMES[id] || null);
  installer.getRuntimeUninstallTarget.mockReturnValue({ prefix: '/fixture/private-prefix' });
  installer.describeRuntimeInstall.mockImplementation((id, action) => `${id} ${action}`);
  installer.buildRuntimeActionCommand.mockImplementation((id) => (RUNTIMES[id] ? { command: id, args: [] } : null));
  gate.active = null;
  gate.harnessActions.reserve.mockImplementation(() => {
    gate.active = { id: 'fixture-owner', holdId: null, holdRevision: null };
    return gate.active;
  });
  gate.harnessActions.finish.mockImplementation(() => {
    gate.active = null;
    return { held: false, overlap: false };
  });
  gate.harnessActions.operation.mockImplementation(() => gate.active);
  settlement.processAbsent.mockReturnValue(true);
  group.isSupervisorOnly.mockResolvedValue(true);
  reference.matchesHarnessUpdateTicket.mockResolvedValue(true);
  review.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [{ id: 'harness:opencode', harnessUpdate: {
    installedVersion: '1.18.27', candidateVersion: '1.19.0', updatable: true,
  } }] });
});

describe('streamHarnessAction — update', () => {
  it('refuses a Homebrew-backed updater while another software job owns Homebrew', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode', { installChannel: { kind: 'formula', name: 'opencode' } }));
    const { release } = acquireSoftwareJob('yt-dlp', { label: 'A yt-dlp update', usesHomebrew: true });
    try {
      const response = await request(app()).post('/action?runtime=opencode&action=update');
      expect(response.text).toContain('SOFTWARE_JOB_BUSY');
      expect(response.text).toContain('A yt-dlp update is already running');
      expect(launch).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect((await runAction('runtime=opencode&action=update')).text).toContain('"type":"complete"');
  });

  it.skipIf(process.platform !== 'darwin')('checks the Grok identity before and after a successful managed update', async () => {
    vi.stubEnv('PORTOS_LITTLE_SNITCH_REVIEW', '1');
    installer.getProviderRuntimeStatus.mockResolvedValueOnce(statusOf('grok', { managedGrok: true, version: '2.0.9' }))
      .mockResolvedValueOnce(statusOf('grok', { managedGrok: true, version: '2.0.13' }));
    snitch.snapshotManagedGrokForLittleSnitch.mockResolvedValueOnce('old-id').mockResolvedValueOnce('new-id');
    snitch.publishGrokLittleSnitchReview.mockResolvedValueOnce(true);
    const response = await runAction('runtime=grok&action=update');
    expect(response.text).toContain('updated: 2.0.9 → 2.0.13');
    expect(snitch.snapshotManagedGrokForLittleSnitch).toHaveBeenCalledTimes(2);
    expect(snitch.snapshotManagedGrokForLittleSnitch.mock.invocationCallOrder[0]).toBeLessThan(launch.mock.invocationCallOrder[0]);
    expect(snitch.snapshotManagedGrokForLittleSnitch.mock.invocationCallOrder[1]).toBeLessThan(gate.harnessActions.finish.mock.invocationCallOrder[0]);
    expect(snitch.publishGrokLittleSnitchReview).toHaveBeenCalledWith('old-id', 'new-id');
  });

  it.skipIf(process.platform !== 'darwin')('does not propose firewall changes for a failed update or by default', async () => {
    vi.stubEnv('PORTOS_LITTLE_SNITCH_REVIEW', '1');
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('grok', { managedGrok: true }));
    snitch.snapshotManagedGrokForLittleSnitch.mockResolvedValueOnce('old-id');
    await runAction('runtime=grok&action=update', { code: 1 });
    expect(snitch.snapshotManagedGrokForLittleSnitch).toHaveBeenCalledTimes(1);
    expect(snitch.publishGrokLittleSnitchReview).not.toHaveBeenCalled();
    vi.stubEnv('PORTOS_LITTLE_SNITCH_REVIEW', '');
    launch.mockClear();
    await runAction('runtime=grok&action=update');
    expect(snitch.snapshotManagedGrokForLittleSnitch).toHaveBeenCalledTimes(1);
  });

  it('reports the version transition the update actually produced', async () => {
    const changed = vi.fn();
    runtimeUpdateEvents.once('changed', changed);
    installer.getProviderRuntimeStatus
      .mockResolvedValueOnce(statusOf('opencode'))
      .mockResolvedValueOnce(statusOf('opencode', { version: '1.19.0' }));

    const response = await runAction('runtime=opencode&action=update', { stdout: 'upgraded\n' });

    expectLaunch('opencode', 'update');
    expect(response.text).toContain('OpenCode CLI updated: 1.18.27 → 1.19.0.');
    expect(response.text).toContain('upgraded');
    expect(changed).toHaveBeenCalledOnce();
  });

  // "Up to date" asserted from an exit code alone contradicts the row behind the
  // modal, which still shows Update-available against the published version. Say
  // what the version did instead.
  it('does not claim currency when the version did not move', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));

    const response = await runAction('runtime=opencode&action=update');

    expect(response.text).toContain('still observes version 1.18.27');
    expect(response.text).not.toContain('up to date');
  });

  it('names Homebrew as the reason a managed copy did not move', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode', {
      installChannel: { manager: 'homebrew', kind: 'cask', name: 'opencode' },
    }));

    const response = await runAction('runtime=opencode&action=update');

    expect(response.text).toContain('still observes version 1.18.27. Homebrew manages this copy (cask `opencode`)');
  });

  it('says so when it could not read a version to compare', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode', { version: null }));

    const response = await runAction('runtime=opencode&action=update');

    expect(response.text).toContain('could not read a version to compare');
  });

  // An install short-circuits on "already there"; an update must NOT — that is
  // the whole point of the button, and "you are on the latest" is the vendor
  // updater's answer to give, not ours to guess from a cached registry read.
  it('does not short-circuit on an already-installed harness', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));

    await runAction('runtime=opencode&action=update');

    expectLaunch('opencode', 'update');
  });

  it('refuses to update a harness that is not installed', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValueOnce(statusOf('opencode', { installed: false }));

    const response = await request(app()).post('/action?runtime=opencode&action=update');

    expect(response.text).toContain('nothing to update');
    expect(launch).not.toHaveBeenCalled();
  });

  // A vendor self-updater runs the harness's OWN binary, which the installed
  // check already proved runnable — a missing `curl`/`npm` is irrelevant to it,
  // and blocking on that would strand a script-installed CLI with no update path.
  it('runs a vendor self-updater even when the host install tool is missing', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('agy', {
      method: 'script', installable: false, blockedReason: 'curl is not available.',
    }));

    await runAction('runtime=agy&action=update');

    expectLaunch('agy', 'update');
  });
});

describe('streamHarnessAction — uninstall', () => {
  it('confirms removal only when the binary is really gone', async () => {
    const changed = vi.fn();
    runtimeUpdateEvents.once('changed', changed);
    installer.getProviderRuntimeStatus
      .mockResolvedValueOnce(statusOf('opencode'))
      .mockResolvedValueOnce(statusOf('opencode', { installed: false, probeState: 'missing' }));

    const response = await runAction('runtime=opencode&action=uninstall');

    expect(response.text).toContain('has been removed');
    expect(changed).toHaveBeenCalledWith({ removedHarness: 'opencode' });
  });

  // A second executable can win PATH after the selected package is removed.
  it('reports a survivor on PATH as an error, not a success', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));

    const response = await runAction('runtime=opencode&action=uninstall');

    expect(response.text).toContain('"type":"error"');
    expect(response.text).toContain('can still run');
    expect(response.text).not.toContain('Homebrew');
  });

  it('refuses an executable whose npm package cannot be verified', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    installer.getRuntimeUninstallTarget.mockReturnValue(null);

    const response = await request(app()).post('/action?runtime=opencode&action=uninstall');

    expect(response.text).toContain('Nothing was removed');
    expect(launch).not.toHaveBeenCalled();
  });

  it('does not report success when the remaining executable cannot be probed', async () => {
    installer.getProviderRuntimeStatus
      .mockResolvedValueOnce(statusOf('opencode'))
      .mockResolvedValueOnce(statusOf('opencode', { installed: false, probeState: 'unavailable' }));

    const response = await runAction('runtime=opencode&action=uninstall', { stdout: 'npm error /fixture/private-prefix/bin\n' });

    expect(response.text).toContain('could not verify');
    expect(response.text).not.toContain('has been removed');
    expect(response.text).not.toContain('/fixture/private-prefix');
  });
});

describe('streamHarnessAction — guards', () => {
  // A running agent keeps the executable it already opened, so PortOS work must
  // not hold an update hostage (and no hold may pause new work for it).
  it.skipIf(!supervised)('updates without waiting for or holding PortOS work', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    await runAction('runtime=opencode&action=update');
    expect(gate.harnessActions.reserve).toHaveBeenCalledWith({ runtime: 'opencode', action: 'update' });
    expectLaunch('opencode', 'update');
  });

  it.skipIf(!supervised)('explains a refusal while PortOS updates itself or another harness action runs', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    gate.harnessActions.reserve.mockImplementationOnce(() => { throw Object.assign(new Error('held'), { code: 'MAINTENANCE_HELD' }); });
    const response = await request(app()).post('/action?runtime=opencode&action=update');
    expect(response.text).toContain('A PortOS update, maintenance pause, or another harness action is in progress');
    expect(launch).not.toHaveBeenCalled();
  });

  it.skipIf(!supervised)('distinguishes an unavailable journal from ordinary busy work', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    gate.harnessActions.reserve.mockImplementationOnce(() => { throw Object.assign(new Error('unavailable'), { code: 'MAINTENANCE_UNAVAILABLE' }); });
    const response = await request(app()).post('/action?runtime=opencode&action=update');
    expect(response.text).toContain('Review maintenance status and recovery');
    expect(launch).not.toHaveBeenCalled();
  });

  it.skipIf(!supervised)('releases its reservation when the client disconnects during the review recheck', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    reference.matchesHarnessUpdateTicket.mockImplementationOnce(() => new Promise(() => {}));
    const disconnected = new EventEmitter();
    disconnected.writableEnded = false;
    disconnected.writeHead = vi.fn(); disconnected.write = vi.fn(); disconnected.end = vi.fn(() => { disconnected.writableEnded = true; });
    const pending = streamHarnessAction({}, disconnected, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } }, preflightTimeoutMs: 5000 });
    await vi.waitFor(() => expect(gate.harnessActions.reserve).toHaveBeenCalledOnce());
    disconnected.emit('close');
    await pending;
    expect(gate.harnessActions.finish).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
  });

  it.skipIf(!supervised)('releases its reservation when the review recheck does not finish', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    reference.matchesHarnessUpdateTicket.mockImplementationOnce(() => new Promise(() => {}));
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } }, preflightTimeoutMs: 30 });
    expect(res.write.mock.calls.flat().join('')).toContain('review could not be checked in time');
    expect(gate.harnessActions.finish).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
  });

  it.skipIf(!supervised)('retains the reservation after cancellation while a descendant remains in the group', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    settlement.processAbsent.mockReturnValue(false);
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } } });
    res.emit('close');
    expect(installer.stopRuntimeInstaller).toHaveBeenCalledWith(child);
    child.stdout.end(); child.stderr.end(); child.emit('close', 1);
    await vi.waitFor(() => expect(settlement.processAbsent).toHaveBeenCalledWith(-123));
    expect(gate.harnessActions.finish).not.toHaveBeenCalled();
    settlement.processAbsent.mockReturnValue(true);
    await vi.waitFor(() => expect(gate.harnessActions.finish).toHaveBeenCalledWith('fixture-owner', 123), { timeout: 2000 });
  });

  it.skipIf(!supervised)('does not disclose the reviewed executable path in a startup failure', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    launch.mockImplementationOnce(() => { throw Object.assign(new Error('spawn /fixture/opencode denied'), { code: 'EACCES' }); });
    const response = await request(app()).post('/action?runtime=opencode&action=update&requireSupervisor=1&expectedVersion=1.18.27');
    expect(response.text).toContain('EACCES');
    expect(response.text).not.toContain('/fixture/opencode');
  });

  it.skipIf(!supervised)('rechecks candidate and executable and passes the review to the supervisor', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    reference.matchesHarnessUpdateTicket.mockResolvedValueOnce(false);
    expect((await request(app()).post('/action?runtime=opencode&action=update&requireSupervisor=1&expectedVersion=1.18.27')).text).toContain('review or executable changed');
    review.getRuntimeUpdateReviewSnapshot.mockReturnValueOnce({ items: [{ id: 'harness:opencode', harnessUpdate: {
      installedVersion: '1.18.27', candidateVersion: '1.19.1', updatable: true,
    } }] });
    expect((await request(app()).post('/action?runtime=opencode&action=update&requireSupervisor=1&expectedVersion=1.18.27')).text).toContain('review or executable changed');
    expect(launch).not.toHaveBeenCalled();
    await runAction('runtime=opencode&action=update&requireSupervisor=1&expectedVersion=1.18.27');
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ runtime: 'opencode', action: 'update', reviewed: {
      candidate: '1.19.0', identity: { path: '/fixture/opencode' },
    } }));
  });

  it.skipIf(!supervised)('refuses the wrapper go-ahead if the reviewed candidate changes during startup', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } } });
    review.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [{ id: 'harness:opencode', harnessUpdate: {
      installedVersion: '1.18.27', candidateVersion: '1.19.1', updatable: true,
    } }] });
    child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(installer.stopRuntimeInstaller).toHaveBeenCalledWith(child));
    expect(child.send).not.toHaveBeenCalled();
    expect(res.write.mock.calls.flat().join('')).toContain('changed before launch');
    child.stdout.end(); child.stderr.end(); child.emit('close', 1);
    await vi.waitFor(() => expect(gate.harnessActions.finish).toHaveBeenCalled());
  });

  it.skipIf(!supervised)('sends one owner-bound go-ahead after the wrapper is ready', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } } });
    child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledWith({ type: 'harness-action-go', ownerId: 'fixture-owner' }, expect.any(Function)));
    child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(installer.stopRuntimeInstaller).toHaveBeenCalledWith(child));
    expect(child.send).toHaveBeenCalledOnce();
    child.stdout.end(); child.stderr.end(); child.emit('close', 1);
    await vi.waitFor(() => expect(gate.harnessActions.finish).toHaveBeenCalled());
  });

  it.skipIf(!supervised)('does not signal a wrapper after it exits while a review check is pending', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update', requireSupervisor: true,
      expectedVersion: '1.18.27', reviewed: { candidate: '1.19.0', identity: { path: '/fixture/opencode' } } });
    let resolveProof;
    reference.matchesHarnessUpdateTicket.mockImplementationOnce(() => new Promise(resolve => { resolveProof = resolve; }));
    child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(resolveProof).toBeTypeOf('function'));
    child.emit('exit', 0);
    child.stdout.end(); child.stderr.end(); child.emit('close', 0);
    await vi.waitFor(() => expect(gate.harnessActions.finish).toHaveBeenCalled());
    resolveProof(true);
    await vi.waitFor(() => expect(res.end).toHaveBeenCalled());
    expect(installer.stopRuntimeInstaller).not.toHaveBeenCalled();
    expect(child.send).not.toHaveBeenCalled();
  });

  it.skipIf(!supervised)('explains an unavailable process inspection and keeps the supervisor alive', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    group.isSupervisorOnly.mockResolvedValue(null);
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const res = new EventEmitter();
    res.writableEnded = false;
    res.writeHead = vi.fn(); res.write = vi.fn(); res.end = vi.fn(() => { res.writableEnded = true; });
    await streamHarnessAction({}, res, { runtime: 'opencode', action: 'update' });
    child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    child.emit('message', { type: 'harness-action-draining', ownerId: 'fixture-owner' });
    await vi.waitFor(() => expect(res.write.mock.calls.flat().join('')).toContain('Process inspection is unavailable'));
    expect(child.send).toHaveBeenCalledOnce();
    child.emit('exit', 1);
    child.stdout.end(); child.stderr.end(); child.emit('close', 1);
    await vi.waitFor(() => expect(gate.harnessActions.finish).toHaveBeenCalled());
  });

  it.skipIf(!supervised)('lets the wrapper exit only after it is alone in its process group', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    const inspection = Promise.withResolvers();
    group.isSupervisorOnly.mockReturnValue(inspection.promise);
    const text = await withActionChild({ runtime: 'opencode', action: 'update' }, async (child) => {
      try {
        child.emit('message', { type: 'harness-action-ready', ownerId: 'fixture-owner' });
        expect(child.send).toHaveBeenCalledWith({ type: 'harness-action-go', ownerId: 'fixture-owner' }, expect.any(Function));
        child.emit('message', { type: 'harness-action-draining', ownerId: 'fixture-owner' });
        expect(group.isSupervisorOnly).toHaveBeenCalledWith(child.pid);
        expect(child.send).toHaveBeenCalledOnce();
      } finally {
        inspection.resolve(true);
      }
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledWith({ type: 'harness-action-finish', ownerId: 'fixture-owner' }, expect.any(Function)));
      expect(gate.harnessActions.finish).not.toHaveBeenCalled();
    });
    expect(gate.harnessActions.finish).toHaveBeenCalledWith('fixture-owner', 123);
    expect(text).toContain('"type":"complete"');
  });

  it('refuses a stale inline update when the installed version changed', async () => {
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode', { version: '1.19.0' }));
    const response = await request(app()).post('/action?runtime=opencode&action=update&requireSupervisor=1&expectedVersion=1.18.27');
    expect(response.text).toContain('version changed');
    expect(launch).not.toHaveBeenCalled();
  });
  it('rejects an unknown action and an unknown runtime before the headers flush', async () => {
    expect((await request(app()).post('/action?runtime=opencode&action=purge')).status).toBe(400);
    expect((await request(app()).post('/action?runtime=nope&action=install')).status).toBe(400);
    expect(launch).not.toHaveBeenCalled();
  });

  it('rejects an action this runtime does not support, naming the vendor path instead', async () => {
    // Antigravity ships no uninstall PortOS can run.
    installer.buildRuntimeActionCommand.mockReturnValueOnce(null);

    const response = await request(app()).post('/action?runtime=agy&action=uninstall');

    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain('vendor instructions');
  });

  it('holds one action at a time across every lane', async () => {
    // npm's global prefix is one directory; an update racing an install there is
    // exactly the corruption this guard exists to prevent.
    installer.getProviderRuntimeStatus.mockResolvedValue(statusOf('opencode'));
    const text = await withActionChild({ runtime: 'opencode', action: 'update' }, async () => {
      const second = makeResponse();
      await streamHarnessAction({}, second, { runtime: 'opencode', action: 'uninstall' });
      expect(responseText(second)).toContain('Another harness install is already running');
      expect(second.end).toHaveBeenCalledOnce();
      expect(launch).toHaveBeenCalledTimes(1);
    });
    expect(text).toContain('"type":"complete"');
  });
});

it('switches a runnable legacy Grok to Unified using the authorized install lane', async () => {
  installer.getProviderRuntimeStatus
    .mockResolvedValueOnce(statusOf('grok', { method: 'native', version: '1.0.96', installUnified: true }))
    .mockResolvedValueOnce(statusOf('grok', { method: 'native', version: '2.0.5', unified: true }));
  const text = await withActionChild({ runtime: 'grok', action: 'install' });
  expect(text).toContain('installed and available to PortOS (2.0.5)');
});

describe('a vendor updater that exits non-zero', () => {
  const RESOLVED = 'Error: a later install step failed';
  const update = async (afterVersion, { stdout = `Fetching\n\x1b[31m${RESOLVED}\x1b[0m\n\n`, action = 'update' } = {}) => {
    installer.getProviderRuntimeStatus
      .mockResolvedValueOnce(statusOf('opencode', { installed: action !== 'install' }))
      .mockResolvedValueOnce(statusOf('opencode', { version: afterVersion }));
    const response = await runAction(`runtime=opencode&action=${action}`, { code: 1, stdout });
    const frame = response.text.split('\n').filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6))).at(-1);
    return { frame, record: history.recordSoftwareMaintenance.mock.calls.at(-1)[0] };
  };

  it('counts an update whose version went up as done, and keeps the message as a note', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { frame, record } = await update('1.19.0');
      expect(frame).toMatchObject({ type: 'complete', warning: true });
      expect(frame.message).toBe(`OpenCode CLI updated: 1.18.27 → 1.19.0. The updater reported a problem at the end (exit code 1). Last output: ${RESOLVED}`);
      expect(record).toMatchObject({ error: null, note: frame.message });
      expect(log).toHaveBeenCalledWith(expect.stringContaining(frame.message));
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['the same version', 'update', '1.18.27'],
    ['no readable version', 'update', null],
    ['an older version', 'update', '1.18.3'],
    ['an install', 'install', '1.19.0'],
    ['an uninstall', 'uninstall', '1.18.27'],
  ])('stays a failure with the last useful line for %s', async (_name, action, version) => {
    const { frame, record } = await update(version, { action });
    expect(frame.type).toBe('error');
    expect(frame.message).toContain(`exited with code 1. Last output: ${RESOLVED}`);
    expect(record).toMatchObject({ error: frame.message, note: null });
  });

  it('redacts and bounds the kept line', async () => {
    const { frame } = await update('1.18.27', {
      stdout: `cannot write path=/Users/someone/tool for someone@example.com ${'x '.repeat(300)}\n`,
    });
    expect(frame.message).toContain('path=~/tool for [REDACTED EMAIL]');
    expect(frame.message).not.toMatch(/someone/);
    expect(frame.message.endsWith('…')).toBe(true);
    expect(frame.message.length).toBeLessThan(300);
  });

  it.each([
    ['1.19.0', { actions: ['harness:opencode'], errors: [] }],
    ['1.18.27', { ran: false }],
  ])('scheduled maintenance files an update ending at %s correctly', async (version, expected) => {
    installer.getProviderRuntimeStatus
      .mockResolvedValueOnce(statusOf('opencode'))
      .mockResolvedValueOnce(statusOf('opencode', { version }));
    const child = makeChild();
    launch.mockReturnValueOnce(child);
    const tick = runSoftwareAutoMaintenanceTick({ io: null, deps: {
      getSettings: async () => ({ softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateHarnesses: true } }),
      readRuntime: async () => ({ armedAt: '2026-01-01T00:00:00.000Z' }),
      writeRuntime: async () => {},
      getSystemActivity: async () => ({ activity: { idle: true, blockers: [] } }),
      platform: 'linux',
      listHarnesses: async () => [{ id: 'opencode', installed: true, updateAvailable: true, latestVersion: '1.19.0', providers: [{ id: 'p', enabled: true }] }],
      listHarnessEnablement: async () => [],
      getAgents: async () => [],
      canUpdateHarness: () => true,
    } });
    await vi.waitFor(() => expect(launch).toHaveBeenCalled());
    child.stdout.end(`${RESOLVED}\n`);
    child.stderr.end();
    child.emit('close', 1);
    const result = await tick;
    expect(result).toMatchObject(expected);
    const record = history.recordSoftwareMaintenance.mock.calls.at(-1)[0];
    expect(result.ran ? record.note : result.detail).toContain(RESOLVED);
  });
});
