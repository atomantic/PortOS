/**
 * Postgres-backed round-trip for the pipeline issues DB adapter (#1015).
 * SKIPS cleanly when no DB is reachable. Snapshots + restores the table.
 */

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { checkHealth, ensureSchema, query, withTransaction, close } from '../../../lib/db.js';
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

  it('listSummariesBySeries matches full listIssues and file backend on non-string titles, mismatched mirrors/deleted flags, and Unicode whitespace', async () => {
    const svc = await import('../issueCrud.js');
    const { sanitizeIssueSummary } = await import('../issuesShared.js');
    const { TEXT_STAGE_IDS } = await import('../../../lib/pipeline/pipelineStages.js');
    // All 25 ECMAScript String.prototype.trim() code points (WhiteSpace + LineTerminator).
    const allJsWhitespace = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    expect(allJsWhitespace.trim()).toBe('');

    const insertRow = async ({
      id, seriesId = 'ser-1', number = 1, status = 'draft', seasonId = null,
      ephemeral = false, deleted = false, data,
    }) => {
      await query(
        `INSERT INTO pipeline_issues (id, series_id, number, status, season_id, ephemeral, deleted, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [id, seriesId, number, status, seasonId, ephemeral, deleted, JSON.stringify(data)],
      );
    };

    // 1. Numeric title 999 must be rejected (NOT coerced to '999').
    await insertRow({
      id: 'iss-num-title',
      data: { id: 'iss-num-title', seriesId: 'ser-1', number: 1, title: 999, createdAt: '2026-04-01T00:00:00.000Z' },
    });
    // 2. Mismatched mirror columns (number/status/season_id/ephemeral) + numeric createdAt/updatedAt.
    await insertRow({
      id: 'iss-mirror-drift',
      number: 9,
      status: 'running',
      seasonId: 'sea-mirror',
      ephemeral: true,
      data: {
        id: 'iss-mirror-drift',
        seriesId: 'ser-1',
        title: 'Mirror Drift',
        createdAt: 12345,
        updatedAt: 67890,
      },
    });
    // 3. Mirror deleted=TRUE while JSONB deleted=false and ephemeral=true (mirror ephemeral=FALSE).
    await insertRow({
      id: 'iss-live-mirror-del',
      number: 2,
      ephemeral: false,
      deleted: true,
      data: {
        id: 'iss-live-mirror-del',
        seriesId: 'ser-1',
        number: 2,
        title: 'Live Despite Mirror Deleted',
        ephemeral: true,
        deleted: false,
        createdAt: '2026-04-02T00:00:00.000Z',
        updatedAt: '2026-04-02T00:00:00.000Z',
      },
    });
    // 4. Mirror deleted=FALSE while JSONB deleted=true -> must be excluded.
    await insertRow({
      id: 'iss-json-del',
      number: 3,
      deleted: false,
      data: {
        id: 'iss-json-del',
        seriesId: 'ser-1',
        number: 3,
        title: 'Deleted In JSON',
        deleted: true,
        createdAt: '2026-04-03T00:00:00.000Z',
      },
    });
    // 5. Truthy non-boolean deleted ('yes') -> sanitizeSoftDeleteFields treats as live.
    await insertRow({
      id: 'iss-truthy-del',
      number: 4,
      deleted: false,
      data: {
        id: 'iss-truthy-del',
        seriesId: 'ser-1',
        number: 4,
        title: 'Truthy Non-Bool Deleted',
        deleted: 'yes',
        createdAt: '2026-04-04T00:00:00.000Z',
        updatedAt: '2026-04-04T00:00:00.000Z',
      },
    });
    // 6. Mirror series_id='ser-1' while JSONB seriesId='ser-other' -> must be excluded.
    await insertRow({
      id: 'iss-wrong-ser',
      seriesId: 'ser-1',
      number: 5,
      data: {
        id: 'iss-wrong-ser',
        seriesId: 'ser-other',
        number: 5,
        title: 'Wrong JSON Series',
        createdAt: '2026-04-05T00:00:00.000Z',
      },
    });
    // 7. Missing JSONB id while mirror id is set -> must be excluded.
    await insertRow({
      id: 'iss-missing-id',
      number: 6,
      data: {
        seriesId: 'ser-1',
        number: 6,
        title: 'Missing JSON ID',
        createdAt: '2026-04-06T00:00:00.000Z',
      },
    });
    // 8. BOM-only & all-25-ECMAScript-whitespace stage content -> hasTextContent: false.
    await insertRow({
      id: 'iss-bom-only',
      number: 7,
      data: {
        id: 'iss-bom-only',
        seriesId: 'ser-1',
        number: 7,
        title: 'BOM Only Stage',
        createdAt: '2026-04-07T00:00:00.000Z',
        updatedAt: '2026-04-07T00:00:00.000Z',
        stages: {
          idea: { input: '\ufeff', output: allJsWhitespace },
          prose: { input: '\u00a0\u2028\u2029\u3000', output: '\ufeff' },
        },
      },
    });
    // 9. Literal 'v' wrapped in Unicode whitespace -> hasTextContent: true (guards against \v bug).
    await insertRow({
      id: 'iss-literal-v',
      number: 8,
      data: {
        id: 'iss-literal-v',
        seriesId: 'ser-1',
        number: 8,
        title: 'Literal V Stage',
        createdAt: '2026-04-08T00:00:00.000Z',
        updatedAt: '2026-04-08T00:00:00.000Z',
        stages: {
          teleplay: { input: '', output: `${allJsWhitespace}v${allJsWhitespace}` },
        },
      },
    });

    // Freeze Date only (leave real timers intact for PostgreSQL I/O) for createdAt fallback parity.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
    try {
      const pgSummaries = await svc.listIssueSummaries({ seriesId: 'ser-1' });
      const pgFull = await svc.listIssues({ seriesId: 'ser-1', withHistory: false });

      const projectFullToSummary = (iss) => ({
        id: iss.id,
        seriesId: iss.seriesId,
        number: iss.number,
        title: iss.title,
        status: iss.status,
        seasonId: iss.seasonId,
        arcPosition: iss.arcPosition,
        arcRole: iss.arcRole,
        createdAt: iss.createdAt,
        updatedAt: iss.updatedAt,
        ...(iss.ephemeral === true ? { ephemeral: true } : {}),
        cover: iss.stages?.comicPages?.cover ?? null,
        hasTextContent: TEXT_STAGE_IDS.some((sid) => (
          (typeof iss.stages?.[sid]?.input === 'string' && iss.stages[sid].input.trim().length > 0)
          || (typeof iss.stages?.[sid]?.output === 'string' && iss.stages[sid].output.trim().length > 0)
        )),
      });

      const expectedFromFull = pgFull.map(projectFullToSummary);
      expect(pgSummaries).toEqual(expectedFromFull);
      expect(pgSummaries.map((i) => i.id)).toEqual([
        'iss-mirror-drift',
        'iss-live-mirror-del',
        'iss-truthy-del',
        'iss-bom-only',
        'iss-literal-v',
      ]);

      // Verify specific edge cases explicitly.
      const drift = pgSummaries.find((i) => i.id === 'iss-mirror-drift');
      expect(drift).toMatchObject({
        number: 0,
        status: 'draft',
        seasonId: null,
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:00:00.000Z',
      });
      expect(drift).not.toHaveProperty('ephemeral');
      expect(pgSummaries.find((i) => i.id === 'iss-live-mirror-del').ephemeral).toBe(true);
      expect(pgSummaries.find((i) => i.id === 'iss-bom-only').hasTextContent).toBe(false);
      expect(pgSummaries.find((i) => i.id === 'iss-literal-v').hasTextContent).toBe(true);

      // Pagination total/items parity after dropping invalid rows before slice.
      const pgPage = await svc.listIssueSummaries({ seriesId: 'ser-1', offset: 1, limit: 2, paginated: true });
      const fullPage = await svc.listIssues({ seriesId: 'ser-1', offset: 1, limit: 2, paginated: true, withHistory: false });
      expect(pgPage).toEqual({
        items: fullPage.items.map(projectFullToSummary),
        total: fullPage.total,
        offset: 1,
        limit: 2,
      });

      // Direct file-backend parity on the exact same raw records.
      const { mkdtemp, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { createCollectionStore } = await import('../../../lib/collectionStore.js');
      const raw = await db.listRawBySeries('ser-1');
      const tmpDir = await mkdtemp(join(tmpdir(), 'portos-series-summary-parity-'));
      try {
        const cs = createCollectionStore({ dir: tmpDir, type: 'pipelineIssues', schemaVersion: 1 });
        for (const [idx, rec] of raw.entries()) await cs.saveOneNow(rec.id || `raw-missing-${idx}`, rec);
        const fileRaw = (await Promise.all((await cs.listIds()).map((id) => cs.loadOneRaw(id)))).filter(Boolean);
        const fileSummaries = fileRaw
          .filter((r) => r && typeof r === 'object' && r.deleted !== true && r.seriesId === 'ser-1')
          .map((r) => sanitizeIssueSummary({
            id: r.id,
            seriesId: r.seriesId,
            number: r.number,
            title: r.title,
            status: r.status,
            seasonId: r.seasonId,
            arcPosition: r.arcPosition,
            arcRole: r.arcRole,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            deleted: r.deleted,
            ephemeral: r.ephemeral,
            cover: r.stages?.comicPages?.cover ?? null,
            hasTextContent: TEXT_STAGE_IDS.some((sid) => (
              (typeof r.stages?.[sid]?.input === 'string' && r.stages[sid].input.trim().length > 0)
              || (typeof r.stages?.[sid]?.output === 'string' && r.stages[sid].output.trim().length > 0)
            )),
          }))
          .filter((i) => i != null && i.seriesId === 'ser-1')
          .sort((a, b) => (a.number || 0) - (b.number || 0));
        expect(pgSummaries).toEqual(fileSummaries);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('plans listSummariesBySeries using idx_issues_series_all', async () => {
    await query(`INSERT INTO pipeline_issues (id, series_id, number)
      SELECT 'iss-sum-plan-' || n, 'ser-sum-plan-' || n, 1 FROM generate_series(1, 10000) AS n`);
    await db.writeRaw('iss-sum-target', I('iss-sum-target', { seriesId: 'ser-sum-target', number: 1 }));
    await query('ANALYZE pipeline_issues');

    const querySpy = vi.spyOn(dbConnection, 'query');
    try {
      const rows = await db.listSummariesBySeries('ser-sum-target');
      expect(rows).toHaveLength(1);
      expect(querySpy).toHaveBeenCalledTimes(1);
      const [sql, params] = querySpy.mock.calls[0];
      const { rows: planRows } = await query(`EXPLAIN ${sql}`, params);
      const plan = planRows.map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/(?:Index Scan using|Bitmap Index Scan on) idx_issues_series_all\b/);
    } finally {
      querySpy.mockRestore();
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

  it('listRecentSummaries filters live rows, joins live series, orders newest-first, and skips full data', async () => {
    const testSeriesIds = ['ser-recent-live', 'ser-recent-dead'];
    try {
      await query(
        `INSERT INTO pipeline_series (id, name, data, deleted, deleted_at)
         VALUES ($1, $2, $3::jsonb, FALSE, NULL), ($4, $5, $6::jsonb, TRUE, NOW())
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, deleted = EXCLUDED.deleted, deleted_at = EXCLUDED.deleted_at`,
        [
          'ser-recent-live', 'Live Saga', JSON.stringify({ id: 'ser-recent-live', name: 'Live Saga' }),
          'ser-recent-dead', 'Deleted Saga', JSON.stringify({ id: 'ser-recent-dead', name: 'Deleted Saga', deleted: true }),
        ],
      );
      const heavyStages = { prose: { output: 'x'.repeat(2000), runHistory: [{ output: 'old' }] } };
      await db.writeRaw('iss-a', I('iss-a', {
        seriesId: 'ser-recent-live', number: 1, status: 'draft', title: 'Tie A',
        updatedAt: '2026-04-01T10:00:00.000Z', stages: heavyStages,
      }));
      await db.writeRaw('iss-b', I('iss-b', {
        seriesId: 'ser-recent-dead', number: 2, status: 'needs-review', title: 'Tie B',
        updatedAt: '2026-04-01T10:00:00.000Z', stages: heavyStages,
      }));
      await db.writeRaw('iss-c', I('iss-c', {
        seriesId: 'ser-recent-missing', number: 3, status: 'shipped', title: 'Newest Shipped',
        updatedAt: '2026-04-02T10:00:00.000Z', stages: heavyStages,
      }));
      await db.writeRaw('iss-dead', I('iss-dead', {
        seriesId: 'ser-recent-live', number: 4, status: 'draft', title: 'Tombstone',
        updatedAt: '2026-04-05T10:00:00.000Z', deleted: true, deletedAt: '2026-04-05T10:00:00.000Z',
      }));
      // Row whose JSONB omits status, number, createdAt, and updatedAt even though
      // mirrored columns carry running/5 — SQL must match sanitizeIssue (draft/0)
      // and fall back updatedAt to mirrored updated_at only when createdAt is also absent.
      await query(
        `INSERT INTO pipeline_issues (id, series_id, number, status, data, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, FALSE)`,
        [
          'iss-fallback-ts', 'ser-recent-live', 5, 'running',
          JSON.stringify({ id: 'iss-fallback-ts', seriesId: 'ser-recent-live', title: 'Fallback TS' }),
          '2026-03-01T12:34:56.789Z',
        ],
      );

      const querySpy = vi.spyOn(dbConnection, 'query');
      try {
        expect(await db.listRecentSummaries({ limit: 10, statuses: [] })).toEqual({ items: [], total: 0 });
        expect(querySpy).not.toHaveBeenCalled();

        const filtered = await db.listRecentSummaries({ limit: 2, statuses: ['draft', 'needs-review'] });
        expect(filtered.total).toBe(3);
        expect(filtered.items).toEqual([
          {
            id: 'iss-b', seriesId: 'ser-recent-dead', seriesName: null,
            number: 2, title: 'Tie B', status: 'needs-review', updatedAt: '2026-04-01T10:00:00.000Z',
          },
          {
            id: 'iss-a', seriesId: 'ser-recent-live', seriesName: 'Live Saga',
            number: 1, title: 'Tie A', status: 'draft', updatedAt: '2026-04-01T10:00:00.000Z',
          },
        ]);

        // Mirrored status='running' must NOT leak when JSONB omits status (normalizes to draft).
        expect(await db.listRecentSummaries({ limit: 10, statuses: ['running'] })).toEqual({ items: [], total: 0 });

        // limit=0 returns an empty head while still reporting the matching total in one statement.
        expect(await db.listRecentSummaries({ limit: 0, statuses: ['draft', 'needs-review'] })).toEqual({
          items: [],
          total: 3,
        });

        const all = await db.listRecentSummaries({ limit: 10 });
        expect(all.total).toBe(4);
        expect(all.items.map((r) => r.id)).toEqual(['iss-c', 'iss-b', 'iss-a', 'iss-fallback-ts']);
        expect(all.items[0].seriesName).toBeNull();
        expect(all.items[3]).toEqual({
          id: 'iss-fallback-ts', seriesId: 'ser-recent-live', seriesName: 'Live Saga',
          number: 0, title: 'Fallback TS', status: 'draft', updatedAt: '2026-03-01T12:34:56.789Z',
        });
        for (const item of all.items) {
          expect(Object.keys(item).sort()).toEqual(['id', 'number', 'seriesId', 'seriesName', 'status', 'title', 'updatedAt']);
        }

        // Exactly one SQL statement per non-short-circuited call (single MVCC snapshot: 4 calls above).
        expect(querySpy).toHaveBeenCalledTimes(4);
        // No query selects the full `data` column (only scalar `data->` / `data->>` extractions).
        for (const [sql] of querySpy.mock.calls) {
          const selectPart = sql.split(/\bWHERE\b/i)[0];
          expect(selectPart).not.toMatch(/\b(?:i\.)?data\b(?!-?>)/i);
          expect(sql).not.toContain('runHistory');
        }
      } finally {
        querySpy.mockRestore();
      }
    } finally {
      await query(`DELETE FROM pipeline_series WHERE id = ANY($1::text[])`, [testSeriesIds]).catch(() => {});
    }
  });

  it('listRecentSummaries normalizes legacy rows before count/limit (missing/unknown status, invalid titles at head, updatedAt->createdAt) with sanitizeIssue parity', async () => {
    const { sanitizeIssue } = await import('../issuesShared.js');
    // Newer rows with invalid titles (blank, missing, non-string) at the head of
    // updated_at MUST NOT consume a LIMIT slot or inflate total.
    await db.writeRaw('iss-bad-blank', {
      id: 'iss-bad-blank', seriesId: 'ser-1', number: 1, status: 'draft',
      title: '   \t\n  ', updatedAt: '2026-04-10T00:00:00.000Z',
    });
    await db.writeRaw('iss-bad-missing', {
      id: 'iss-bad-missing', seriesId: 'ser-1', number: 2, status: 'draft',
      updatedAt: '2026-04-09T00:00:00.000Z',
    });
    await db.writeRaw('iss-bad-nonstring', {
      id: 'iss-bad-nonstring', seriesId: 'ser-1', number: 3, status: 'draft',
      title: 12345, updatedAt: '2026-04-08T00:00:00.000Z',
    });
    // Missing status + unknown status normalize to 'draft' and appear in draft queries.
    await db.writeRaw('iss-unknown-status', {
      id: 'iss-unknown-status', seriesId: 'ser-1', number: -4, status: 'legacy-archived',
      title: '  Unknown Status  ', updatedAt: '2026-04-05T00:00:00.000Z',
    });
    await db.writeRaw('iss-missing-status', {
      id: 'iss-missing-status', seriesId: 'ser-1', title: 'Missing Status',
      createdAt: '2026-04-04T00:00:00.000Z',
    });
    // Missing updatedAt falls back to createdAt (even if updated_at column differs).
    await query(
      `INSERT INTO pipeline_issues (id, series_id, number, status, data, created_at, updated_at, deleted)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7::timestamptz, FALSE)`,
      [
        'iss-created-fallback', 'ser-1', 9, 'running',
        JSON.stringify({
          id: 'iss-created-fallback', seriesId: 'ser-1', number: 2, status: 'running',
          title: 'CreatedAt Fallback', createdAt: '2026-04-03T11:22:33.444Z',
        }),
        '2026-04-03T11:22:33.444Z',
        '2026-04-03T11:22:33.444Z',
      ],
    );

    const draftRes = await db.listRecentSummaries({ limit: 2, statuses: ['draft'] });
    expect(draftRes.total).toBe(2);
    expect(draftRes.items).toEqual([
      {
        id: 'iss-unknown-status', seriesId: 'ser-1', seriesName: null,
        number: 0, title: 'Unknown Status', status: 'draft', updatedAt: '2026-04-05T00:00:00.000Z',
      },
      {
        id: 'iss-missing-status', seriesId: 'ser-1', seriesName: null,
        number: 0, title: 'Missing Status', status: 'draft', updatedAt: '2026-04-04T00:00:00.000Z',
      },
    ]);

    const allRes = await db.listRecentSummaries({ limit: 2 });
    expect(allRes.total).toBe(3);
    expect(allRes.items.map((r) => r.id)).toEqual(['iss-unknown-status', 'iss-missing-status']);

    const fullAll = await db.listRecentSummaries({ limit: 10 });
    expect(fullAll.items[2].updatedAt).toBe('2026-04-03T11:22:33.444Z');

    // Exact parity with the legacy sanitizeIssue -> filter -> sort -> slice pipeline.
    const raw = await db.listRaw({ withHistory: false });
    const sanitized = raw.map(sanitizeIssue).filter((r) => r && !r.deleted);
    const expectedAll = [...sanitized]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
      .map(({ id, seriesId, number, title, status, updatedAt }) => ({
        id, seriesId, seriesName: null, number, title, status, updatedAt,
      }));
    expect(fullAll).toEqual({ items: expectedAll, total: expectedAll.length });

    // Direct file-backend vs PG parity on the exact same legacy records.
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createCollectionStore } = await import('../../../lib/collectionStore.js');
    const { sanitizeRecentSummary, recentSummarySortMs } = await import('./store.js');
    const tmpDir = await mkdtemp(join(tmpdir(), 'portos-issues-parity-'));
    try {
      const cs = createCollectionStore({ dir: tmpDir, type: 'pipelineIssues', schemaVersion: 1 });
      for (const rec of raw) await cs.saveOneNow(rec.id, rec);
      const fileRaw = (await Promise.all((await cs.listIds()).map((id) => cs.loadOneRaw(id)))).filter(Boolean);
      const runFileRecent = (opts = {}) => {
        const { limit = 10, statuses = null } = opts;
        const fallbackNow = new Date().toISOString();
        const live = fileRaw
          .map((r) => {
            const summary = sanitizeRecentSummary(r, fallbackNow);
            return summary ? { summary, sortMs: recentSummarySortMs(r, fallbackNow) } : null;
          })
          .filter(Boolean);
        const matching = Array.isArray(statuses) ? live.filter(({ summary }) => statuses.includes(summary.status)) : live;
        const items = [...matching]
          .sort((a, b) => (b.sortMs - a.sortMs) || b.summary.id.localeCompare(a.summary.id))
          .slice(0, limit)
          .map(({ summary }) => summary);
        return { items, total: matching.length };
      };
      const stripSeriesName = ({ items, total }) => ({
        items: items.map(({ seriesName: _sn, ...rest }) => rest),
        total,
      });
      expect(stripSeriesName(draftRes)).toEqual(runFileRecent({ limit: 2, statuses: ['draft'] }));
      expect(stripSeriesName(allRes)).toEqual(runFileRecent({ limit: 2 }));
      expect(stripSeriesName(fullAll)).toEqual(runFileRecent({ limit: 10 }));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('listRecentSummaries orders chronologically by instant (timezone offsets, noncanonical ISO, createdAt fallback) and preserves stored updatedAt', async () => {
    // Intentional chronological ordering differs from legacy lexical string sort:
    // - '2026-04-01T12:00:00+02:00' (= 10:00:00.000Z) is OLDER than '2026-04-01T11:00:00.000Z'
    //   even though '12:00:00+02:00' > '11:00:00.000Z' lexically.
    // - '2026-04-01T10:00:00Z' (= 10:00:00.000Z) is OLDER than '2026-04-01T10:00:00.500Z'
    //   even though 'Z' > '.' lexically.
    // - Missing or unparseable updatedAt falls back to createdAt for chronological sort.
    const records = [
      {
        id: 'iss-tz-offset', seriesId: 'ser-1', number: 1, status: 'draft',
        title: 'Timezone Offset (10:00Z)', updatedAt: '2026-04-01T12:00:00+02:00',
      },
      {
        id: 'iss-utc-newer', seriesId: 'ser-1', number: 2, status: 'draft',
        title: 'UTC Newer (11:00Z)', updatedAt: '2026-04-01T11:00:00.000Z',
      },
      {
        id: 'iss-no-ms', seriesId: 'ser-1', number: 3, status: 'draft',
        title: 'No Millis (10:00:00Z)', updatedAt: '2026-04-01T10:00:00Z',
      },
      {
        id: 'iss-with-ms', seriesId: 'ser-1', number: 4, status: 'draft',
        title: 'With Millis (10:00:00.500Z)', updatedAt: '2026-04-01T10:00:00.500Z',
      },
      {
        id: 'iss-created-only', seriesId: 'ser-1', number: 5, status: 'draft',
        title: 'CreatedAt Only (10:30Z)', createdAt: '2026-04-01T10:30:00.000Z',
      },
      {
        id: 'iss-bad-ts', seriesId: 'ser-1', number: 6, status: 'draft',
        title: 'Unparseable UpdatedAt (09:00Z created)', createdAt: '2026-04-01T09:00:00.000Z',
        updatedAt: 'not-a-timestamp',
      },
    ];
    for (const rec of records) await db.writeRaw(rec.id, rec);

    const res = await db.listRecentSummaries({ limit: 10 });
    expect(res.total).toBe(6);
    // Expected chronological order:
    // 11:00:00.000Z -> 10:30:00.000Z -> 10:00:00.500Z -> 10:00:00.000Z (tie: iss-tz-offset > iss-no-ms) -> 09:00:00.000Z
    expect(res.items.map((r) => r.id)).toEqual([
      'iss-utc-newer',
      'iss-created-only',
      'iss-with-ms',
      'iss-tz-offset',
      'iss-no-ms',
      'iss-bad-ts',
    ]);
    // Stored updatedAt string is preserved verbatim in projected output.
    expect(res.items.find((r) => r.id === 'iss-tz-offset').updatedAt).toBe('2026-04-01T12:00:00+02:00');
    expect(res.items.find((r) => r.id === 'iss-no-ms').updatedAt).toBe('2026-04-01T10:00:00Z');
    expect(res.items.find((r) => r.id === 'iss-created-only').updatedAt).toBe('2026-04-01T10:30:00.000Z');

    // File-backend chronological sort produces the exact same order.
    const { recentSummarySortMs } = await import('./store.js');
    const fallbackNow = new Date().toISOString();
    const fileOrder = [...records]
      .sort((a, b) => (recentSummarySortMs(b, fallbackNow) - recentSummarySortMs(a, fallbackNow)) || b.id.localeCompare(a.id))
      .map((r) => r.id);
    expect(fileOrder).toEqual(res.items.map((r) => r.id));
  });

  it('listRecentSummaries preserves literal "v" and trims/excludes ECMAScript Unicode whitespace with sanitizeIssue parity', async () => {
    const { sanitizeIssue } = await import('../issuesShared.js');
    // All 25 ECMAScript String.prototype.trim() code points (WhiteSpace + LineTerminator).
    const allJsWhitespace = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    expect(allJsWhitespace.trim()).toBe('');

    const fixtures = [
      // Blank under JS String.prototype.trim() (all 25 Unicode whitespace chars) at head of updated_at:
      // must be excluded BEFORE COUNT(*) and LIMIT.
      {
        id: 'iss-unicode-blank-title', seriesId: 'ser-1', number: 1, status: 'draft',
        title: allJsWhitespace, updatedAt: '2026-04-10T00:00:00.000Z',
      },
      {
        id: 'iss-unicode-blank-series', seriesId: '\u000b\u00a0\u3000\ufeff', number: 2, status: 'draft',
        title: 'Valid Title', updatedAt: '2026-04-09T00:00:00.000Z',
      },
      // Literal 'v' at start, end, or entire value must NEVER be trimmed or dropped
      // (regression guard against PostgreSQL E'...\v' unrecognized-escape bug).
      {
        id: 'iss-vivid', seriesId: 'vivid', number: 3, status: 'draft',
        title: 'vivid', updatedAt: '2026-04-06T00:00:00.000Z',
      },
      {
        id: 'iss-rev', seriesId: 'rev', number: 4, status: 'draft',
        title: 'rev', updatedAt: '2026-04-05T00:00:00.000Z',
      },
      {
        id: 'iss-single-v', seriesId: 'v', number: 5, status: 'draft',
        title: 'v', updatedAt: '2026-04-04T00:00:00.000Z',
      },
      // Vertical tab + NBSP + Unicode spaces/BOM/line-separators around 'vivid' must trim cleanly.
      {
        id: 'iss-unicode-wrapped', seriesId: `${allJsWhitespace}ser-v${allJsWhitespace}`, number: 6, status: 'draft',
        title: `${allJsWhitespace}vivid${allJsWhitespace}`, updatedAt: '2026-04-03T00:00:00.000Z',
      },
    ];
    for (const rec of fixtures) await db.writeRaw(rec.id, rec);

    const limited = await db.listRecentSummaries({ limit: 3 });
    expect(limited.total).toBe(4);
    expect(limited.items.map(({ id, seriesId, title }) => ({ id, seriesId, title }))).toEqual([
      { id: 'iss-vivid', seriesId: 'vivid', title: 'vivid' },
      { id: 'iss-rev', seriesId: 'rev', title: 'rev' },
      { id: 'iss-single-v', seriesId: 'v', title: 'v' },
    ]);

    const full = await db.listRecentSummaries({ limit: 10 });
    expect(full.total).toBe(4);
    expect(full.items.map(({ id, seriesId, title }) => ({ id, seriesId, title }))).toEqual([
      { id: 'iss-vivid', seriesId: 'vivid', title: 'vivid' },
      { id: 'iss-rev', seriesId: 'rev', title: 'rev' },
      { id: 'iss-single-v', seriesId: 'v', title: 'v' },
      { id: 'iss-unicode-wrapped', seriesId: 'ser-v', title: 'vivid' },
    ]);

    // Exact parity with sanitizeRecentSummary (file backend) across all fixtures,
    // and with sanitizeIssue (JS String.prototype.trim) for all rows with non-blank seriesId.
    const { sanitizeRecentSummary } = await import('./store.js');
    const fallbackNow = new Date().toISOString();
    const fileSanitized = fixtures.map((r) => sanitizeRecentSummary(r, fallbackNow)).filter(Boolean);
    expect(full.items.map(({ id, seriesId, title }) => ({ id, seriesId, title }))).toEqual(
      fileSanitized.map(({ id, seriesId, title }) => ({ id, seriesId, title })),
    );
    const sanitized = fixtures.map(sanitizeIssue).filter((r) => r && !r.deleted && r.seriesId);
    expect(full.items.map(({ id, seriesId, title }) => ({ id, seriesId, title }))).toEqual(
      sanitized.map(({ id, seriesId, title }) => ({ id, seriesId, title })),
    );
  });

  it('listRecentSummaries observes a single MVCC snapshot for head and total across concurrent writes', async () => {
    await db.writeRaw('iss-snap-1', I('iss-snap-1', { title: 'Snap 1', updatedAt: '2026-04-01T10:00:00.000Z' }));
    await db.writeRaw('iss-snap-2', I('iss-snap-2', { title: 'Snap 2', updatedAt: '2026-04-02T10:00:00.000Z' }));

    const querySpy = vi.spyOn(dbConnection, 'query');
    try {
      await withTransaction(async (client) => {
        // Uncommitted insert in an open transaction must be invisible to BOTH head and total.
        await db.writeRaw(
          'iss-snap-3',
          I('iss-snap-3', { title: 'Snap 3', updatedAt: '2026-04-03T10:00:00.000Z' }),
          { client },
        );
        const midTx = await db.listRecentSummaries({ limit: 1 });
        expect(midTx.total).toBe(2);
        expect(midTx.items.map((r) => r.id)).toEqual(['iss-snap-2']);
      });

      // After commit, BOTH head and total reflect the new row together in a single SQL statement.
      const postCommit = await db.listRecentSummaries({ limit: 1 });
      expect(postCommit.total).toBe(3);
      expect(postCommit.items.map((r) => r.id)).toEqual(['iss-snap-3']);
      expect(querySpy).toHaveBeenCalledTimes(2);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('plans listRecentSummaries using idx_issues_live_updated partial index', async () => {
    // Batch-stamped updated_at values (as produced by renumber/import passes)
    // plus tombstones make the composite partial index beat idx_issues_updated
    // + Incremental Sort at normal planner costs.
    await query(`INSERT INTO pipeline_issues (id, series_id, number, status, data, updated_at, deleted)
      SELECT 'iss-perf-' || n, 'ser-perf-1', n, 'draft',
             jsonb_build_object('id', 'iss-perf-' || n, 'seriesId', 'ser-perf-1', 'number', n, 'status', 'draft', 'title', 'Issue ' || n),
             NOW() - ((n / 20) || ' minutes')::interval,
             (n % 5 = 0)
      FROM generate_series(1, 5000) AS n`);
    await query('ANALYZE pipeline_issues');

    const querySpy = vi.spyOn(dbConnection, 'query');
    try {
      const res = await db.listRecentSummaries({ limit: 10 });
      expect(res.items).toHaveLength(10);
      expect(res.total).toBe(4000);
      expect(querySpy).toHaveBeenCalledTimes(1);
      const [sql, params] = querySpy.mock.calls[0];
      const { rows } = await query(`EXPLAIN ${sql}`, params);
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      // The filtered set needs only indexed columns, so the planner may not visit the table for it at all.
      expect(plan).toMatch(/Index (?:Only )?Scan using idx_issues_live_updated\b/);
    } finally {
      querySpy.mockRestore();
    }
  });
});
