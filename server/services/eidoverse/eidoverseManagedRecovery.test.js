import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { MANAGED_RECOVERY_COMMIT, withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';
import { applyEidoverseManagedRecovery, prepareManagedRecovery } from './eidoverseManagedRecovery.js';
import { assertEidoverseWorldUpdateReady } from './eidoverseWorldUpgradePreflight.js';

vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: vi.fn() }));
vi.mock('./eidoverseUpgradeTarget.js', async original => ({ ...await original(), withEidoverseUpgradeTarget: vi.fn() }));

describe.skipIf(process.platform === 'win32')('managed Eidoverse recovery', () => {
  const session = '4'.repeat(64);
  const approval = '5'.repeat(64);
  const data = 'synthetic legacy log\n';
  const digest = createHash('sha256').update(data).digest('hex');
  const evidence = {
    status: 'rehearsed', entries: { unparsed: 0, divergences: 0 },
    missingModelCount: 0, originalModels: { requested: 0, verified: 0 },
    source: { size: Buffer.byteLength(data), sha256: digest },
  };
  const source = { ...evidence.source, file: 'log.jsonl', unparsedLines: 0, poses: null };
  const output = (status, fields = {}, code = 0) => ({
    code, success: code === 0, stdout: `managed-recovery-json ${JSON.stringify({ v: 1, status, ...fields })}\n`, stderr: '',
  });
  const revision = `git:sha1:${MANAGED_RECOVERY_COMMIT}`;
  let base, app, run, world, stateFile, target, stopWriter, backups;
  let respondApply, respondReview, readSelection;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'portos-managed-world-test-')));
    const repoPath = join(base, 'repo');
    app = { repoPath, companionRepoPaths: [join(base, 'eidoverse-video')] };
    target = { commit: MANAGED_RECOVERY_COMMIT, branch: 'portos', checkout: join(base, 'stage', 'checkout'), git: '/usr/bin/git', bun: '/tools/bun' };
    const worldsRoot = join(repoPath, 'worlds');
    world = join(worldsRoot, 'garden');
    backups = join(base, 'updates');
    stateFile = join(base, 'portos-world.json');
    await Promise.all([mkdir(world, { recursive: true }), mkdir(backups), writeFile(stateFile, '{"world":"garden"}')]);
    await writeFile(join(world, 'log.jsonl'), data);
    const backupDirectory = async () => backups;
    const inspect = async () => ({ rehearsal: { status: 'legacy-candidate', world: 'garden', worldsRoot } });
    stopWriter = vi.fn(async () => true);
    readSelection = vi.fn(async () => 'garden');
    const prepare = async () => assertEidoverseWorldUpdateReady(app, {
      stateFile, inheritedWorldDir: worldsRoot,
      prepareRehearsal: selection => prepareManagedRecovery(app, selection, target, evidence, session),
    });
    run = async () => {
      const { managedRecovery } = await prepare();
      await applyEidoverseManagedRecovery(app, managedRecovery, stopWriter, { inspect, backupDirectory, readSelection });
    };
    withEidoverseUpgradeTarget.mockImplementation(async (_path, fn, options) => {
      expect(options).toEqual({ expectedCommit: MANAGED_RECOVERY_COMMIT });
      return fn(target);
    });
    respondReview = () => output('reviewed', {
      world: 'garden', target: revision, approval, source, report: { founderKey: null, models: { hashed: 0, unhashed: [] } },
    });
    respondApply = async () => {
      const backup = join(backups, 'garden');
      await mkdir(backup);
      await writeFile(join(backup, 'log.jsonl'), data);
      await writeFile(join(world, 'world.jsonl'), '{"kind":"genesis","body":{"dialect":"eidoverse-log","v":4}}\n');
      await rm(join(world, 'log.jsonl'));
      return output('applied', { world: 'garden', target: revision, source, replay: { role: 'owner', ownerCount: 1 }, backup });
    };
    bufferedSpawn.mockImplementation(async (_cmd, args, options) => {
      expect(args.join(' ')).not.toContain(session);
      expect(options.env).not.toHaveProperty('PORTOS_API_TOKEN');
      expect(options.env).not.toHaveProperty('PORTOS_EIDOVERSE_AGENT_TOKEN');
      const operation = args[4];
      if (operation === 'describe') return output('available', {
        review: 'existing-world-owner', apply: 'exclusive-local-root', verification: 'eager-replay', credentials: 'stdin',
      });
      if (operation === 'review') {
        expect(JSON.parse(options.stdin)).toEqual({ session });
        return respondReview();
      }
      expect(operation).toBe('apply');
      expect(stopWriter).toHaveBeenCalledOnce();
      expect(JSON.parse(options.stdin)).toEqual({ session, approved: approval });
      return respondApply();
    });
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await rm(base, { recursive: true, force: true });
  });

  it('accepts only a verified receipt, with a matching backup, after the writer stops', async () => {
    await run();
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).resolves.toEqual({ inactiveWarning: null });
  });

  it('refuses a name-only owner without stopping the running world', async () => {
    respondReview = () => output('refused', { reason: 'An existing owner has no verified account binding' }, 1);
    await expect(run()).rejects.toThrow('no account binding');
    expect(stopWriter).not.toHaveBeenCalled();
    expect((await lstat(join(world, 'log.jsonl'))).isFile()).toBe(true);
  });

  it('does not apply if it cannot prove the managed writer stopped', async () => {
    stopWriter.mockResolvedValue(false);
    await expect(run()).rejects.toThrow('Could not confirm');
    expect(bufferedSpawn).toHaveBeenCalledTimes(2);
  });

  it('does not convert a previously selected world after the active selection changes', async () => {
    readSelection.mockResolvedValue('other-world');
    await expect(run()).rejects.toThrow('No verified conversion');
    expect(bufferedSpawn).toHaveBeenCalledTimes(2);
  });

  it('holds an apparently current world if the apply process failed to return a trusted receipt', async () => {
    const partial = respondApply;
    respondApply = async () => {
      await partial();
      return { code: -1, timedOut: true, stdout: '', stderr: session };
    };
    await expect(run()).rejects.toThrow('did not verify completion');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toThrow('did not verify completion');
  });

  it('clears only the PortOS hold when the converter verifies rollback and the original hash matches', async () => {
    respondApply = () => output('rolled-back', { world: 'garden' }, 1);
    await expect(run()).rejects.toThrow('No verified conversion');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toThrow('legacy log.jsonl');
  });
});
