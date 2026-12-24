import { beforeEach, describe, expect, it, vi } from 'vitest';

const listUniverses = vi.fn();
const getUniverse = vi.fn();
const renderUniverseJobs = vi.fn();
const getUniverseEntriesInFlight = vi.fn(async () => new Set());
const recordUniverseEntriesInFlight = vi.fn(async () => {});

vi.mock('../universeBuilder.js', () => ({
  listUniverses: (...args) => listUniverses(...args),
  getUniverse: (...args) => getUniverse(...args),
}));
vi.mock('../universeBuilderRender.js', () => ({
  renderUniverseJobs: (...args) => renderUniverseJobs(...args),
}));
vi.mock('./universeInFlight.js', () => ({
  getUniverseEntriesInFlight: (...args) => getUniverseEntriesInFlight(...args),
  recordUniverseEntriesInFlight: (...args) => recordUniverseEntriesInFlight(...args),
}));

const {
  buildRenderSelection, findMissingImageEntries, inFlightKey, run,
} = await import('./universeBibleImages.js');

const universe = {
  id: 'u1',
  name: 'Example Universe',
  categories: {
    landscapes: {
      variations: [
        { id: 'v1', label: 'Salt Flats', imageRefs: [] },
        { id: 'v2', label: 'Rendered Ridge', imageRefs: ['ridge.png'] },
      ],
    },
  },
  compositeSheets: [{ id: 's1', label: 'Cast Sheet' }],
  characters: [
    { id: 'c1', name: 'Alice', imageRefs: [] },
    { id: 'c2', name: 'Bob', imageRefs: ['bob.png'] },
  ],
  places: [{ id: 'p1', slugline: 'EXT. FOUNDRY — DAY' }],
  objects: [],
};

describe('findMissingImageEntries', () => {
  it('returns only entries whose imageRefs are empty', () => {
    const rows = findMissingImageEntries(universe);
    expect(rows.map((row) => row.label)).toEqual(['Salt Flats', 'Cast Sheet', 'Alice', 'EXT. FOUNDRY — DAY']);
  });

  it('falls back to a place\'s slugline, matching what compilePrompts selects on', () => {
    // A canon place may carry ONLY a slugline. Keying on `name` alone would make
    // those entries permanently unselectable — they would show as pending
    // forever and never render.
    const rows = findMissingImageEntries(universe, { scope: 'canon' });
    expect(rows.some((row) => row.label === 'EXT. FOUNDRY — DAY')).toBe(true);
  });

  it('honors a narrowed scope', () => {
    expect(findMissingImageEntries(universe, { scope: 'variations' }).map((r) => r.label)).toEqual(['Salt Flats']);
    expect(findMissingImageEntries(universe, { scope: 'sheets' }).map((r) => r.label)).toEqual(['Cast Sheet']);
  });

  it('tolerates an empty or malformed universe', () => {
    expect(findMissingImageEntries(null)).toEqual([]);
    expect(findMissingImageEntries({})).toEqual([]);
  });

  it('holds back undescribed canon when requireDescribed is on', () => {
    // Alice is a bare name; rendering her spends image quota on a generic
    // figure. The variation and the composite sheet are unaffected — their
    // sanitizer requires a prompt, so they cannot be undescribed.
    const rows = findMissingImageEntries(universe, { requireDescribed: true });
    expect(rows.map((row) => row.label)).toEqual(['Salt Flats', 'Cast Sheet']);
  });

  it('lets a canon entry through once it has a core description', () => {
    const described = {
      ...universe,
      characters: [{
        id: 'c1',
        name: 'Alice',
        imageRefs: [],
        physicalDescription: 'a', personality: 'b', background: 'c', motivations: 'd', visualNotes: 'e',
      }],
      places: [],
    };
    const rows = findMissingImageEntries(described, { scope: 'canon', requireDescribed: true });
    expect(rows.map((row) => row.label)).toEqual(['Alice']);
  });
});

describe('buildRenderSelection', () => {
  it('splits rows back into the three shapes compilePrompts reads', () => {
    expect(buildRenderSelection(findMissingImageEntries(universe))).toEqual({
      selection: { landscapes: ['Salt Flats'] },
      canonSelection: { characters: ['Alice'], places: ['EXT. FOUNDRY — DAY'] },
      sheetSelection: ['Cast Sheet'],
    });
  });
});

describe('label deduping', () => {
  it('collapses entries that share a label case-insensitively', () => {
    // compilePrompts matches a selection entry against EVERY variation whose
    // label matches case-insensitively, and nothing dedupes labels on write —
    // so one selected row would enqueue two renders, one of them re-rendering
    // an entry that already has an image, and blow past maxEntries.
    const dupes = {
      id: 'u2',
      categories: { vehicles: { variations: [
        { id: 'a', label: 'Skiff', imageRefs: [] },
        { id: 'b', label: 'skiff', imageRefs: [] },
      ] } },
    };
    const { selection } = buildRenderSelection(findMissingImageEntries(dupes));
    expect(selection.vehicles).toHaveLength(2);
    // The job's own collect() dedupes before selecting — pinned via the export,
    // which takes a ROW (passing bare labels here would compare `undefined` to
    // `undefined` and pass no matter what the key did).
    const row = (label) => ({ kind: 'variation', categoryKey: 'vehicles', label });
    expect(inFlightKey('u2', row('Skiff'))).toBe(inFlightKey('u2', row('skiff')));
    expect(inFlightKey('u2', row('Skiff'))).not.toBe(inFlightKey('u2', row('Barge')));
  });
});

describe('run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUniverseEntriesInFlight.mockResolvedValue(new Set());
    listUniverses.mockResolvedValue([universe]);
    renderUniverseJobs.mockResolvedValue({ runId: 'run-1', jobIds: ['j1'], promptCount: 2, mode: 'codex' });
  });

  it('skips entries already in flight and stamps the ones it queues', async () => {
    const row = { kind: 'variation', categoryKey: 'landscapes', label: 'Salt Flats' };
    getUniverseEntriesInFlight.mockResolvedValue(new Set([inFlightKey('u1', row)]));
    const result = await run({ params: { maxEntries: 1 }, job: {} });
    expect(result.detail.backlog).toBe(3);
    expect(renderUniverseJobs).toHaveBeenCalledWith('u1', expect.objectContaining({ selection: {}, sheetSelection: ['Cast Sheet'] }), expect.any(Function));
    expect(recordUniverseEntriesInFlight).toHaveBeenCalledWith([inFlightKey('u1', { kind: 'sheet', label: 'Cast Sheet' })]);
  });

  it('ignores the cooldown on a forced run', async () => {
    const row = { kind: 'variation', categoryKey: 'landscapes', label: 'Salt Flats' };
    getUniverseEntriesInFlight.mockResolvedValue(new Set([inFlightKey('u1', row)]));
    await run({ params: { maxEntries: 1 }, job: {}, force: true });
    expect(renderUniverseJobs).toHaveBeenCalledWith('u1', expect.objectContaining({ selection: { landscapes: ['Salt Flats'] } }), expect.any(Function));
  });

  it.each([[{}, undefined], [{ mode: 'grok' }, 'grok']])('renders %o through backend %s', async (params, mode) => {
    await run({ params, job: {} });
    expect(renderUniverseJobs).toHaveBeenCalledWith('u1', expect.objectContaining({ mode }), expect.any(Function));
  });
});
