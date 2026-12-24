import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BIBLE_DESCRIBE_SCOPES } from '../../lib/cos/bibleTaskOptions.js';

const listUniverses = vi.fn();
const getUniverse = vi.fn();
const expandUniverseCharacter = vi.fn();
const expandUniverseCanonEntry = vi.fn();
let inFlight = new Set();

vi.mock('../universeBuilder.js', () => ({
  listUniverses: (...args) => listUniverses(...args),
  getUniverse: (...args) => getUniverse(...args),
}));
vi.mock('../universeCharacterExpand.js', () => ({
  expandUniverseCharacter: (...args) => expandUniverseCharacter(...args),
}));
vi.mock('../universeCanonEntryExpand.js', () => ({
  expandUniverseCanonEntry: (...args) => expandUniverseCanonEntry(...args),
}));
vi.mock('./universeInFlight.js', async (importActual) => ({
  ...(await importActual()),
  claimUniverseEntries: async (pick) => pick(inFlight),
  releaseUniverseEntries: vi.fn(async () => {}),
}));

const {
  describeInFlightKey, findUnderdescribedEntries, run, sortByEmptiest,
} = await import('./universeBibleDescribe.js');

const universe = () => ({
  id: 'u1',
  name: 'Example Universe',
  characters: [
    // Blank except for a name — the case this job exists for.
    { id: 'c1', name: 'Alice' },
    // Locked: protected from every AI rewrite path.
    { id: 'c2', name: 'Bob', locked: true },
    // Core prose filled, sheet still thin — fewer gaps than Alice.
    {
      id: 'c3',
      name: 'Cass',
      physicalDescription: 'tall', personality: 'wry', background: 'exile',
      motivations: 'find the map', visualNotes: 'ochre coat',
    },
  ],
  places: [{ id: 'p1', name: 'The Foundry', description: 'a rolling mill, still hot' }],
  objects: [{ id: 'o1', name: 'The Ledger' }],
});

beforeEach(() => {
  vi.clearAllMocks();
  inFlight = new Set();
  listUniverses.mockResolvedValue([universe()]);
  expandUniverseCharacter.mockResolvedValue({ updatedFields: ['personality', 'background'] });
  expandUniverseCanonEntry.mockResolvedValue({ updatedFields: ['description'] });
});

describe('findUnderdescribedEntries', () => {
  it('skips locked entries', () => {
    // Bob is locked — an expand on it returns `{ locked: true }` without an LLM
    // call, so picking it would spend a dispatch on a guaranteed no-op.
    expect(findUnderdescribedEntries(universe()).some((row) => row.id === 'c2')).toBe(false);
  });

  it('ranks the emptiest FRACTION first, not the biggest raw gap', () => {
    // Fully-blank entries first (the character sheet wins the tiebreak on raw
    // gap size), then the partly-filled ones. Ranking on the raw count instead
    // would put every half-written character ahead of a totally blank object,
    // and on a real cast the objects would never be reached at all.
    const rows = sortByEmptiest(findUnderdescribedEntries(universe()));
    expect(rows.map((row) => row.id)).toEqual(['c1', 'o1', 'p1', 'c3']);
  });

  it('reports a place described at core depth as done, and still thin at full', () => {
    expect(findUnderdescribedEntries(universe(), { scope: 'places', depth: 'core' })).toEqual([]);
    expect(findUnderdescribedEntries(universe(), { scope: 'places', depth: 'full' })).toHaveLength(1);
  });

  it('honors a narrowed scope', () => {
    expect(findUnderdescribedEntries(universe(), { scope: 'objects' }).map((r) => r.id)).toEqual(['o1']);
    expect(findUnderdescribedEntries(universe(), { scope: 'characters' }).map((r) => r.id)).toEqual(['c1', 'c3']);
  });

  it('fills one kind for each narrowed scope the schedule card offers', () => {
    const kinds = BIBLE_DESCRIBE_SCOPES.map((scope) => new Set(findUnderdescribedEntries(universe(), { scope }).map(({ kind }) => kind)).size);
    expect(kinds).toEqual([3, 1, 1, 1]);
  });

  it('tolerates an empty or malformed universe', () => {
    expect(findUnderdescribedEntries(null)).toEqual([]);
    expect(findUnderdescribedEntries({})).toEqual([]);
  });
});

describe('run', () => {
  it('counts the whole backlog and describes only the capped batch', async () => {
    const result = await run({ params: { maxEntries: 2 }, job: {} });
    expect(result.detail).toMatchObject({ backlog: 4, cap: 2, described: 2, fields: 3 });
    expect(expandUniverseCharacter).toHaveBeenCalledTimes(1);
    expect(expandUniverseCanonEntry).toHaveBeenCalledTimes(1);
  });

  it('drops entries still inside the cooldown', async () => {
    inFlight = new Set([describeInFlightKey('u1', 'character', 'c1')]);
    const result = await run({ params: {}, job: {} });
    expect(result.detail.backlog).toBe(3);
    expect(expandUniverseCharacter).not.toHaveBeenCalledWith('u1', 'c1', expect.anything());
  });

  it('absorbs a single failed expand and still reports the batch\'s successes', async () => {
    expandUniverseCharacter.mockRejectedValueOnce(new Error('empty expansion'));
    const result = await run({ params: { maxEntries: 2 }, job: {} });
    expect(result.dispatched).toBe(true);
    expect(result.detail).toMatchObject({ described: 1, failed: 1 });
    expect(result.detail.failures[0]).toContain('empty expansion');
    expect(result.summary).toBe('Described 1 of 2 bible entries (1 field) in "Example Universe" via the active provider; 1 failed: Alice: empty expansion');
  });

  it('declines when nothing is under-described', async () => {
    listUniverses.mockResolvedValue([{ id: 'u2', name: 'Done', characters: [], places: [], objects: [] }]);
    await expect(run({ params: {}, job: {} }))
      .resolves.toMatchObject({ dispatched: false, reason: expect.stringContaining('already described') });
  });

  it('leaves the provider unset so the stage runner resolves the active one', async () => {
    const result = await run({ params: { maxEntries: 1 }, job: {} });
    expect(result.dispatched).toBe(true);
    expect(expandUniverseCharacter).toHaveBeenCalledWith('u1', 'c1', { providerId: undefined, model: undefined });
    expect(result.detail.providerId).toBeNull();
  });

  it('honors the scheduled task\'s own provider and model pin', async () => {
    await run({ params: { maxEntries: 1 }, job: { providerId: 'codex-tui', model: 'gpt-5' } });
    expect(expandUniverseCharacter).toHaveBeenCalledWith('u1', 'c1', { providerId: 'codex-tui', model: 'gpt-5' });
  });
});
