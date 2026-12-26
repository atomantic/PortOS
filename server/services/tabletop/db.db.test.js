/**
 * Postgres-backed round-trip and SQL summary projection parity tests for the tabletop DB adapter.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as database from '../../lib/db.js';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { toPgJson } from '../../lib/pgJson.js';
import { TABLETOP_LIMITS as L } from '../../lib/tabletop/tabletopTemplates.js';

vi.mock('../../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
  };
});

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const probe = await query(
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'tabletop_games') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'tabletop_games table not present';
  }
}

const runDb = requireDbOrSkip('services/tabletop/db.db.test', dbReady, skipReason);

const makeGame = (id, extra = {}) => ({
  id,
  schemaVersion: 1,
  name: id,
  format: 'board',
  pitch: 'A test tabletop game',
  components: [],
  rulebook: [],
  rules: null,
  writerHistory: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...extra,
});

describe.skipIf(!runDb)('tabletop DB adapter SQL summary projection and pagination', () => {
  let db;
  let records;
  let snap = [];

  beforeAll(async () => {
    db = await import('./db.js');
    records = await import('./records.js');
    snap = (await query('SELECT * FROM tabletop_games')).rows;
  });

  beforeEach(async () => {
    await query('DELETE FROM tabletop_games');
  });

  afterAll(async () => {
    await query('DELETE FROM tabletop_games').catch(() => {});
    for (const r of snap) {
      await query(
        `INSERT INTO tabletop_games (id, name, data, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [r.id, r.name, toPgJson(r.data), r.created_at, r.updated_at],
      ).catch(() => {});
    }
    await close();
  });

  it('matches summarizeTabletopGame(sanitizeTabletopGame()) across all edge cases and caps', async () => {
    const complexRaw = makeGame('tabletop-edge-cases', {
      name: '  Harbor   Lights  ',
      format: 'invalid-format',
      pitch: { legacy: 'not-a-string' },
      updatedAt: '2026-03-01T12:00:00.000Z',
      rules: { version: 1, zones: 'corrupt-never-validated-by-list' },
      writerHistory: [
        { id: 'wh-1', sentPrompt: 'X'.repeat(50000), createdAt: '2026-03-01T00:00:00.000Z' },
      ],
      components: [
        null,
        42,
        'not-an-object',
        [],
        { id: 123, kind: 'card', name: 'Bad ID' },
        { id: 'cmp-bad-kind', kind: 'spaceship', name: 'Bad Kind' },
        { id: 'cmp-blank-name', kind: 'card', name: '   \t\n ' },
        // Valid with edge-case quantities and imageRefs:
        {
          id: 'cmp-card-1',
          kind: 'card',
          name: 'Storm Surge',
          quantity: 3,
          status: 'approved',
          imageRefs: ['../traversal.png', 'bad.gif', 'Card_01.WEBP'],
          text: 'T'.repeat(2000),
          notes: 'N'.repeat(2000),
          prompt: 'P'.repeat(2000),
        },
        {
          id: 'cmp-board-float-qty',
          kind: 'board',
          name: 'Harbor Map',
          quantity: 2.5,
          status: 'draft',
          imageRefs: ['../escape.jpg', 999, null],
        },
        {
          id: 'cmp-piece-zero-qty',
          kind: 'piece',
          name: 'Ship',
          quantity: 0,
          status: 'approved',
          imageRefs: 'not-an-array.png',
        },
        {
          id: 'cmp-token-neg-qty',
          kind: 'token',
          name: 'Gold',
          quantity: -4,
          status: 'unknown',
          imageRefs: ['valid-first.jpg', ...Array.from({ length: 15 }, (_, i) => `../bad-${i}.png`)],
        },
        {
          id: 'cmp-die-over-max-qty',
          kind: 'die',
          name: 'Weather Die',
          quantity: L.COMPONENT_QUANTITY_MAX + 1,
          status: 'approved',
          imageRefs: ['die.JPEG'],
        },
        {
          id: 'cmp-box-string-qty',
          kind: 'box',
          name: 'Retail Lid',
          quantity: '5',
          status: true,
        },
        {
          id: 'cmp-other-max-qty',
          kind: 'other',
          name: 'Scorepad',
          quantity: L.COMPONENT_QUANTITY_MAX,
        },
        // Fill past COMPONENTS_MAX (600); 7 valid above + 595 here = 602 valid -> last 2 must be dropped.
        ...Array.from({ length: L.COMPONENTS_MAX - 5 }, (_, i) => ({
          id: `cmp-fill-${i}`,
          kind: 'card',
          name: `Filler ${i}`,
          quantity: 2,
          status: i >= L.COMPONENTS_MAX - 7 ? 'approved' : 'draft',
          imageRefs: i >= L.COMPONENTS_MAX - 7 ? ['over-cap.png'] : [],
        })),
      ],
      rulebook: [
        null,
        { id: 99, title: 'Bad ID' },
        { id: 'sec-blank', title: '   ' },
        { id: 'sec-1', title: 'Setup', body: 'B'.repeat(20000), status: 'approved' },
        { id: 'sec-2', title: 'Scoring', body: 'More prose', status: 'unknown' },
        // Fill past SECTIONS_MAX (80); 2 valid above + 80 here = 82 valid -> last 2 must be dropped.
        ...Array.from({ length: L.SECTIONS_MAX }, (_, i) => ({
          id: `sec-fill-${i}`,
          title: `Section ${i}`,
          status: i >= L.SECTIONS_MAX - 2 ? 'approved' : 'draft',
        })),
      ],
    });

    const emptyArraysRaw = makeGame('tabletop-empty', {
      name: 'Empty Game',
      format: 'card',
      pitch: '  Short pitch  ',
      components: null,
      rulebook: { not: 'an-array' },
      updatedAt: '2026-02-01T00:00:00.000Z',
    });

    const invalidIdRaw = makeGame('not-a-tabletop-id', { name: 'Ignored' });
    const blankNameRaw = makeGame('tabletop-blank-name', { name: '   ' });

    await db.writeRaw(complexRaw.id, complexRaw);
    await db.writeRaw(emptyArraysRaw.id, emptyArraysRaw);
    await query(
      `INSERT INTO tabletop_games (id, name, data, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5), ($6, $7, $8::jsonb, $9, $10)`,
      [
        invalidIdRaw.id, invalidIdRaw.name, toPgJson(invalidIdRaw), invalidIdRaw.createdAt, invalidIdRaw.updatedAt,
        blankNameRaw.id, blankNameRaw.name, toPgJson(blankNameRaw), blankNameRaw.createdAt, blankNameRaw.updatedAt,
      ],
    );

    const expectedComplex = records.summarizeTabletopGame(records.sanitizeTabletopGame(complexRaw));
    const expectedEmpty = records.summarizeTabletopGame(records.sanitizeTabletopGame(emptyArraysRaw));

    const summaries = await records.listTabletopGameSummaries();
    expect(summaries).toEqual([expectedComplex, expectedEmpty]);
    expect(JSON.stringify(summaries)).toBe(JSON.stringify([expectedComplex, expectedEmpty]));
    expect(summaries[0].completion.components).toBe(L.COMPONENTS_MAX);
    expect(summaries[0].completion.sections).toBe(L.SECTIONS_MAX);
    // Over-cap approved/art items must not be counted.
    expect(summaries[0].completion.approved).toBe(3);
    expect(summaries[0].completion.withArt).toBe(3);
    expect(summaries[0].completion.sectionsApproved).toBe(1);
    expect(summaries[1].completion).toEqual({
      components: 0,
      approved: 0,
      withArt: 0,
      pieces: 0,
      byKind: { board: 0, card: 0, piece: 0, token: 0, die: 0, box: 0, other: 0 },
      sections: 0,
      sectionsApproved: 0,
    });
  });

  it('orders by updated_at DESC, name ASC, id ASC and paginates directly in SQL without selecting full payloads', async () => {
    const games = [
      makeGame('tabletop-b', { name: 'Beta', updatedAt: '2026-04-01T00:00:00.000Z' }),
      makeGame('tabletop-a2', { name: 'Alpha', updatedAt: '2026-04-01T00:00:00.000Z' }),
      makeGame('tabletop-a1', { name: 'Alpha', updatedAt: '2026-04-01T00:00:00.000Z' }),
      makeGame('tabletop-newest', { name: 'Zeta', updatedAt: '2026-05-01T00:00:00.000Z' }),
      makeGame('tabletop-oldest', { name: 'Aardvark', updatedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    for (const g of games) await db.writeRaw(g.id, g);
    // Insert one invalid row to verify COUNT(*) excludes invalid rows too.
    await query(
      `INSERT INTO tabletop_games (id, name, data, created_at, updated_at)
       VALUES ('bad-id', 'Bad', $1::jsonb, NOW(), NOW())`,
      [toPgJson({ id: 'bad-id', name: 'Bad' })],
    );

    const expectedOrder = ['tabletop-newest', 'tabletop-a1', 'tabletop-a2', 'tabletop-b', 'tabletop-oldest'];

    const querySpy = vi.spyOn(database, 'query');
    try {
      const all = await records.listTabletopGameSummaries();
      expect(all.map((g) => g.id)).toEqual(expectedOrder);

      querySpy.mockClear();
      const page1 = await records.listTabletopGameSummaryPage({ limit: 2, offset: 0 });
      expect(page1.total).toBe(5);
      expect(page1.items.map((g) => g.id)).toEqual(['tabletop-newest', 'tabletop-a1']);

      // Verify SQL LIMIT/OFFSET and COUNT(*) were executed and only header + completion count columns returned.
      const sqlCalls = querySpy.mock.calls.map(([sql]) => sql);
      expect(sqlCalls.some((sql) => /LIMIT \$6 OFFSET \$7/.test(sql))).toBe(true);
      expect(sqlCalls.some((sql) => /SELECT COUNT\(\*\)::int AS total/.test(sql))).toBe(true);
      const firstResult = await querySpy.mock.results[0].value;
      expect(Object.keys(firstResult.rows[0]).sort()).toEqual([
        'approved', 'byKind', 'components', 'header', 'pieces', 'sections', 'sectionsApproved', 'withArt',
      ]);

      const page2 = await records.listTabletopGameSummaryPage({ limit: 2, offset: 2 });
      expect(page2.total).toBe(5);
      expect(page2.items.map((g) => g.id)).toEqual(['tabletop-a2', 'tabletop-b']);

      const page3 = await records.listTabletopGameSummaryPage({ limit: 2, offset: 4 });
      expect(page3.total).toBe(5);
      expect(page3.items.map((g) => g.id)).toEqual(['tabletop-oldest']);

      const pastEnd = await records.listTabletopGameSummaryPage({ limit: 2, offset: 10 });
      expect(pastEnd).toEqual({ items: [], total: 5 });
    } finally {
      querySpy.mockRestore();
    }
  });
});
