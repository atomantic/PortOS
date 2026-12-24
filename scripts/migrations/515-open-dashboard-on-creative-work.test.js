import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './515-open-dashboard-on-creative-work.js';

const CREATIVE = 'creative-in-progress';
const everything = (over = {}) => ({
  id: 'default', name: 'Everything', builtIn: true,
  widgets: ['daily-actions', 'quick-task', 'apps', CREATIVE],
  grid: [
    { id: 'daily-actions', x: 0, w: 12, order: 0, h: 2 },
    { id: 'quick-task', x: 0, w: 5, order: 1, h: 9 },
    { id: 'apps', x: 0, w: 8, order: 2, h: 10, fixedH: true },
    { id: CREATIVE, x: 0, w: 6, order: 3, h: 5 },
  ],
  ...over,
});
const studio = (grid) => ({ id: 'studio', name: 'Studio', builtIn: true, widgets: ['actions', CREATIVE, 'open-threads'], grid });
const shippedStudioGrid = [
  { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
  { id: CREATIVE, x: 0, w: 6, order: 1, h: 6 },
  { id: 'open-threads', x: 6, w: 6, order: 2, h: 4 },
];

describe('migration 515 — open the dashboard on creative work', () => {
  let rootDir;
  let layoutsPath;
  const run = async (...layouts) => {
    writeFileSync(layoutsPath, JSON.stringify({ activeLayoutId: 'default', layouts }));
    const before = readFileSync(layoutsPath, 'utf8');
    const result = await migration.up({ rootDir });
    const raw = readFileSync(layoutsPath, 'utf8');
    return { result, unchanged: raw === before, layouts: JSON.parse(raw).layouts };
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-515-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    layoutsPath = join(rootDir, 'data', 'dashboard-layouts.json');
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('does nothing on a fresh install with no persisted layouts', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'no-state' });
  });

  it('puts the widget full width under the one-line actions row and keeps every other cell', async () => {
    const { result, layouts: [layout] } = await run(everything());
    expect(result).toEqual({ updated: 1 });
    expect(layout.grid).toEqual([
      { id: 'daily-actions', x: 0, w: 12, order: 0, h: 2 },
      { id: CREATIVE, x: 0, w: 12, order: 1, h: 9 },
      { id: 'quick-task', x: 0, w: 5, order: 2, h: 9 },
      { id: 'apps', x: 0, w: 8, order: 3, h: 10, fixedH: true },
    ]);
    expect(layout.widgets).toEqual(['daily-actions', CREATIVE, 'quick-task', 'apps']);
    await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0, reason: 'not-in-shipped-place' });
  });

  it('puts the widget first when a tall card leads instead of the one-line row', async () => {
    const { layouts: [layout] } = await run(everything({
      widgets: ['actions', 'apps', CREATIVE],
      grid: [
        { id: 'actions', x: 0, w: 12, order: 0, h: 4 },
        { id: 'apps', x: 0, w: 12, order: 1, h: 8 },
        { id: CREATIVE, x: 0, w: 6, order: 2, h: 5 },
      ],
    }));
    expect(layout.grid.map(({ id }) => id)).toEqual([CREATIVE, 'actions', 'apps']);
  });

  it('does not come between the actions row and a card the user put beside it', async () => {
    const { layouts: [layout] } = await run(everything({ grid: everything().grid.map((item) => ({
      ...item, ...(item.id === 'daily-actions' ? { w: 7 } : item.id === 'quick-task' ? { x: 7 } : {}),
    })) }));
    expect(layout.grid.map(({ id }) => id)).toEqual([CREATIVE, 'daily-actions', 'quick-task', 'apps']);
  });

  it.each([
    ['moved up', everything().grid.map((item) => ({ ...item, order: item.id === CREATIVE ? -1 : item.order }))],
    ['moved sideways', everything().grid.map((item) => (item.id === CREATIVE ? { ...item, x: 6 } : item))],
    ['widened', everything().grid.map((item) => (item.id === CREATIVE ? { ...item, w: 12 } : item))],
    ['pinned to a height', everything().grid.map((item) => (item.id === CREATIVE ? { ...item, fixedH: true } : item))],
    ['removed', everything().grid.slice(0, -1)],
  ])('leaves the layout alone when the user has %s the widget', async (_label, grid) => {
    const { result, unchanged } = await run(everything({ grid, widgets: grid.map(({ id }) => id) }));
    expect(result.updated).toBe(0);
    expect(unchanged).toBe(true);
  });

  it('leaves custom layouts alone', async () => {
    const { unchanged } = await run(everything({ id: 'mine', builtIn: false }));
    expect(unchanged).toBe(true);
  });

  it('rearranges Studio only while it is in its shipped arrangement', async () => {
    const { layouts: [layout] } = await run(studio(shippedStudioGrid));
    expect(layout.grid.map(({ id, x, w }) => [id, x, w])).toEqual([[CREATIVE, 0, 12], ['open-threads', 0, 6], ['actions', 6, 6]]);

    const swapped = shippedStudioGrid.map((item) => (item.id === CREATIVE ? { ...item, x: 6 } : item.id === 'open-threads' ? { ...item, x: 0 } : item));
    expect((await run(studio(swapped))).unchanged).toBe(true);
  });
});
