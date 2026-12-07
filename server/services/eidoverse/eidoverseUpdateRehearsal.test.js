import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertEidoverseWorldUpdateReady } from './eidoverseWorldUpgradePreflight.js';
import { prepareEidoverseUpdateRehearsal } from './eidoverseUpdateRehearsal.js';
import { withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';
import { rehearseEidoverseLegacyWorld } from './eidoverseWorldScratchRehearsal.js';

vi.mock('./eidoverseUpgradeTarget.js', () => ({ withEidoverseUpgradeTarget: vi.fn() }));
vi.mock('./eidoverseWorldScratchRehearsal.js', async importOriginal => ({
  ...await importOriginal(), rehearseEidoverseLegacyWorld: vi.fn(),
}));

describe.skipIf(process.platform === 'win32')('selected legacy world update', () => {
  let repoPath, worldsRoot, world, stateFile, guard;
  const target = { commit: 'ab'.repeat(20) };
  const result = { status: 'rehearsed', entries: { old: 3, projected: 5, divergences: 0, unparsed: 0 }, unmappedOwners: 1, missingModelCount: 2 };
  beforeEach(async () => {
    repoPath = await realpath(await mkdtemp(join(tmpdir(), 'world-update-test-')));
    worldsRoot = join(repoPath, 'worlds');
    world = join(worldsRoot, 'garden');
    stateFile = join(repoPath, 'state.json');
    await mkdir(world, { recursive: true });
    await writeFile(stateFile, '{"world":"garden"}');
    await writeFile(join(world, 'log.jsonl'), 'fixture');
    const app = { repoPath };
    guard = () => assertEidoverseWorldUpdateReady(app, {
      stateFile, inheritedWorldDir: worldsRoot,
      prepareRehearsal: (selection, inspect) => prepareEidoverseUpdateRehearsal(app, selection, inspect, false),
    });
    withEidoverseUpgradeTarget.mockImplementation((_repo, run) => run(target));
    rehearseEidoverseLegacyWorld.mockResolvedValue(result);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await rm(repoPath, { recursive: true, force: true });
  });

  it('returns the exact target and ownership blocker while preserving the live bytes', async () => {
    const error = await guard().catch(error => error);
    expect(error).toMatchObject({ code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED', context: { worldUpgrade: { targetCommit: target.commit, reason: 'rehearsed' } } });
    expect(error.message).toContain('Owners without an account mapping in scratch: 1');
    expect(error.message).not.toContain(repoPath);
    expect(rehearseEidoverseLegacyWorld).toHaveBeenCalledWith({ target, world: 'garden', log: Buffer.from('fixture'), poses: undefined }, { assetApp: { repoPath } });
    expect(await readdir(world)).toEqual(['log.jsonl']);
    expect(await readFile(join(world, 'log.jsonl'), 'utf8')).toBe('fixture');
  });

  it.each(['source', 'selection', 'lock', 'poses'])('discards results when %s changes during reporting', async kind => {
    rehearseEidoverseLegacyWorld.mockImplementationOnce(async () => {
      if (kind === 'selection') await writeFile(stateFile, '{"world":"elsewhere"}');
      else await writeFile(join(world, { source: 'log.jsonl', lock: 'translation.lock', poses: 'poses.json' }[kind]), 'changed');
      return result;
    });
    await expect(guard()).rejects.toMatchObject({ context: { worldUpgrade: { reason: 'source-changed' } } });
  });

  it('carries the refused model and reason into the update error', async () => {
    rehearseEidoverseLegacyWorld.mockResolvedValueOnce({ status: 'unavailable', reason: 'asset-input', detail: 'Model "eidoverse/assets/models/big.glb" is over the limit.' });
    const error = await guard().catch(error => error);
    expect(error).toMatchObject({ context: { worldUpgrade: { reason: 'asset-input' } } });
    expect(error.message).toContain('A referenced original model is unsafe');
    expect(error.message).toContain('eidoverse/assets/models/big.glb');
  });

  it('does not stage any files when the system temporary directory points into the save', async () => {
    vi.stubEnv('TMPDIR', world);
    await expect(guard()).rejects.toMatchObject({ context: { worldUpgrade: { reason: 'unsafe-scratch' } } });
    expect(withEidoverseUpgradeTarget).not.toHaveBeenCalled();
    expect(await readdir(world)).toEqual(['log.jsonl']);
  });

  it('refuses linked pose input without sending its contents to the importer', async () => {
    await symlink(stateFile, join(world, 'poses.json'));
    await expect(guard()).rejects.toMatchObject({ context: { worldUpgrade: { reason: 'source-changed' } } });
    expect(rehearseEidoverseLegacyWorld).not.toHaveBeenCalled();
  });
});
