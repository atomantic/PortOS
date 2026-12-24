import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './520-resolve-mind-research-notifications.js';

let rootDir;
let path;
beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'migration-520-'));
  mkdirSync(join(rootDir, 'data'));
  path = join(rootDir, 'data', 'notifications.json');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(rootDir, { recursive: true, force: true });
});

it('resolves the open Mind draft notifications once and leaves every other record as it was', async () => {
  const draft = { id: 'n-1', type: 'mind_research_ready', title: 'Ready', read: false, metadata: { renderId: 'image:a.png' } };
  const rated = { ...draft, id: 'n-2', read: true, actionCompleted: true };
  const proposal = { id: 'n-3', type: 'mind_render_proposal', read: false };
  writeFileSync(path, JSON.stringify({ version: 1, notifications: [draft, rated, null, proposal] }));

  await migration.up({ rootDir });
  const saved = readFileSync(path, 'utf8');
  expect(JSON.parse(saved)).toEqual({ version: 1, notifications: [{ ...draft, read: true, actionCompleted: true }, rated, null, proposal] });

  await migration.up({ rootDir });
  expect(readFileSync(path, 'utf8')).toBe(saved);
});

it('writes nothing on a fresh install or over a damaged file', async () => {
  await migration.up({ rootDir });
  expect(existsSync(path)).toBe(false);
  for (const damaged of ['{"notifications": [', '[]', '{"notifications": {}}']) {
    writeFileSync(path, damaged);
    await migration.up({ rootDir });
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  }
});
