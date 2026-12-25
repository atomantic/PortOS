import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './536-seed-daily-post-primary-layouts.js';

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

describe('migration 536 — seed daily-post into primary built-in layouts', () => {
  let rootDir;
  let layoutsPath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-536-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    layoutsPath = join(rootDir, 'data', 'dashboard-layouts.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('adds daily-post above the fold to daily-focus, morning-review, and default without touching custom layouts', async () => {
    const customLayout = {
      id: 'my-custom',
      name: 'My Custom',
      builtIn: false,
      widgets: ['actions', 'cos'],
      grid: [
        { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
        { id: 'cos', x: 0, w: 6, order: 1, h: 5 },
      ],
    };
    const opsLayout = {
      id: 'ops',
      name: 'Ops',
      builtIn: true,
      widgets: ['system-health'],
      grid: [{ id: 'system-health', x: 0, w: 6, order: 0, h: 5 }],
    };
    writeJson(layoutsPath, {
      activeLayoutId: 'daily-focus',
      layouts: [
        {
          id: 'daily-focus',
          name: 'Daily Focus',
          builtIn: true,
          widgets: ['actions', 'quick-brain', 'upcoming-tasks'],
          grid: [
            { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
            { id: 'quick-brain', x: 0, w: 6, order: 1, h: 3 },
            { id: 'upcoming-tasks', x: 6, w: 6, order: 2, h: 5 },
          ],
        },
        {
          id: 'morning-review',
          name: 'Morning Review',
          builtIn: true,
          widgets: ['actions', 'upcoming-tasks', 'goal-progress'],
          grid: [
            { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
            { id: 'upcoming-tasks', x: 4, w: 5, order: 1, h: 8 },
            { id: 'goal-progress', x: 9, w: 3, order: 2, h: 4 },
          ],
        },
        {
          id: 'default',
          name: 'Everything',
          builtIn: true,
          widgets: ['creative-in-progress', 'actions', 'quick-brain'],
          grid: [
            { id: 'creative-in-progress', x: 0, w: 12, order: 0, h: 9 },
            { id: 'actions', x: 0, w: 12, order: 1, h: 4 },
            { id: 'quick-brain', x: 0, w: 3, order: 2, h: 2 },
          ],
        },
        opsLayout,
        customLayout,
      ],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 3 });

    const after = readJson(layoutsPath);
    const byId = (id) => after.layouts.find((layout) => layout.id === id);

    expect(byId('daily-focus').widgets).toEqual(['actions', 'daily-post', 'quick-brain', 'upcoming-tasks']);
    expect(byId('daily-focus').grid).toEqual([
      { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
      { id: 'daily-post', x: 0, w: 6, order: 1, h: 3 },
      { id: 'quick-brain', x: 0, w: 6, order: 2, h: 3 },
      { id: 'upcoming-tasks', x: 6, w: 6, order: 3, h: 5 },
    ]);

    expect(byId('morning-review').widgets).toEqual(['actions', 'daily-post', 'upcoming-tasks', 'goal-progress']);
    expect(byId('morning-review').grid).toEqual([
      { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
      { id: 'daily-post', x: 0, w: 4, order: 1, h: 3 },
      { id: 'upcoming-tasks', x: 4, w: 5, order: 2, h: 8 },
      { id: 'goal-progress', x: 9, w: 3, order: 3, h: 4 },
    ]);

    expect(byId('default').widgets).toEqual(['creative-in-progress', 'actions', 'daily-post', 'quick-brain']);
    expect(byId('default').grid).toEqual([
      { id: 'creative-in-progress', x: 0, w: 12, order: 0, h: 9 },
      { id: 'actions', x: 0, w: 12, order: 1, h: 4 },
      { id: 'daily-post', x: 0, w: 3, order: 2, h: 3 },
      { id: 'quick-brain', x: 0, w: 3, order: 3, h: 2 },
    ]);

    expect(byId('ops')).toEqual(opsLayout);
    expect(byId('my-custom')).toEqual(customLayout);
  });

  it('is idempotent: a second run is a no-op and does not rewrite the file', async () => {
    writeJson(layoutsPath, {
      activeLayoutId: 'daily-focus',
      layouts: [
        {
          id: 'daily-focus',
          name: 'Daily Focus',
          builtIn: true,
          widgets: ['actions', 'quick-brain'],
          grid: [
            { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
            { id: 'quick-brain', x: 0, w: 6, order: 1, h: 3 },
          ],
        },
      ],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    const afterFirst = readFileSync(layoutsPath, 'utf8');

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'already-applied' });
    expect(readFileSync(layoutsPath, 'utf8')).toBe(afterFirst);
  });

  it('heals a targeted layout where daily-post is in widgets but missing from grid', async () => {
    writeJson(layoutsPath, {
      layouts: [
        {
          id: 'morning-review',
          name: 'Morning Review',
          builtIn: true,
          widgets: ['actions', 'daily-post', 'upcoming-tasks'],
          grid: [
            { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
            { id: 'upcoming-tasks', x: 4, w: 5, order: 1, h: 8 },
          ],
        },
      ],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    const after = readJson(layoutsPath).layouts[0];
    expect(after.widgets).toEqual(['actions', 'daily-post', 'upcoming-tasks']);
    expect(after.grid).toEqual([
      { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
      { id: 'daily-post', x: 0, w: 4, order: 1, h: 3 },
      { id: 'upcoming-tasks', x: 4, w: 5, order: 2, h: 8 },
    ]);
  });

  it('handles widgets-only layouts without synthesizing a partial grid', async () => {
    writeJson(layoutsPath, {
      layouts: [{ id: 'daily-focus', widgets: ['actions', 'cos'] }],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    expect(readJson(layoutsPath).layouts[0]).toEqual({
      id: 'daily-focus',
      widgets: ['actions', 'daily-post', 'cos'],
    });
  });

  it('is safe on a fresh install with no persisted layouts', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'no-state' });
  });
});
