import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './475-equalize-cli-provider-timeouts.js';

describe('migration 475 — CLI/TUI provider timeouts', () => {
  let rootDir;
  let path;
  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'provider-timeouts-'));
    await mkdir(join(rootDir, 'data'));
    path = join(rootDir, 'data', 'providers.json');
  });
  afterEach(() => rm(rootDir, { recursive: true, force: true }));

  it('upgrades prior shipped timeouts and preserves customized values', async () => {
    await writeFile(path, JSON.stringify({ providers: {
      codex: { id: 'codex', type: 'cli', timeout: 300000 },
      'grok-tui': { id: 'grok-tui', type: 'tui', timeout: 600000 },
      'cursor-cli': { id: 'cursor-cli', type: 'cli', timeout: 240000 },
      'custom-cli': { id: 'custom-cli', type: 'cli', timeout: 600000 },
    } }));
    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, updated: 2 });
    const saved = JSON.parse(await readFile(path, 'utf8')).providers;
    expect(saved.codex.timeout).toBe(900000);
    expect(saved['grok-tui'].timeout).toBe(900000);
    expect(saved['cursor-cli'].timeout).toBe(240000);
    expect(saved['custom-cli'].timeout).toBe(600000);
    const before = await readFile(path, 'utf8');
    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, updated: 0 });
    expect(await readFile(path, 'utf8')).toBe(before);
  });
});
