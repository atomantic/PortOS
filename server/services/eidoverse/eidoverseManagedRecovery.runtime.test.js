// test-memo: never — opt-in runtime test downloads a public Worlds commit over the network.
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, realpath, readFile, writeFile, readdir, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from '../../lib/childProcess.js';
import { assertEidoverseWorldUpdateReady, inspectEidoverseWorldSaves } from './eidoverseWorldUpgradePreflight.js';
import { prepareEidoverseUpdateRehearsal } from './eidoverseUpdateRehearsal.js';
import { applyEidoverseManagedRecovery } from './eidoverseManagedRecovery.js';
import { MANAGED_RECOVERY_COMMIT } from './eidoverseUpgradeTarget.js';
import { updatePinnedEidoverseCheckout } from './eidoversePinnedCheckout.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';

// Explicit opt-in: downloads the exact public Worlds commit into a private
// temporary repository. Never point this test at the managed runtime.
it.skipIf(process.platform !== 'darwin' || process.env.PORTOS_TEST_EIDOVERSE_MANAGED_RECOVERY !== '1')(
  'runs the pinned recovery CLI against disposable macOS saves',
  async () => {
    const fixtureRoot = await realpath(await mkdtemp(join(tmpdir(), 'portos-recovery-real-')));
    const repoPath = join(fixtureRoot, 'worlds-repo'), library = join(fixtureRoot, 'video');
    const worldsRoot = join(fixtureRoot, 'data'), world = join(worldsRoot, 'old-garden');
    const stateFile = join(fixtureRoot, 'portos-world.json'), backup = join(fixtureRoot, 'backup'), sessions = join(fixtureRoot, 'sessions');
    const session = '1'.repeat(64), owner = 'human:legacy:ann';
    const orig = (bound) => [{ actor: 'world', verb: 'grant', args: { id: 'Ann', role: 'owner', ...(bound && { sub: owner }) } },
      { actor: 'Ann', verb: 'say', args: { text: 'Scratch data only.' } }].map((row, seq) => JSON.stringify({ seq, ts: 1790000000000 + seq, ...row })).join('\n') + '\n';
    const file = join(world, 'log.jsonl');
    const app = { repoPath, companionRepoPaths: [library], startCommands: ['bun --env-file=.fixture-env server/server.ts'] };
    function git(...args) {
      const r = spawnSync('git', args, { cwd: repoPath, env: withSpawnCwdEnv(process.env, repoPath), encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    try {
      await Promise.all([mkdir(repoPath), mkdir(world, { recursive: true }), mkdir(library), mkdir(backup, { mode: 0o700 })]);
      git('init', '-q');
      git('remote', 'add', 'origin', 'https://github.com/atomantic/eidoverse-worlds');
      git('fetch', '-q', '--depth=2', 'origin', MANAGED_RECOVERY_COMMIT);
      git('checkout', '-qb', 'portos', `${MANAGED_RECOVERY_COMMIT}^`);
      git('config', 'portos.runtimeBranch', 'portos');
      await writeFile(join(repoPath, '.git', 'info', 'exclude'), '.fixture-env\n');
      await writeFile(join(repoPath, '.fixture-env'), `WORLDS_DIR=${worldsRoot}\nEIDOVERSE_DIR=${library}\nSESSIONS_PATH=${sessions}\n`);
      await writeFile(stateFile, '{"world":"old-garden"}');
      await writeFile(sessions, JSON.stringify({ [session]: { sub: owner, name: 'Ann', exp: Date.now() + 600000, scopes: ['worlds:join'] } }), { mode: 0o600 });
      const prepare = () => assertEidoverseWorldUpdateReady(app, { stateFile, inheritedWorldDir: worldsRoot,
        prepareRehearsal: (selection, inspect) => prepareEidoverseUpdateRehearsal(app, selection, inspect, false, { recover: true, session }) });
      await writeFile(file, orig(false));
      await assert.rejects(prepare(), /no account binding/);
      assert.equal(await readFile(file, 'utf8'), orig(false));
      await writeFile(file, orig(true));
      const { managedRecovery } = await prepare();
      assert.equal(managedRecovery.commit, MANAGED_RECOVERY_COMMIT);
      await updatePinnedEidoverseCheckout(repoPath, { branch: 'portos', commit: managedRecovery.commit });
      let stopped = false;
      await applyEidoverseManagedRecovery(app, managedRecovery, async () => { stopped = true; return true; }, {
        inspect: app => inspectEidoverseWorldSaves(app, { stateFile, inheritedWorldDir: worldsRoot }),
        backupDirectory: async () => backup, readSelection: async () => 'old-garden',
      });
      assert.ok(stopped);
      assert.deepEqual(await assertEidoverseWorldUpdateReady(app, { stateFile, inheritedWorldDir: worldsRoot }), { inactiveWarning: null });
      assert.equal(await readFile(join(world, 'log.original.jsonl'), 'utf8'), orig(true));
      const [retained] = await readdir(backup);
      assert.equal(await readFile(join(backup, retained, 'log.jsonl'), 'utf8'), orig(true));
      assert.equal((await lstat(backup)).mode & 0o077, 0);
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  },
  150_000,
);
