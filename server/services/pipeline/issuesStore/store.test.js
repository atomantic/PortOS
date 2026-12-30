/**
 * Pipeline issues store facade — file-backend dispatcher behavior (#1015).
 *
 * NODE_ENV=test selects the file backend (collectionStore over a real tmpdir),
 * so this exercises the facade WITHOUT a database: the collectionStore-compatible
 * surface issues.js uses (loadAll / loadOne / saveOneNow / deleteOne /
 * queueTypeIndexWrite), and the shared pipeline mutation epoch that record
 * writes/deletes bump (and reads do not).
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'issues-store-test-'));

vi.mock('../../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT } };
});

const { getIssuesStore, _resetIssuesStore } = await import('./store.js');
const { getPipelineMutationEpoch } = await import('../syncEpoch.js');

const passthroughSanitize = (r) => (r ? { ...r, _sanitized: true } : r);

describe('pipeline issues store facade — file backend', () => {
  beforeEach(() => {
    rmSync(join(TEST_DATA_ROOT, 'pipeline-issues'), { recursive: true, force: true });
    _resetIssuesStore();
  });
  afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

  it('selects the file backend under NODE_ENV=test', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.listIds();
    expect(s.getBackendName()).toBe('file');
  });

  it('saveOneNow persists, loadOne sanitizes, loadAll lists', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'One' });
    expect(await s.loadOne('iss-1')).toEqual({ id: 'iss-1', seriesId: 'ser-1', title: 'One', _sanitized: true });
    await s.saveOneNow('iss-2', { id: 'iss-2', seriesId: 'ser-1', title: 'Two' });
    expect((await s.loadAll()).map((r) => r.id).sort()).toEqual(['iss-1', 'iss-2']);
  });

  it('loadAllForSeries returns only the requested series, sanitized', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'One' });
    await s.saveOneNow('iss-2', { id: 'iss-2', seriesId: 'ser-2', title: 'Two' });
    await s.saveOneNow('iss-3', { id: 'iss-3', seriesId: 'ser-1', title: 'Three' });
    const ser1 = await s.loadAllForSeries('ser-1');
    expect(ser1.map((r) => r.id).sort()).toEqual(['iss-1', 'iss-3']);
    expect(ser1.every((r) => r._sanitized === true)).toBe(true);
    expect((await s.loadAllForSeries('ser-2')).map((r) => r.id)).toEqual(['iss-2']);
    expect(await s.loadAllForSeries('ser-missing')).toEqual([]);
  });

  it('loadAllForSeriesIds returns several requested series in one scan', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'One' });
    await s.saveOneNow('iss-2', { id: 'iss-2', seriesId: 'ser-2', title: 'Two' });
    await s.saveOneNow('iss-3', { id: 'iss-3', seriesId: 'ser-3', title: 'Three' });
    const selected = await s.loadAllForSeriesIds(['ser-1', 'ser-3']);
    expect(selected.map((r) => r.id).sort()).toEqual(['iss-1', 'iss-3']);
    expect(selected.every((r) => r._sanitized === true)).toBe(true);
    expect(await s.loadAllForSeriesIds([])).toEqual([]);
  });

  it('lean lists keep active fields and never alter persisted history', async () => {
    const s = getIssuesStore(passthroughSanitize);
    const record = { id: 'iss-1', seriesId: 'ser-1', title: 'One',
      stages: { idea: { output: 'active', runHistory: [{ output: 'older' }] } } };
    await s.saveOneNow(record.id, record);
    for (const rows of [
      await s.loadAll({ withHistory: false }),
      await s.loadAllForSeries('ser-1', { withHistory: false }),
      await s.loadAllForSeriesIds(['ser-1'], { withHistory: false }),
    ]) {
      expect(rows[0].stages.idea).toEqual({ output: 'active', runHistory: [] });
    }
    expect((await s.loadOne(record.id)).stages).toEqual(record.stages);
    expect((await s.loadAll())[0].stages).toEqual(record.stages);
  });

  it('listSummariesBySeries omits stage bodies, computes hasTextContent, preserves cover, and handles malformed stages', async () => {
    const s = getIssuesStore(passthroughSanitize);
    const cover = { script: 'Hero pose', filename: 'cover-1.png' };
    await s.saveOneNow('iss-text', {
      id: 'iss-text', seriesId: 'ser-1', number: 1, title: 'Has Text',
      stages: {
        teleplay: { input: '', output: 'FADE IN:' },
        comicPages: { cover, pages: [{ pageNumber: 1, prompt: 'big' }] },
      },
    });
    await s.saveOneNow('iss-blank', {
      id: 'iss-blank', seriesId: 'ser-1', number: 2, title: 'Blank',
      stages: {
        idea: { input: '   \n\t ', output: '' },
        audio: { lines: [{ text: 'audio only' }] },
      },
    });
    await s.saveOneNow('iss-malformed', {
      id: 'iss-malformed', seriesId: 'ser-1', number: 3, title: 'Malformed',
      stages: { idea: 'bad', comicPages: { cover: ['not-object'] } },
    });
    await s.saveOneNow('iss-dead', {
      id: 'iss-dead', seriesId: 'ser-1', number: 4, title: 'Deleted', deleted: true,
    });
    await s.saveOneNow('iss-truthy-del', {
      id: 'iss-truthy-del', seriesId: 'ser-1', number: 5, title: 'Truthy Deleted', deleted: 'yes',
      stages: { idea: { input: '\ufeff\u00a0\u3000', output: '' } },
    });
    await s.saveOneNow('iss-literal-v', {
      id: 'iss-literal-v', seriesId: 'ser-1', number: 6, title: 'Literal V',
      stages: { prose: { input: '', output: '\ufeffv\u3000' } },
    });
    await s.saveOneNow('iss-other', {
      id: 'iss-other', seriesId: 'ser-2', number: 1, title: 'Other',
    });

    const summaries = await s.listSummariesBySeries('ser-1');
    expect(summaries.map((r) => r.id).sort()).toEqual([
      'iss-blank', 'iss-literal-v', 'iss-malformed', 'iss-text', 'iss-truthy-del',
    ]);
    const withText = summaries.find((r) => r.id === 'iss-text');
    expect(withText).not.toHaveProperty('stages');
    expect(withText.cover).toEqual(cover);
    expect(withText.hasTextContent).toBe(true);
    const blank = summaries.find((r) => r.id === 'iss-blank');
    expect(blank).not.toHaveProperty('stages');
    expect(blank.cover).toBeNull();
    expect(blank.hasTextContent).toBe(false);
    const malformed = summaries.find((r) => r.id === 'iss-malformed');
    expect(malformed).not.toHaveProperty('stages');
    expect(malformed.cover).toBeNull();
    expect(malformed.hasTextContent).toBe(false);
    const truthyDel = summaries.find((r) => r.id === 'iss-truthy-del');
    expect(truthyDel.deleted).toBe('yes');
    expect(truthyDel.hasTextContent).toBe(false);
    const literalV = summaries.find((r) => r.id === 'iss-literal-v');
    expect(literalV.hasTextContent).toBe(true);
  });

  it('listIds({ includeDeleted: false }) drops tombstones; default keeps them (#2540)', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-live', { id: 'iss-live', seriesId: 'ser-1', title: 'Live' });
    await s.saveOneNow('iss-dead', { id: 'iss-dead', seriesId: 'ser-1', title: 'Dead', deleted: true });
    expect((await s.listIds()).sort()).toEqual(['iss-dead', 'iss-live']);
    expect((await s.listIds({ includeDeleted: true })).sort()).toEqual(['iss-dead', 'iss-live']);
    expect(await s.listIds({ includeDeleted: false })).toEqual(['iss-live']);
  });

  it('deleteOne removes the record', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'X' });
    await s.deleteOne('iss-1');
    expect(await s.loadOne('iss-1')).toBeNull();
    expect(await s.listIds()).toEqual([]);
  });

  it('record writes AND deletes bump the pipeline mutation epoch; reads do not', async () => {
    const s = getIssuesStore(passthroughSanitize);
    const e0 = getPipelineMutationEpoch();
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'X' });
    const e1 = getPipelineMutationEpoch();
    expect(e1).toBeGreaterThan(e0);
    await s.loadOne('iss-1');
    await s.loadAll();
    expect(getPipelineMutationEpoch()).toBe(e1);
    await s.deleteOne('iss-1');
    expect(getPipelineMutationEpoch()).toBeGreaterThan(e1);
  });

  it('queueTypeIndexWrite single-tail serializes against itself', async () => {
    const s = getIssuesStore(passthroughSanitize);
    const order = [];
    await Promise.all([
      s.queueTypeIndexWrite(async () => { order.push('a-start'); await Promise.resolve(); order.push('a-end'); }),
      s.queueTypeIndexWrite(async () => { order.push('b'); }),
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });

  it('saveOneNow rejects ids outside the iss- allowlist', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await expect(s.saveOneNow('ser-1', { id: 'ser-1', seriesId: 'ser-1', title: 'X' })).rejects.toThrow(/invalid record id/);
  });

  it('verifySchemaVersion reports the file collection version', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-1', { id: 'iss-1', seriesId: 'ser-1', title: 'X' });
    const status = await s.verifySchemaVersion();
    expect(status.ok).toBe(true);
    expect(status.type).toBe('pipelineIssues');
  });

  it('listRecentSummaries filters tombstones and statuses, sorts newest-first with id tie-break, and caps limit', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-a', {
      id: 'iss-a', seriesId: 'ser-1', number: 1, title: 'Tie A', status: 'draft',
      updatedAt: '2026-04-01T10:00:00.000Z', stages: { idea: { output: 'huge' } },
    });
    await s.saveOneNow('iss-b', {
      id: 'iss-b', seriesId: 'ser-2', number: 2, title: 'Tie B', status: 'needs-review',
      updatedAt: '2026-04-01T10:00:00.000Z', stages: { idea: { output: 'huge' } },
    });
    await s.saveOneNow('iss-c', {
      id: 'iss-c', seriesId: 'ser-1', number: 3, title: 'Shipped', status: 'shipped',
      updatedAt: '2026-04-02T10:00:00.000Z',
    });
    await s.saveOneNow('iss-dead', {
      id: 'iss-dead', seriesId: 'ser-1', number: 4, title: 'Deleted', status: 'draft',
      updatedAt: '2026-04-05T10:00:00.000Z', deleted: true,
    });

    expect(await s.listRecentSummaries({ limit: 10, statuses: [] })).toEqual({ items: [], total: 0 });

    const filtered = await s.listRecentSummaries({ limit: 1, statuses: ['draft', 'needs-review'] });
    expect(filtered).toEqual({
      items: [{
        id: 'iss-b', seriesId: 'ser-2', number: 2, title: 'Tie B', status: 'needs-review',
        updatedAt: '2026-04-01T10:00:00.000Z',
      }],
      total: 2,
    });
    expect(filtered.items[0]).not.toHaveProperty('stages');
    expect(filtered.items[0]).not.toHaveProperty('seriesName');

    const all = await s.listRecentSummaries({ limit: 10 });
    expect(all.total).toBe(3);
    expect(all.items.map((r) => r.id)).toEqual(['iss-c', 'iss-b', 'iss-a']);
  });

  it('listRecentSummaries normalizes legacy rows before count/limit (missing/unknown status, invalid titles at head, updatedAt->createdAt)', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-bad-blank', {
      id: 'iss-bad-blank', seriesId: 'ser-1', number: 1, status: 'draft',
      title: '   \t\n  ', updatedAt: '2026-04-10T00:00:00.000Z',
    });
    await s.saveOneNow('iss-bad-missing', {
      id: 'iss-bad-missing', seriesId: 'ser-1', number: 2, status: 'draft',
      updatedAt: '2026-04-09T00:00:00.000Z',
    });
    await s.saveOneNow('iss-bad-nonstring', {
      id: 'iss-bad-nonstring', seriesId: 'ser-1', number: 3, status: 'draft',
      title: 12345, updatedAt: '2026-04-08T00:00:00.000Z',
    });
    await s.saveOneNow('iss-unknown-status', {
      id: 'iss-unknown-status', seriesId: 'ser-1', number: -4, status: 'legacy-archived',
      title: '  Unknown Status  ', updatedAt: '2026-04-05T00:00:00.000Z',
    });
    await s.saveOneNow('iss-missing-status', {
      id: 'iss-missing-status', seriesId: 'ser-1', title: 'Missing Status',
      createdAt: '2026-04-04T00:00:00.000Z',
    });
    await s.saveOneNow('iss-created-fallback', {
      id: 'iss-created-fallback', seriesId: 'ser-1', number: 2, status: 'running',
      title: 'CreatedAt Fallback', createdAt: '2026-04-03T11:22:33.444Z',
    });

    const draftRes = await s.listRecentSummaries({ limit: 2, statuses: ['draft'] });
    expect(draftRes).toEqual({
      items: [
        {
          id: 'iss-unknown-status', seriesId: 'ser-1', number: 0,
          title: 'Unknown Status', status: 'draft', updatedAt: '2026-04-05T00:00:00.000Z',
        },
        {
          id: 'iss-missing-status', seriesId: 'ser-1', number: 0,
          title: 'Missing Status', status: 'draft', updatedAt: '2026-04-04T00:00:00.000Z',
        },
      ],
      total: 2,
    });

    const allLimited = await s.listRecentSummaries({ limit: 2 });
    expect(allLimited.total).toBe(3);
    expect(allLimited.items.map((r) => r.id)).toEqual(['iss-unknown-status', 'iss-missing-status']);

    const fullAll = await s.listRecentSummaries({ limit: 10 });
    expect(fullAll.items[2]).toEqual({
      id: 'iss-created-fallback', seriesId: 'ser-1', number: 2,
      title: 'CreatedAt Fallback', status: 'running', updatedAt: '2026-04-03T11:22:33.444Z',
    });
  });

  it('listRecentSummaries supports limit=0 and orders chronologically across timezone offsets, noncanonical ISO, and createdAt fallback', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-tz-offset', {
      id: 'iss-tz-offset', seriesId: 'ser-1', number: 1, status: 'draft',
      title: 'Timezone Offset (10:00Z)', updatedAt: '2026-04-01T12:00:00+02:00',
    });
    await s.saveOneNow('iss-utc-newer', {
      id: 'iss-utc-newer', seriesId: 'ser-1', number: 2, status: 'draft',
      title: 'UTC Newer (11:00Z)', updatedAt: '2026-04-01T11:00:00.000Z',
    });
    await s.saveOneNow('iss-no-ms', {
      id: 'iss-no-ms', seriesId: 'ser-1', number: 3, status: 'draft',
      title: 'No Millis (10:00:00Z)', updatedAt: '2026-04-01T10:00:00Z',
    });
    await s.saveOneNow('iss-with-ms', {
      id: 'iss-with-ms', seriesId: 'ser-1', number: 4, status: 'draft',
      title: 'With Millis (10:00:00.500Z)', updatedAt: '2026-04-01T10:00:00.500Z',
    });
    await s.saveOneNow('iss-created-only', {
      id: 'iss-created-only', seriesId: 'ser-1', number: 5, status: 'draft',
      title: 'CreatedAt Only (10:30Z)', createdAt: '2026-04-01T10:30:00.000Z',
    });
    await s.saveOneNow('iss-bad-ts', {
      id: 'iss-bad-ts', seriesId: 'ser-1', number: 6, status: 'draft',
      title: 'Unparseable UpdatedAt (09:00Z created)', createdAt: '2026-04-01T09:00:00.000Z',
      updatedAt: 'not-a-timestamp',
    });

    expect(await s.listRecentSummaries({ limit: 0 })).toEqual({ items: [], total: 6 });

    const res = await s.listRecentSummaries({ limit: 10 });
    expect(res.total).toBe(6);
    expect(res.items.map((r) => r.id)).toEqual([
      'iss-utc-newer',
      'iss-created-only',
      'iss-with-ms',
      'iss-tz-offset',
      'iss-no-ms',
      'iss-bad-ts',
    ]);
    expect(res.items.find((r) => r.id === 'iss-tz-offset').updatedAt).toBe('2026-04-01T12:00:00+02:00');
  });

  it('listRecentSummaries preserves literal "v" and trims/excludes ECMAScript Unicode whitespace', async () => {
    const s = getIssuesStore(passthroughSanitize);
    await s.saveOneNow('iss-unicode-blank-title', {
      id: 'iss-unicode-blank-title', seriesId: 'ser-1', number: 1, status: 'draft',
      title: '\u000b\u00a0\u1680\u2000\u2003\u2028\u2029\u202f\u205f\u3000\ufeff',
      updatedAt: '2026-04-10T00:00:00.000Z',
    });
    await s.saveOneNow('iss-unicode-blank-series', {
      id: 'iss-unicode-blank-series', seriesId: '\u00a0\u3000\ufeff', number: 2, status: 'draft',
      title: 'Valid Title', updatedAt: '2026-04-09T00:00:00.000Z',
    });
    await s.saveOneNow('iss-vivid', {
      id: 'iss-vivid', seriesId: 'vivid', number: 3, status: 'draft',
      title: 'vivid', updatedAt: '2026-04-06T00:00:00.000Z',
    });
    await s.saveOneNow('iss-rev', {
      id: 'iss-rev', seriesId: 'rev', number: 4, status: 'draft',
      title: 'rev', updatedAt: '2026-04-05T00:00:00.000Z',
    });
    await s.saveOneNow('iss-single-v', {
      id: 'iss-single-v', seriesId: 'v', number: 5, status: 'draft',
      title: 'v', updatedAt: '2026-04-04T00:00:00.000Z',
    });
    await s.saveOneNow('iss-unicode-wrapped', {
      id: 'iss-unicode-wrapped', seriesId: '\u000b\u00a0\u2003ser-uni\u3000\ufeff', number: 6, status: 'draft',
      title: '\u000b\u00a0\u2028vivid\u2029\u202f\ufeff', updatedAt: '2026-04-03T00:00:00.000Z',
    });

    const res = await s.listRecentSummaries({ limit: 10 });
    expect(res.total).toBe(4);
    expect(res.items.map(({ id, seriesId, title }) => ({ id, seriesId, title }))).toEqual([
      { id: 'iss-vivid', seriesId: 'vivid', title: 'vivid' },
      { id: 'iss-rev', seriesId: 'rev', title: 'rev' },
      { id: 'iss-single-v', seriesId: 'v', title: 'v' },
      { id: 'iss-unicode-wrapped', seriesId: 'ser-uni', title: 'vivid' },
    ]);
  });
});
