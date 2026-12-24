import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './519-retire-daily-driver-widget.js';

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

describe('migration 519 — retire the Daily Driver dashboard widget', () => {
  let rootDir;
  let layoutsPath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-519-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    layoutsPath = join(rootDir, 'data', 'dashboard-layouts.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('replaces the widget in place with daily-actions when that card is absent', async () => {
    writeJson(layoutsPath, {
      activeLayoutId: 'morning-review',
      layouts: [{
        id: 'morning-review',
        widgets: ['review-hub', 'daily-driver', 'today-agenda'],
        grid: [
          { id: 'review-hub', x: 0, w: 4, order: 0, h: 4 },
          { id: 'daily-driver', x: 0, w: 12, order: 1, h: 6 },
          { id: 'today-agenda', x: 0, w: 4, order: 2, h: 4 },
        ],
      }],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    const after = readJson(layoutsPath);
    expect(after.layouts[0].widgets).toEqual(['review-hub', 'daily-actions', 'today-agenda']);
    expect(after.layouts[0].grid).toEqual([
      { id: 'review-hub', x: 0, w: 4, order: 0, h: 4 },
      { id: 'daily-actions', x: 0, w: 12, order: 1, h: 6 },
      { id: 'today-agenda', x: 0, w: 4, order: 2, h: 4 },
    ]);
  });

  it('drops the widget and closes the order gap when daily-actions is already present', async () => {
    writeJson(layoutsPath, {
      activeLayoutId: 'custom',
      layouts: [{
        id: 'custom',
        widgets: ['daily-actions', 'daily-driver', 'daily-post'],
        grid: [
          { id: 'daily-actions', x: 0, w: 12, order: 0, h: 4 },
          { id: 'daily-driver', x: 0, w: 12, order: 1, h: 6 },
          { id: 'daily-post', x: 0, w: 3, order: 2, h: 3 },
        ],
      }],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    const after = readJson(layoutsPath);
    expect(after.layouts[0].widgets).toEqual(['daily-actions', 'daily-post']);
    expect(after.layouts[0].grid).toEqual([
      { id: 'daily-actions', x: 0, w: 12, order: 0, h: 4 },
      { id: 'daily-post', x: 0, w: 3, order: 1, h: 3 },
    ]);
  });

  it('drops the widget without adding a second daily card when the saved Actions card already covers it', async () => {
    // The first-read Morning Review defaults save `actions` (not `daily-actions`) beside the Daily Driver.
    writeJson(layoutsPath, {
      layouts: [{
        id: 'morning-review',
        widgets: ['actions', 'upcoming-tasks', 'daily-driver', 'today-agenda'],
        grid: [
          { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
          { id: 'upcoming-tasks', x: 0, w: 5, order: 1, h: 8 },
          { id: 'daily-driver', x: 0, w: 12, order: 2, h: 6 },
          { id: 'today-agenda', x: 0, w: 4, order: 3, h: 4 },
        ],
      }],
    });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    const after = readJson(layoutsPath).layouts[0];
    expect(after.widgets).toEqual(['actions', 'upcoming-tasks', 'today-agenda']);
    expect(after.grid).toEqual([
      { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
      { id: 'upcoming-tasks', x: 0, w: 5, order: 1, h: 8 },
      { id: 'today-agenda', x: 0, w: 4, order: 2, h: 4 },
    ]);
  });

  it('is idempotent: a second run leaves the replaced layout unchanged', async () => {
    writeJson(layoutsPath, {
      layouts: [{ id: 'default', widgets: ['daily-driver'], grid: [{ id: 'daily-driver', x: 0, w: 12, order: 0, h: 6 }] }],
    });

    await migration.up({ rootDir });
    const afterFirst = readFileSync(layoutsPath, 'utf8');
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'already-applied' });
    expect(readFileSync(layoutsPath, 'utf8')).toBe(afterFirst);
    expect(readJson(layoutsPath).layouts[0].grid).toEqual([{ id: 'daily-actions', x: 0, w: 12, order: 0, h: 6 }]);
  });

  it('handles a widgets-only layout with no grid array', async () => {
    writeJson(layoutsPath, { layouts: [{ id: 'bare', widgets: ['daily-driver', 'daily-post'] }] });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
    expect(readJson(layoutsPath).layouts[0]).toEqual({ id: 'bare', widgets: ['daily-actions', 'daily-post'] });
  });

  it('leaves layouts that never named the widget untouched', async () => {
    writeJson(layoutsPath, { layouts: [{ id: 'default', widgets: ['daily-post'], grid: [{ id: 'daily-post', x: 0, w: 3, order: 0, h: 3 }] }] });

    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'already-applied' });
  });

  it('is safe on a fresh install with no persisted layouts', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'no-state' });
  });
});
