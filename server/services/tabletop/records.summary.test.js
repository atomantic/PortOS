import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { TABLETOP_LIMITS as L } from '../../lib/tabletop/tabletopTemplates.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-tabletop-summary-' });

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makeProxy(actual);
});

vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));

const rulesSafeParseSpy = vi.fn();
vi.mock('../../lib/tabletop/tabletopValidation.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    tabletopRulesSchema: {
      ...actual.tabletopRulesSchema,
      safeParse: (...args) => {
        rulesSafeParseSpy(...args);
        return actual.tabletopRulesSchema.safeParse(...args);
      },
    },
  };
});

const store = await import('./store.js');
const {
  listTabletopGameSummaries,
  listTabletopGameSummaryPage,
  sanitizeTabletopGame,
  summarizeTabletopGame,
} = await import('./records.js');

beforeEach(async () => {
  vi.clearAllMocks();
  store._resetTabletopBackend();
  await rm(join(tempRoot, 'tabletop'), { recursive: true, force: true });
});

afterAll(cleanup);

describe('tabletop summary projection regression and file-backend parity', () => {
  it('does not fall back to store.listRaw() or tabletopRulesSchema.safeParse() when listing summaries or pages', async () => {
    const raw = {
      id: 'tabletop-reg-1',
      name: 'Harbor Lights',
      format: 'board',
      pitch: 'Guide ships home',
      components: [
        { id: 'cmp-1', kind: 'card', name: 'Beacon', quantity: 2, status: 'approved', imageRefs: ['beacon.png'] },
      ],
      rulebook: [
        { id: 'sec-1', title: 'Setup', body: 'Long text', status: 'approved' },
      ],
      rules: { version: 1, zones: [{ id: 'deck', name: 'Deck', kind: 'stack', owner: 'shared' }] },
      writerHistory: [{ id: 'w1', sentPrompt: 'Z'.repeat(10000), createdAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    await store.writeRaw(raw.id, raw);

    // Baseline: full-record sanitizeTabletopGame DOES run rules validation.
    const expected = summarizeTabletopGame(sanitizeTabletopGame(raw));
    expect(rulesSafeParseSpy).toHaveBeenCalledTimes(1);
    rulesSafeParseSpy.mockClear();

    const listRawSpy = vi.spyOn(store, 'listRaw');

    const summaries = await listTabletopGameSummaries();
    expect(summaries).toEqual([expected]);

    const page = await listTabletopGameSummaryPage({ limit: 10, offset: 0 });
    expect(page).toEqual({ items: summaries, total: 1 });

    expect(listRawSpy).not.toHaveBeenCalled();
    expect(rulesSafeParseSpy).not.toHaveBeenCalled();
  });

  it('keeps file-backend summaries and pagination byte-equivalent to summarizeTabletopGame() across edge cases', async () => {
    const edgeGame = {
      id: 'tabletop-file-edge',
      name: '  Tide   Watch  ',
      format: 'bogus',
      pitch: 12345,
      components: [
        null,
        { id: 1, kind: 'card', name: 'Bad id' },
        { id: 'c-bad-kind', kind: 'invalid', name: 'Nope' },
        { id: 'c-blank', kind: 'card', name: '   ' },
        { id: 'c-1', kind: 'card', name: 'Wave', quantity: 0, status: 'approved', imageRefs: ['../bad.png', 'ok.webp'] },
        { id: 'c-2', kind: 'token', name: 'Coin', quantity: 4, status: 'draft', imageRefs: ['../bad.png'] },
        { id: 'c-3', kind: 'die', name: 'Wind', quantity: L.COMPONENT_QUANTITY_MAX + 5, status: 'approved' },
        ...Array.from({ length: L.COMPONENTS_MAX }, (_, i) => ({
          id: `c-fill-${i}`,
          kind: 'piece',
          name: `Piece ${i}`,
          quantity: 1,
          status: i >= L.COMPONENTS_MAX - 3 ? 'approved' : 'draft',
        })),
      ],
      rulebook: [
        { id: 's-blank', title: '  ' },
        { id: 's-1', title: 'Overview', status: 'approved' },
        ...Array.from({ length: L.SECTIONS_MAX }, (_, i) => ({
          id: `s-fill-${i}`,
          title: `Rule ${i}`,
          status: i >= L.SECTIONS_MAX - 1 ? 'approved' : 'draft',
        })),
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    };
    const alpha1 = {
      id: 'tabletop-a1', name: 'Alpha', format: 'card', pitch: '',
      components: [], rulebook: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z',
    };
    const alpha2 = {
      id: 'tabletop-a2', name: 'Alpha', format: 'card', pitch: '',
      components: [], rulebook: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z',
    };

    await store.writeRaw(edgeGame.id, edgeGame);
    await store.writeRaw(alpha2.id, alpha2);
    await store.writeRaw(alpha1.id, alpha1);

    const summaries = await listTabletopGameSummaries();
    expect(summaries.map((g) => g.id)).toEqual(['tabletop-a1', 'tabletop-a2', 'tabletop-file-edge']);
    expect(summaries[2]).toEqual(summarizeTabletopGame(sanitizeTabletopGame(edgeGame)));

    const page = await listTabletopGameSummaryPage({ limit: 2, offset: 1 });
    expect(page).toEqual({ items: [summaries[1], summaries[2]], total: 3 });
  });
});
