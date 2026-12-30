// test-memo: git-fixture — git only runs in temporary repositories created for this suite.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { installUpdateTestSupervisor } from '../../scripts/lib/updateTestSupervisor.js';
import { installAdmittedUpdateFixture } from '../../scripts/lib/updateContractHarness.js';
import { continueManualUpdateRecovery, offerManualUpdateRecovery } from '../../scripts/lib/manualUpdateRecovery.mjs';
import { requestManualUpdate } from '../../scripts/manual-update-recovery.mjs';

vi.mock('./updateChecker.js', () => ({ recordUpdateResult: vi.fn(async () => {}), getCurrentVersion: vi.fn(async () => '0.0.0') }));

const traceDirectory = root => join(root, 'update-trace');

// Project the fixture supervisor's per-attempt trace onto allowlisted values:
// whether the update child closed, its exit status, signal and terminal record,
// and the typed code of a refusal thrown before or around the launch.
function projectUpdateChild(raw) {
  if (raw === null || raw === 'unreadable') return raw;
  let traced;
  try { traced = JSON.parse(raw); } catch { return 'unreadable'; }
  if (traced?.spawned !== true) return 'unreadable';
  if (!('code' in traced)) return { closed: false };
  return {
    closed: true,
    exitCode: Number.isInteger(traced.code) && traced.code >= 0 && traced.code <= 255 ? traced.code : null,
    signal: /^SIG[A-Z0-9]{1,16}$/.test(traced.signal ?? '') ? traced.signal : null,
    terminal: [true, false, 'missing', 'unreadable'].includes(traced.terminal) ? traced.terminal : null,
  };
}

async function supervisorTrace(root, attempt) {
  const read = name => readFile(join(traceDirectory(root), `${attempt}.${name}`), 'utf8')
    .catch(error => error.code === 'ENOENT' ? null : 'unreadable');
  const error = await read('supervisor-error');
  return {
    updateChild: projectUpdateChild(await read('update-child')),
    supervisorError: error === null || error === 'uncoded' || /^[A-Z][A-Z0-9_]{0,63}$/.test(error) ? error : 'unreadable',
  };
}

// Match the detached attempt by its PID. The automatic waiter has a separate
// control directory and can leave its own exit record while the manual run settles.
async function completionEvidence(root, admission, launch, outcome) {
  const completion = {
    success: outcome.success === true,
    uncertain: outcome.uncertain === true,
    failedStep: outcome.failedStep === 'starting' ? 'starting' : null,
    errorCode: ['UPDATE_INTERRUPTION_REQUIRED', 'MAINTENANCE_HELD'].includes(outcome.errorCode) ? outcome.errorCode : null,
  };
  const control = join(root, 'data', 'update-detached');
  const attempts = await readdir(control).catch(() => []);
  for (const attempt of attempts) {
    const directory = join(control, attempt);
    const pid = await readFile(join(directory, 'pid'), 'utf8').catch(() => '');
    if (!Number.isSafeInteger(launch.supervisorPid) || pid.trim() !== String(launch.supervisorPid)) continue;

    let admissionTerminal = null;
    try {
      const result = admission.deferredUpdate.get().result;
      if (result?.id === attempt) admissionTerminal = { success: result.success === true, interrupted: result.interrupted === true };
    } catch {
      admissionTerminal = 'unreadable';
    }
    // Completion can resolve from the journal before the launcher writes its exit.
    const supervisorExitStatus = await vi.waitFor(async () => {
      const exit = (await readFile(join(directory, 'exit'), 'utf8')).trim();
      if (!/^[0-9]{1,3}$/.test(exit) || Number(exit) > 255) throw new Error('No valid detached exit status');
      return Number(exit);
    }, { timeout: 10000 }).catch(() => null);
    return { completion, admissionTerminal, supervisorExitStatus, supervisorTrace: await supervisorTrace(root, attempt) };
  }
  return { completion, admissionTerminal: null, supervisorExitStatus: null, supervisorTrace: null };
}

describe.skipIf(process.platform === 'win32')('service launch through the real detached supervisor', () => {
  let root, admission, launchUpdate, completions;

  async function expectSuccessfulCompletion(launch) {
    const outcome = await launch.completion;
    const evidence = outcome.success === true ? undefined : await completionEvidence(root, admission, launch, outcome);
    expect(outcome.success, JSON.stringify(evidence)).toBe(true);
  }

  beforeEach(async () => {
    const fixtureRoot = createTempDataRoot('update-service-');
    root = fixtureRoot;
    completions = [];
    vi.resetModules();
    vi.doMock('../lib/paths.js', async original => makePathsProxy(await original(), {
      dataRoot: join(fixtureRoot, 'data'),
      extraOverrides: { root: fixtureRoot, installRoot: fixtureRoot },
    }));
    const { createMaintenanceAdmission } = await import('../lib/maintenanceAdmission.js');
    const { launchUpdate: launch } = await import('./updateExecutor.js');
    const fixtureAdmission = createMaintenanceAdmission(join(fixtureRoot, 'data'));
    const fixtureCompletions = completions;
    admission = fixtureAdmission;
    launchUpdate = async (tag, emit, options) => {
      const update = await launch(tag, emit, { admission: fixtureAdmission, monitorIntervalMs: 50, ...options });
      if (update.started) fixtureCompletions.push(update.completion);
      return update;
    };
    mkdirSync(traceDirectory(fixtureRoot));
    installUpdateTestSupervisor(root, { attemptTraceDir: traceDirectory(fixtureRoot) });
  });

  afterEach(async () => {
    const fixtureRoot = root;
    try {
      await Promise.all(completions);
      // The journal result can arrive before the detached launcher writes its exit file.
      const control = join(fixtureRoot, 'data', 'update-detached');
      const attempts = await readdir(control).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const launched = attempts.map(attempt => join(control, attempt)).filter(directory => existsSync(join(directory, 'pid')));
      await vi.waitFor(async () => {
        for (const directory of launched) {
          const exit = await stat(join(directory, 'exit')).catch(() => null);
          expect(exit?.size, 'Detached supervisor exit unavailable').toBeGreaterThan(0);
        }
      }, { timeout: 10000 });
    } finally {
      vi.doUnmock('../lib/paths.js');
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('lets the existing UI Command Runner request a detached manual update without granting interruption consent', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0' }));
    installAdmittedUpdateFixture(root, "writeFileSync('request-consent', process.env.PORTOS_UPDATE_INTERRUPT || '');");
    const launch = await requestManualUpdate({ args: ['--request'], root,
      launch: launchUpdate, emit: vi.fn() });
    await expectSuccessfulCompletion(launch);
    expect(await readFile(join(root, 'request-consent'), 'utf8')).toBe('');
  });
  it('continues a legacy browser confirmation through the real detached update with its prior acknowledgments and release', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0' }));
    const git = args => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git(['init', '--quiet']); git(['add', 'package.json']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture']);
    mkdirSync(join(root, 'client', 'dist'), { recursive: true });
    await writeFile(join(root, 'client', 'dist', 'index.html'), 'Old UI');
    installAdmittedUpdateFixture(root, "writeFileSync('browser-consent-applied', [process.env.PORTOS_FORCE_CLEAN_WORKSPACES, process.env.PORTOS_UPDATE_IMAGE_BACKUP_ACKNOWLEDGED, process.env.PORTOS_UPDATE_RELEASE_TAG].join('|'));");
    const request = async () => {
      const { id } = admission.deferredUpdate.request();
      await offerManualUpdateRecovery({ id, root, directory: admission.directory,
        env: { PORTOS_FORCE_CLEAN_WORKSPACES: 'client', PORTOS_UPDATE_IMAGE_BACKUP_ACKNOWLEDGED: '1', PORTOS_UPDATE_RELEASE_TAG: 'v1.0.0' } });
      admission.deferredUpdate.finish(id, false, { errorCode: 'UPDATE_INTERRUPTION_REQUIRED' });
      return id;
    };
    const old = await request();
    let newer;
    expect(admission.deferredUpdate.get().result.id).toBe(old);
    await expect(continueManualUpdateRecovery({ id: old, root, directory: admission.directory,
      launch: (...args) => { newer = admission.deferredUpdate.request(); return launchUpdate(...args); } })).rejects.toThrow('previous update');
    expect(admission.deferredUpdate.operation().id).toBe(newer.id);
    expect(existsSync(join(root, 'browser-consent-applied'))).toBe(false);
    admission.deferredUpdate.finish(newer.id, false);
    const id = await request();
    const continued = await continueManualUpdateRecovery({ id, root, directory: admission.directory, launch: launchUpdate });
    await expectSuccessfulCompletion(continued);
    expect(await readFile(join(root, 'browser-consent-applied'), 'utf8')).toBe('client|1|v1.0.0');
    expect(admission.deferredUpdate.operation()).toBeNull();
  });
  it('keeps a late manual-consent refusal typed through detached completion and allows explicit continuation', async () => {
    installAdmittedUpdateFixture(root, "writeFileSync('consent-applied', '');");
    const render = admission.admit('render:example', 'project-example');
    try {
      await writeFile(join(root, 'observed-running-work'), 'render');
      const initial = await launchUpdate('v0.0.0', vi.fn());
      expect(initial.started).toBe(true);
      const refusal = await initial.completion;
      expect(refusal).toMatchObject({ success: false, errorCode: 'UPDATE_INTERRUPTION_REQUIRED' });
      expect(await completionEvidence(root, admission, initial, refusal)).toEqual({
        completion: { success: false, uncertain: false, failedStep: 'starting', errorCode: 'UPDATE_INTERRUPTION_REQUIRED' },
        admissionTerminal: { success: false, interrupted: false },
        supervisorExitStatus: 1,
        supervisorTrace: { updateChild: null, supervisorError: 'UPDATE_INTERRUPTION_REQUIRED' },
      });
      expect(existsSync(join(root, 'consent-applied'))).toBe(false);
      expect(Object.keys(admission.deferredUpdate.get().result)).toHaveLength(4);
      const continued = await launchUpdate('v0.0.0', vi.fn(), { acknowledgeInterruption: true });
      expect(continued.started, JSON.stringify(continued.result)).toBe(true);
      await expectSuccessfulCompletion(continued);
      expect(existsSync(join(root, 'consent-applied'))).toBe(true);
    } finally { await render.finish(); }
  });
  it('replaces a prior waiting owner, refuses duplicate reuse, and waits for a racing render to save', async () => {
    installAdmittedUpdateFixture(root, "writeFileSync('applied', '');");
    const render = admission.admit('render:example', 'project-example');
    try {
      const previous = admission.deferredUpdate.request();
      const launch = await launchUpdate('v0.0.0', vi.fn(), { automatic: true });
      expect(launch.started).toBe(true);
      await vi.waitFor(() => expect(admission.deferredUpdate.operation()?.phase).toBe('waiting'), { timeout: 10000 });
      expect(admission.deferredUpdate.operation().id).not.toBe(previous.id);
      expect(() => admission.deferredUpdate.acquire(previous.id)).toThrow(/ownership changed/);
      expect(() => admission.deferredUpdate.finish(previous.id, false)).toThrow(/ownership changed/);
      const duplicate = await launchUpdate('v0.0.0', vi.fn(), { automatic: true });
      expect(duplicate.started).toBe(false);
      expect(existsSync(join(root, 'applied'))).toBe(false);
      await render.finish();
      await expectSuccessfulCompletion(launch);
      expect(existsSync(join(root, 'applied'))).toBe(true);
      expect(admission.held()).toBe(false);
    } finally { await render.finish(); }
  });

  it('replaces an observed automatic waiter without broadcasting its interruption as the manual update failure', async () => {
    installAdmittedUpdateFixture(root, "writeFileSync('manual-applied', '');");
    const render = admission.admit('render:example', 'project-example');
    const report = vi.fn();
    try {
      const automatic = await launchUpdate('v0.0.0', report, { automatic: true });
      expect(automatic.started, JSON.stringify(automatic.result)).toBe(true);
      await vi.waitFor(() => expect(admission.deferredUpdate.operation()?.phase).toBe('waiting'), { timeout: 10000 });
      const manual = await launchUpdate('v0.0.0', vi.fn(), { acknowledgeInterruption: true });
      expect(manual.started).toBe(true);
      const outcome = await automatic.completion;
      expect(outcome).toMatchObject({ success: false, superseded: true });
      await expectSuccessfulCompletion(manual);
      expect(report.mock.calls.some(([, status]) => status === 'error')).toBe(false);
      expect(existsSync(join(root, 'manual-applied'))).toBe(true);
    } finally { await render.finish(); }
  });

  describe('taking over a waiting Node.js update', () => {
    const agent = version => ({ file: '/example/pm2.plist', contents: `<string>${version}</string>` });
    const first = { pinned: '/example/v2/node', saved: '/example/v1/node', exported: '/example/v1/node', launchAgent: agent('v1') };
    const second = { pinned: '/example/v3/node', saved: first.pinned, exported: first.pinned, launchAgent: agent('v2') };

    // Launches `waiting`, then the manual update that replaces it, and returns both with the record its script received.
    async function takeOver(waiting, options, effect = '') {
      installAdmittedUpdateFixture(root, `writeFileSync('restore-record', process.env.PORTOS_UPDATE_NODE_RESTORE || 'none');${effect}`);
      const render = admission.admit('render:example', 'project-example');
      try {
        const replaced = await launchUpdate('v0.0.0', vi.fn(), { automatic: true, ...waiting });
        expect(replaced.started, JSON.stringify(replaced.result)).toBe(true);
        await vi.waitFor(() => expect(admission.deferredUpdate.operation()?.phase).toBe('waiting'), { timeout: 10000 });
        const manual = await launchUpdate('v0.0.0', vi.fn(), { acknowledgeInterruption: true, ...options });
        expect(manual.started, JSON.stringify(manual.result)).toBe(true);
        const outcome = await manual.completion;
        const record = await readFile(join(root, 'restore-record'), 'utf8');
        return { replaced: await replaced.completion, outcome, record: record === 'none' ? null : JSON.parse(record) };
      } finally { await render.finish(); }
    }

    it('hands its previous runtime to the manual update and leads to that update\'s failure', async () => {
      const { replaced, outcome, record } = await takeOver({ nodePinRestore: first }, {}, 'process.exit(19);');
      expect(record).toEqual(first);
      expect(outcome).toMatchObject({ success: false, failedStep: 'starting' });
      expect(replaced.superseded).toBe(true);
      await expect(replaced.replacement).resolves.toBe(outcome);
    });

    it('goes back to the runtime from before the first of two Node.js updates', async () => {
      const onNodePinInherited = vi.fn();
      const { replaced, record } = await takeOver({ nodePinRestore: first }, { nodePinRestore: second, onNodePinInherited });
      const inherited = { ...first, pinned: second.pinned };
      expect(record).toEqual(inherited);
      expect(onNodePinInherited).toHaveBeenCalledExactlyOnceWith(inherited);
      await expect(replaced.replacement).resolves.toMatchObject({ success: true });
    });

    it('changes nothing when the waiting update did not switch Node', async () => {
      const onNodePinInherited = vi.fn();
      expect((await takeOver({}, {})).record).toBeNull();
      expect((await takeOver({}, { nodePinRestore: second, onNodePinInherited })).record).toEqual(second);
      expect(onNodePinInherited).not.toHaveBeenCalled();
    });

    // As from the Command Runner, or from a server that restarted while the update waited: a module instance that
    // did not launch the waiting update. Nothing but that takeover restores `.env` here.
    describe('from another process', () => {
      const KEY = 'PORTOS_NODE_INTERPRETER';
      let previous, pinned, agentFile;

      const nodeBinary = version => {
        const binary = join(root, version, 'node');
        mkdirSync(dirname(binary));
        symlinkSync(process.execPath, binary);
        return binary;
      };
      const pin = async node => {
        await writeFile(join(root, '.env'), `PGMODE=docker\n${KEY}=${node}\n`);
        vi.stubEnv(KEY, node);
      };
      const savedPin = async () => (await readFile(join(root, '.env'), 'utf8')).split('\n').find(line => line.startsWith(KEY));

      beforeEach(async () => {
        [previous, pinned] = ['v1', 'v2'].map(nodeBinary);
        agentFile = join(root, 'pm2.plist');
        await writeFile(agentFile, 'v2');
        await pin(pinned);
      });
      afterEach(() => vi.unstubAllEnvs());

      const switched = saved => ({ pinned, saved, exported: saved, launchAgent: { file: agentFile, contents: 'v1' } });

      // What the script of an update launched by another process ran on, after it replaced `waiting`.
      async function takeOverElsewhere(waiting, options, beforeTakeover = () => {}) {
        installAdmittedUpdateFixture(root, `writeFileSync('ran-on', JSON.stringify({ pin: process.env.${KEY} ?? null,
          path: process.env.PATH, record: JSON.parse(process.env.PORTOS_UPDATE_NODE_RESTORE || 'null') }));`);
        const render = admission.admit('render:example', 'project-example');
        try {
          const replaced = await launchUpdate('v0.0.0', vi.fn(), { automatic: true, ...waiting });
          expect(replaced.started, JSON.stringify(replaced.result)).toBe(true);
          await vi.waitFor(() => expect(admission.deferredUpdate.operation()?.phase).toBe('waiting'), { timeout: 10000 });
          await beforeTakeover(join(root, 'data', 'update-detached', admission.deferredUpdate.operation().id));
          vi.resetModules();
          const { launchUpdate: launchElsewhere } = await import('./updateExecutor.js');
          const manual = await launchElsewhere('v0.0.0', vi.fn(), { admission, monitorIntervalMs: 50, acknowledgeInterruption: true, ...options });
          expect(manual.started, JSON.stringify(manual.result)).toBe(true);
          completions.push(manual.completion);
          await expectSuccessfulCompletion(manual);
          const { path, ...ran } = JSON.parse(await readFile(join(root, 'ran-on'), 'utf8'));
          return { ...ran, bin: path.split(delimiter)[0], saved: await savedPin() };
        } finally { await render.finish(); }
      }

      it('runs on the Node it puts back in .env', async () => {
        expect(await takeOverElsewhere({ nodePinRestore: switched(previous) })).toEqual({
          pin: previous, bin: dirname(previous), record: null, saved: `${KEY}=${previous}`,
        });
        expect(await readFile(agentFile, 'utf8')).toBe('v1');
      });

      it('runs without a pin when there was none before the Node.js update', async () => {
        const ran = await takeOverElsewhere({ nodePinRestore: switched(null) });
        expect(ran).toMatchObject({ pin: null, record: null, saved: `${KEY}=` });
        expect(ran.bin).not.toBe(dirname(pinned));
      });

      it.each([
        ['did not switch Node', undefined],
        ['left an unreadable record', control => writeFile(join(control, 'node-pin-restore.json'), '{')],
      ])('keeps the pin when the waiting update %s', async (_name, beforeTakeover) => {
        expect(await takeOverElsewhere({}, {}, beforeTakeover)).toEqual({
          pin: pinned, bin: dirname(pinned), record: null, saved: `${KEY}=${pinned}`,
        });
      });

      it('keeps a pin that was set while the update waited', async () => {
        const newer = nodeBinary('v3');
        expect(await takeOverElsewhere({ nodePinRestore: switched(previous) }, {}, () => pin(newer))).toEqual({
          pin: newer, bin: dirname(newer), record: null, saved: `${KEY}=${newer}`,
        });
        expect(await readFile(agentFile, 'utf8')).toBe('v2');
      });

      it('runs another Node.js update on its own Node, with the runtime from before the first to go back to', async () => {
        const newer = nodeBinary('v3');
        const own = { pinned: newer, saved: pinned, exported: pinned, launchAgent: { file: agentFile, contents: 'v2' } };
        const onNodePinInherited = vi.fn();
        const inherited = { ...switched(previous), pinned: newer };
        expect(await takeOverElsewhere({ nodePinRestore: switched(previous) }, { nodePinRestore: own, onNodePinInherited }, () => pin(newer))).toEqual({
          pin: newer, bin: dirname(newer), record: inherited, saved: `${KEY}=${newer}`,
        });
        expect(onNodePinInherited).toHaveBeenCalledExactlyOnceWith(inherited);
      });
    });
  });

  it('summarizes a failed detached manual update without including fixture output', async () => {
    installAdmittedUpdateFixture(root, "console.error('private fixture output'); process.exit(19);");
    const manual = await launchUpdate('v0.0.0', vi.fn());
    expect(manual.started).toBe(true);
    const outcome = await manual.completion;
    expect(await completionEvidence(root, admission, manual, outcome)).toEqual({
      completion: { success: false, uncertain: false, failedStep: 'starting', errorCode: null },
      admissionTerminal: { success: false, interrupted: false },
      supervisorExitStatus: 19,
      supervisorTrace: { updateChild: { closed: true, exitCode: 19, signal: null, terminal: 'missing' }, supervisorError: null },
    });
    expect(await completionEvidence(root, admission, { supervisorPid: null }, outcome)).toMatchObject({
      admissionTerminal: null,
      supervisorExitStatus: null,
      supervisorTrace: null,
    });
    const unrelatedAdmission = {
      deferredUpdate: { get: () => ({ result: { id: 'another-attempt', success: true } }) },
    };
    expect(await completionEvidence(root, unrelatedAdmission, manual, outcome)).toMatchObject({
      admissionTerminal: null,
      supervisorExitStatus: 19,
    });
  });
});
