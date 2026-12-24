import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './502-seed-creative-in-progress-widget.js';

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

describe('migration 502 — seed creative in progress widget', () => {
  let rootDir;
  let layoutsPath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-502-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    layoutsPath = join(rootDir, 'data', 'dashboard-layouts.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('does nothing on a fresh install with no persisted layouts', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'no-state' });
  });

  it('appends the widget to Everything, adds Studio and leaves custom layouts alone', async () => {
    writeJson(layoutsPath, {
      activeLayoutId: 'default',
      layouts: [
        {
          id: 'default', name: 'Everything', builtIn: true,
          widgets: ['quick-brain', 'apps'],
          grid: [
            { id: 'quick-brain', x: 0, w: 3, order: 0, h: 2 },
            { id: 'apps', x: 0, w: 12, order: 1, h: 8 },
          ],
        },
        { id: 'custom', name: 'Mine', builtIn: false, widgets: ['quick-brain'], grid: [{ id: 'quick-brain', x: 0, w: 12, order: 0, h: 2 }] },
      ],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 2 });
    const after = readJson(layoutsPath);
    const everything = after.layouts.find((l) => l.id === 'default');
    expect(everything.widgets).toEqual(['quick-brain', 'apps', 'creative-in-progress']);
    expect(everything.grid.at(-1)).toMatchObject({ id: 'creative-in-progress', order: 2 });
    expect(after.layouts.find((l) => l.id === 'custom').widgets).toEqual(['quick-brain']);
    const studio = after.layouts.find((l) => l.id === 'studio');
    expect(studio.widgets).toContain('creative-in-progress');
    expect(studio.widgets).toContain('open-threads');
  });

  it('is idempotent', async () => {
    writeJson(layoutsPath, { activeLayoutId: 'default', layouts: [{ id: 'default', name: 'Everything', builtIn: true, widgets: ['apps'], grid: [] }] });
    await migration.up({ rootDir });
    const first = readFileSync(layoutsPath, 'utf8');
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'already-applied' });
    expect(readFileSync(layoutsPath, 'utf8')).toBe(first);
  });
});
