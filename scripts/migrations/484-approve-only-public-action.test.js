import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import migration, { migrateApprovalGates } from './484-approve-only-public-action.js';

const OLD_CONFIDENCE = { enabled: true, highThreshold: 80, lowThreshold: 50, minSamples: 5 };
const OLD_KINDS = ['content', 'publish', 'federation', 'external-pr'];
const NEW_KINDS = ['content', 'outbound-message', 'publish'];

describe('migration 484: approve only public action', () => {
  let rootDir;
  let configPath;
  let log;

  const writeConfig = (config) => writeFile(configPath, JSON.stringify(config));
  const readConfig = async () => JSON.parse(await readFile(configPath, 'utf8'));

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'migration-484-'));
    configPath = join(rootDir, 'data/cos/config.json');
    await mkdir(join(rootDir, 'data/cos'), { recursive: true });
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    log.mockRestore();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('moves untouched defaults to the new ones, keeps every other setting, and is idempotent', async () => {
    const config = {
      maxConcurrentAgents: 4,
      confidenceAutoApproval: { ...OLD_CONFIDENCE },
      // Stored in another order: the list is a set.
      safetyKindApproval: { enabled: true, alwaysApproveKinds: ['federation', 'external-pr', 'content', 'publish'] },
    };
    await writeConfig(config);

    expect(await migration.up({ rootDir })).toEqual({ updated: 2 });
    const migrated = await readConfig();
    expect(migrated).toEqual({
      maxConcurrentAgents: 4,
      confidenceAutoApproval: { ...OLD_CONFIDENCE, enabled: false },
      safetyKindApproval: { enabled: true, alwaysApproveKinds: NEW_KINDS },
    });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('held kinds federation, external-pr, content, publish → content, outbound-message, publish'),
      expect.stringContaining('confidence gate default on → off'),
    ]);

    const before = (await stat(configPath)).mtimeMs;
    log.mockClear();
    expect(await migration.up({ rootDir })).toEqual({ updated: 0, reason: 'already-applied' });
    expect((await stat(configPath)).mtimeMs).toBe(before);
    expect(await readConfig()).toEqual(migrated);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ['a curated list without publish', { safetyKindApproval: { enabled: true, alwaysApproveKinds: ['content'] } }],
    ['an empty list', { safetyKindApproval: { enabled: true, alwaysApproveKinds: [] } }],
    ['a list already on the new kinds', { safetyKindApproval: { enabled: true, alwaysApproveKinds: ['publish', 'outbound-message', 'federation'] } }],
    ['a gate with no stored list', { safetyKindApproval: { enabled: false } }],
    ['raised thresholds', { confidenceAutoApproval: { ...OLD_CONFIDENCE, highThreshold: 90 } }],
    ['a gate the operator turned off', { confidenceAutoApproval: { ...OLD_CONFIDENCE, enabled: false } }],
    ['a default object with an extra key', { confidenceAutoApproval: { ...OLD_CONFIDENCE, note: 'kept' } }],
    ['no gate settings at all', { maxConcurrentAgents: 2 }],
  ])('leaves %s untouched', async (_label, config) => {
    await writeConfig(config);
    const before = (await stat(configPath)).mtimeMs;

    expect(await migration.up({ rootDir })).toEqual({ updated: 0, reason: 'already-applied' });
    expect(await readConfig()).toEqual(config);
    expect((await stat(configPath)).mtimeMs).toBe(before);
    expect(log).not.toHaveBeenCalled();
  });

  it('migrates the kind list while the gate itself is disabled, without enabling it', async () => {
    await writeConfig({ safetyKindApproval: { enabled: false, alwaysApproveKinds: OLD_KINDS } });
    await migration.up({ rootDir });
    expect(await readConfig()).toEqual({ safetyKindApproval: { enabled: false, alwaysApproveKinds: NEW_KINDS } });
  });

  it('keeps outbound sends held on a curated list that held the old publish kind', async () => {
    await writeConfig({ safetyKindApproval: { enabled: true, alwaysApproveKinds: ['publish', 'federation'] } });
    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    expect(await readConfig()).toEqual({
      safetyKindApproval: { enabled: true, alwaysApproveKinds: ['publish', 'federation', 'outbound-message'] },
    });
  });

  it('pins a hand-edited confidence object with no enabled flag to on, as the old reader treated it', async () => {
    await writeConfig({ confidenceAutoApproval: { lowThreshold: 70 } });
    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    expect(await readConfig()).toEqual({ confidenceAutoApproval: { lowThreshold: 70, enabled: true } });
    expect(await migration.up({ rootDir })).toEqual({ updated: 0, reason: 'already-applied' });
  });

  it.each([
    ['is absent', null],
    ['is not valid JSON', '{ not json'],
    ['is not an object', '[]'],
  ])('does nothing when the config file %s', async (_label, raw) => {
    if (raw !== null) await writeFile(configPath, raw);
    expect(await migration.up({ rootDir })).toEqual({ updated: 0, reason: 'no-config' });
    if (raw !== null) expect(await readFile(configPath, 'utf8')).toBe(raw);
  });

  it('does not mutate its input', () => {
    const config = { confidenceAutoApproval: { ...OLD_CONFIDENCE }, safetyKindApproval: { alwaysApproveKinds: [...OLD_KINDS] } };
    const snapshot = structuredClone(config);
    migrateApprovalGates(config);
    expect(config).toEqual(snapshot);
  });
});
