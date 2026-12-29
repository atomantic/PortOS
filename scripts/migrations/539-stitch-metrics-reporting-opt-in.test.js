import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import migration from './539-stitch-metrics-reporting-opt-in.js';

describe('migration 539: explicit Stitch reporting opt-in', () => {
  let rootDir, path;
  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'stitch-migration-'));
    mkdirSync(join(rootDir, 'data'));
    path = join(rootDir, 'data', 'settings.json');
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));
  const write = data => writeFileSync(path, JSON.stringify(data));
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  it('does not touch fresh installs', async () => {
    await migration.up({ rootDir });
    expect(existsSync(path)).toBe(false);
    write({ theme: 'dark' });
    await migration.up({ rootDir });
    expect(read()).toEqual({ theme: 'dark' });
  });
  it.each([
    [true, 'target', undefined, true], [false, 'target', undefined, false],
    [undefined, 'target', undefined, false], [true, undefined, undefined, false],
    [true, 'bad/target', undefined, false], [true, 'target', false, false],
    [false, 'target', true, true],
  ])('preserves explicit prior consent only: %s %s %s', async (enabled, workspaceId, reportingEnabled, expected) => {
    const settings = { instanceFeatures: { 'stitch-loop': { enabled } }, portosMetricsStitch: { workspaceId, reportingEnabled, apiKey: 'fixture', contextId: 'context', lastSentAt: '2026-12-29T01:00:00Z' } };
    write(settings);
    const original = read();
    await migration.up({ rootDir });
    expect(read()).toEqual({ ...original, portosMetricsStitch: { ...original.portosMetricsStitch, reportingEnabled: expected } });
    await expect(migration.up({ rootDir })).resolves.toEqual({ migrated: false });
  });
});
