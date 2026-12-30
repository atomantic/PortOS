/**
 * Postgres-backed round-trip for the pipeline issues DB adapter (#1015).
 * SKIPS cleanly when no DB is reachable. Snapshots + restores the table.
 */

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../../../lib/db.js';
import * as dbConnection from '../../../lib/db.js';
import { PIPELINE_STAGE_IDS } from '../../../lib/pipeline/pipelineStages.js';
import { requireDbOrSkip } from '../../../lib/dbTestGate.js';

// Exercise the real PG facade/service without importing this install's legacy
// files. The dedicated DB runner still enforces portos_test for all SQL.
vi.mock('../../../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
    resolvePgBackend: async ({ loadDb, makePg }) => makePg(await loadDb()),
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
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'pipeline_issues') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'pipeline_issues table not present';
  }
}

const runDb = requireDbOrSkip('services/pipeline/issuesStore/db.test', dbReady, skipReason);

const I = (id, extra = {}) => ({
  id, seriesId: 'ser-1', seasonId: null, number: 1, status: 'draft', title: id,
  stages: {}, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  deleted: false, deletedAt: null, ...extra,
});

describe.skipIf(!runDb)('pipeline issues DB adapter round-trip', () => {
  let db;
  let snap = [];
  beforeAll(async () => {
    db = await import('./db.js');
    snap = (await query(`SELECT * FROM pipeline_issues`)).rows;
  });

  beforeEach(async () => { await query(`DELETE FROM pipeline_issues`); });

  afterAll(async () => {
    await query(`DELETE FROM pipeline_issues`).catch(() => {});
    for (const r of snap) {
      await query(
        `INSERT INTO pipeline_issues (id, series_id, season_id, number, status, data, ephemeral, created_at, updated_at, deleted, deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
        [r.id, r.series_id, r.season_id, r.number, r.status, JSON.stringify(r.data), r.ephemeral, r.created_at, r.updated_at, r.deleted, r.deleted_at],
      ).catch(() => {});
    }
    await close();
  });

  it('writes a record and reads it back verbatim (full stages map preserved)', async () => {
    const rec = I('iss-1', { stages: { idea: { status: 'ready', output: 'beats', lastRunId: 'run-7' } } });
    await db.writeRaw('iss-1', rec);
    expect(await db.readRaw('iss-1')).toEqual(rec);
  });

  it('lean reads remove only known stage histories while full reads remain lossless', async () => {
    const stages = Object.fromEntries(PIPELINE_STAGE_IDS.map((id) => [id, {
      output: 'active', runHistory: [{ output: 'older', runId: 'run-1' }],
      cover: { prompt: 'cover' }, custom: { nested: true },
    }]));
    const rec = I('iss-history', { stages, custom: { retained: true } });
    await db.writeRaw(rec.id, rec);
    await db.writeRaw('iss-other', I('iss-other', { seriesId: 'ser-other', stages: null }));
    const lean = { ...rec, stages: Object.fromEntries(PIPELINE_STAGE_IDS.map((id) => {
      const { runHistory, ...stage } = stages[id];
      return [id, stage];
    })) };
    expect(await db.listRawBySeries('ser-1', { withHistory: false })).toEqual([lean]);
    expect(await db.listRawBySeriesIds(['ser-1'], { withHistory: false })).toEqual([lean]);
    expect((await db.listRaw({ withHistory: false })).find((r) => r.id === rec.id)).toEqual(lean);
    expect(await db.readRaw(rec.id)).toEqual(rec);
    expect(await db.listRawBySeries('ser-1')).toEqual([rec]);
    expect((await db.listRaw({ withHistory: false })).find((r) => r.id === 'iss-other').stages).toBeNull();
  });

  it('checks global ids, live series membership and tombstones without transferring issue data', async () => {
    const old = '2026-01-01T00:00:00.000Z';
    const cutoff = Date.parse('2026-01-02T00:00:00.000Z');
    for (const id of ['iss-restored', 'iss-expired']) {
      await db.writeRaw(id, I(id, { deleted: true, deletedAt: old }));
    }
    await db.writeRaw('iss-boundary', I('iss-boundary', { deleted: true, deletedAt: new Date(cutoff).toISOString() }));
    await db.writeRaw('iss-unknown', I('iss-unknown', { deleted: true }));
    await db.writeRaw('iss-live', I('iss-live', { seriesId: 'ser-other' }));
    const queries = vi.spyOn(dbConnection, 'query');
    expect(await db.listLiveIssueSeriesIds()).toEqual(['ser-other']);
    expect((await db.listSeriesIdsForIssues(['iss-expired', 'iss-live', 'iss-missing'])).sort()).toEqual(['ser-1', 'ser-other']);
    expect(await db.getDeletionStatus('iss-live')).toBe(false);
    expect(await db.getDeletionStatus('iss-expired')).toBe(true);
    expect(await db.getDeletionStatus('iss-missing')).toBeNull();
    const candidates = await db.listTombstoneIdsBefore(cutoff);
    expect(candidates.sort()).toEqual(['iss-expired', 'iss-restored']);
    await dbConnection.query('UPDATE pipeline_issues SET deleted = FALSE WHERE id = $1', ['iss-restored']);
    expect(await db.deleteTombstonesBefore(candidates, cutoff)).toEqual(['iss-expired']);
    expect(await db.listIds()).toEqual(expect.arrayContaining(['iss-restored', 'iss-boundary', 'iss-unknown', 'iss-live']));
    expect(queries.mock.calls.map(([sql]) => sql).join(' ')).not.toMatch(/\bdata\b/i);
    queries.mockRestore();
  });

  it('public PG lists project before transfer while detail keeps history', async () => {
    const svc = await import('../issueCrud.js');
    const record = I('iss-service', { stages: { idea: {
      output: 'active', runHistory: [{ runId: 'run-old', output: 'older' }],
    } } });
    await db.writeRaw(record.id, record);
    const querySpy = vi.spyOn(dbConnection, 'query');
    const lists = [
      await svc.listIssues({ seriesId: 'ser-1', withHistory: false }),
      await svc.listIssues({ withHistory: false }),
      await svc.listAllIssues({ withHistory: false }),
      await svc.listAllIssues({ seriesIds: ['ser-1'], withHistory: false }),
      await svc.listIssuesForSeries('ser-1', { withHistory: false }),
    ];
    for (const list of lists) {
      expect(list[0].stages.idea).toMatchObject({ output: 'active', runHistory: [] });
    }
    // Assert on actual PostgreSQL results, before the facade can strip history.
    for (const result of querySpy.mock.results) {
      expect((await result.value).rows[0].data.stages.idea).not.toHaveProperty('runHistory');
    }
    querySpy.mockRestore();
    expect((await svc.getIssue(record.id)).stages.idea.runHistory).toHaveLength(1);
    expect((await svc.listAllIssues())[0].stages.idea.runHistory).toHaveLength(1);
  });

  it('lean SQL tolerates malformed stage containers', async () => {
    const svc = await import('../issueCrud.js');
    for (const [n, stages] of [[], 'invalid', { idea: [] }, { idea: 'invalid' }].entries()) {
      await db.writeRaw(`iss-malformed-${n}`, I(`iss-malformed-${n}`, { stages }));
    }
    expect(await svc.listIssues({ withHistory: false })).toHaveLength(4);
  });

  it('listSummariesBySeries projects metadata, cover, and hasTextContent without stage bodies', async () => {
    const cover = { script: 'front', filename: 'cov-1.png', proofImage: null, finalImage: null };
    await db.writeRaw('iss-text', I('iss-text', {
      number: 2,
      title: 'With Text',
      status: 'needs-review',
      seasonId: 'sea-1',
      arcPosition: 2,
      arcRole: 'climax',
      stages: {
        prose: { input: '   ', output: 'Draft prose body', runHistory: [{ runId: 'r1', output: 'old' }] },
        comicPages: { cover, pages: [{ pageNumber: 1, prompt: 'huge' }] },
      },
    }));
    await db.writeRaw('iss-blank', I('iss-blank', {
      number: 1,
      title: 'Blank Text',
      stages: {
        idea: { input: ' \n\t ', output: '' },
        comicPages: { pages: [{ pageNumber: 1 }] },
        audio: { lines: [{ text: 'spoken' }] },
      },
    }));
    await db.writeRaw('iss-deleted', I('iss-deleted', { deleted: true, deletedAt: '2026-02-02T00:00:00.000Z' }));
    await db.writeRaw('iss-other', I('iss-other', { seriesId: 'ser-2' }));

    const rows = await db.listSummariesBySeries('ser-1');
    expect(rows.map((r) => r.id).sort()).toEqual(['iss-blank', 'iss-text']);
    const withText = rows.find((r) => r.id === 'iss-text');
    expect(withText).not.toHaveProperty('stages');
    expect(withText).toMatchObject({
      id: 'iss-text',
      seriesId: 'ser-1',
      number: 2,
      title: 'With Text',
      status: 'needs-review',
      seasonId: 'sea-1',
      arcPosition: 2,
      arcRole: 'climax',
      cover,
      hasTextContent: true,
    });
    const blank = rows.find((r) => r.id === 'iss-blank');
    expect(blank).not.toHaveProperty('stages');
    expect(blank.cover).toBeNull();
    expect(blank.hasTextContent).toBe(false);
  });

  it('listSummariesBySeries tolerates malformed stages and cover containers', async () => {
    const malformed = [
      null,
      [],
      'invalid',
      { idea: [], comicPages: [] },
      { idea: 'invalid', comicPages: { cover: 'not-an-object' } },
      { prose: { input: 123, output: ['nope'] }, comicPages: { cover: [] } },
    ];
    for (const [n, stages] of malformed.entries()) {
      await db.writeRaw(`iss-sum-bad-${n}`, I(`iss-sum-bad-${n}`, { number: n + 1, stages }));
    }
    const rows = await db.listSummariesBySeries('ser-1');
    expect(rows).toHaveLength(malformed.length);
    for (const row of rows) {
      expect(row).not.toHaveProperty('stages');
      expect(row.cover).toBeNull();
      expect(row.hasTextContent).toBe(false);
    }
  });

  it('upsert updates the record and the mirror columns (series_id/number/status)', async () => {
    await db.writeRaw('iss-1', I('iss-1', { number: 1, status: 'draft' }));
    await db.writeRaw('iss-1', I('iss-1', { number: 3, status: 'shipped', updatedAt: '2026-03-03T00:00:00.000Z' }));
    const col = (await query(`SELECT series_id, number, status, updated_at FROM pipeline_issues WHERE id = 'iss-1'`)).rows[0];
    expect(col.number).toBe(3);
    expect(col.status).toBe('shipped');
    expect(new Date(col.updated_at).toISOString()).toBe('2026-03-03T00:00:00.000Z');
  });

  it('idx_issues_series serves the renumber query (series ordered by number)', async () => {
    await db.writeRaw('iss-b', I('iss-b', { number: 2 }));
    await db.writeRaw('iss-a', I('iss-a', { number: 1 }));
    await db.writeRaw('iss-d', I('iss-d', { number: 9, deleted: true, deletedAt: '2026-02-02T00:00:00.000Z' }));
    const ordered = (await query(
      `SELECT id FROM pipeline_issues WHERE series_id = 'ser-1' AND deleted = FALSE ORDER BY number`,
    )).rows;
    expect(ordered.map((r) => r.id)).toEqual(['iss-a', 'iss-b']);
  });

  it('plans selective raw series reads using the index that includes tombstones', async () => {
    // Give the planner enough distinct series to prefer an index at normal cost settings.
    await query(`INSERT INTO pipeline_issues (id, series_id, number)
      SELECT 'iss-fixture-' || n, 'ser-fixture-' || n, 1 FROM generate_series(1, 10000) AS n`);
    const live = I('iss-live');
    const tombstone = I('iss-dead', { seriesId: 'ser-2', deleted: true });
    await db.writeRaw(live.id, live);
    await db.writeRaw(tombstone.id, tombstone);
    await query('ANALYZE pipeline_issues');

    const querySpy = vi.spyOn(dbConnection, 'query');
    try {
      expect(await db.listRawBySeries('ser-2')).toEqual([tombstone]);
      expect(await db.listRawBySeriesIds(['ser-1', 'ser-2'])).toEqual(
        expect.arrayContaining([live, tombstone]),
      );
      const calls = querySpy.mock.calls.slice();
      expect(calls).toHaveLength(2);
      for (const [sql, params] of calls) {
        const { rows } = await query(`EXPLAIN ${sql}`, params);
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        expect(plan).toMatch(/(?:Index Scan using|Bitmap Index Scan on) idx_issues_series_all\b/);
      }
    } finally {
      querySpy.mockRestore();
    }
  });

  it('listRawBySeriesIds returns only the requested series', async () => {
    await db.writeRaw('iss-1', I('iss-1', { seriesId: 'ser-1' }));
    await db.writeRaw('iss-2', I('iss-2', { seriesId: 'ser-2' }));
    await db.writeRaw('iss-3', I('iss-3', { seriesId: 'ser-3' }));
    expect((await db.listRawBySeriesIds(['ser-1', 'ser-3'])).map((r) => r.id).sort())
      .toEqual(['iss-1', 'iss-3']);
    expect(await db.listRawBySeriesIds([])).toEqual([]);
  });

  it('listIds returns live, tombstoned, and ephemeral ids alike', async () => {
    await db.writeRaw('iss-live', I('iss-live'));
    await db.writeRaw('iss-dead', I('iss-dead', { deleted: true, deletedAt: '2026-02-02T00:00:00.000Z' }));
    await db.writeRaw('iss-ghost', I('iss-ghost', { ephemeral: true }));
    expect((await db.listIds()).sort()).toEqual(['iss-dead', 'iss-ghost', 'iss-live']);
  });

  it('listIds({ includeDeleted: false }) excludes tombstones via the mirror column (#2540)', async () => {
    await db.writeRaw('iss-live', I('iss-live'));
    await db.writeRaw('iss-ghost', I('iss-ghost', { ephemeral: true }));
    await db.writeRaw('iss-dead', I('iss-dead', { deleted: true, deletedAt: '2026-02-02T00:00:00.000Z' }));
    // Ephemeral rows are live (deleted = false) so they stay in the sweep.
    expect((await db.listIds({ includeDeleted: false })).sort()).toEqual(['iss-ghost', 'iss-live']);
  });

  it('tolerates a malformed timestamp without throwing', async () => {
    await db.writeRaw('iss-bad', I('iss-bad', { updatedAt: 'not-a-date', createdAt: 'nope' }));
    const col = (await query(`SELECT created_at, updated_at FROM pipeline_issues WHERE id = 'iss-bad'`)).rows[0];
    expect(col.created_at).toBeInstanceOf(Date);
    expect(col.updated_at).toBeInstanceOf(Date);
  });

  it('deleteRaw removes the row (idempotent)', async () => {
    await db.writeRaw('iss-1', I('iss-1'));
    await db.deleteRaw('iss-1');
    expect(await db.readRaw('iss-1')).toBeNull();
    await db.deleteRaw('iss-1');
  });
});
