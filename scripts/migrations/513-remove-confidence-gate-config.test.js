import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cosConfigSchema } from '../../server/lib/cos/cosConfigValidation.js';
import migration from './513-remove-confidence-gate-config.js';

describe('migration 513: remove the CoS confidence gate settings', () => {
  let rootDir;
  const configPath = () => join(rootDir, 'data', 'cos', 'config.json');
  const read = () => JSON.parse(readFileSync(configPath(), 'utf8'));
  const gate = { enabled: true, highThreshold: 80, lowThreshold: 50, minSamples: 5 };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-513-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('removes the block and keeps the other gates, which the schema still accepts', async () => {
    const safetyKindApproval = { enabled: true, alwaysApproveKinds: ['content'] };
    writeFileSync(configPath(), JSON.stringify({ confidenceAutoApproval: gate, safetyKindApproval }));
    expect(cosConfigSchema.safeParse(read()).success).toBe(false);

    expect(await migration.up({ rootDir })).toEqual({ updated: true });

    expect(read()).toEqual({ safetyKindApproval });
    expect(cosConfigSchema.safeParse(read()).success).toBe(true);
  });

  it('writes nothing when the block is already gone', async () => {
    writeFileSync(configPath(), JSON.stringify({ confidenceAutoApproval: gate }));
    await migration.up({ rootDir });
    const before = statSync(configPath()).mtimeMs;

    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    expect(statSync(configPath()).mtimeMs).toBe(before);
  });

  it('tolerates a fresh install and a malformed file', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    writeFileSync(configPath(), '{ not json');
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
  });
});
