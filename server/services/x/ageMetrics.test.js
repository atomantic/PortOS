import { describe, expect, it, vi } from 'vitest';
vi.mock('../../lib/db.js', () => ({ query: vi.fn() }));
import { query } from '../../lib/db.js';
import { addManualObservation, appendBrowserObservations, readAgeObservations } from './ageMetrics.js';

const publishedAt = '2026-01-01T00:00:00Z';
const observedAt = '2026-01-01T01:00:00Z';
const post = { remoteId: '1', kind: 'post', authorHandle: 'example', remoteCreatedAt: publishedAt };

describe('observation service', () => {
  it('only stores verified own, dated public view receipts and never manufactures engagement zeroes', async () => {
    const client = { query: vi.fn() };
    await appendBrowserObservations(client, 'account', 'example', [post], [
      { source: 'browser-profile', receivedAt: observedAt, result: { posts: [{ ...post, impressions: 0, replies: 0, reposts: 0, bookmarks: 0 }, { ...post, impressions: 21 }, { ...post, remoteId: '2', impressions: 900 }] } },
      { source: 'browser-latest', receivedAt: '2026-01-01T01:00:02Z', result: { posts: [{ ...post, impressions: 9, authorHandle: 'other' }] } },
    ]);
    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).not.toMatch(/replies|reposts|bookmarks/);
    expect(params.slice(2)).toEqual([['1'], ['browser-profile'], ['2026-01-01T00:00:00.000Z'], [observedAt], [0]]);
    await appendBrowserObservations(client, 'account', 'example', [post], [{ source: 'browser-profile', receivedAt: observedAt, result: { posts: [{ ...post, impressions: null }, { ...post, remoteCreatedAt: null, impressions: 9 }] } }]);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('uses account-scoped original identity and publication date in the same insert; rejects future and duplicates', async () => {
    query.mockReset();
    query.mockResolvedValueOnce({ rows: [{ id: 'obs', remote_id: '1', published_at: publishedAt, observed_at: observedAt, source: 'manual', impressions: 0 }] });
    const result = await addManualObservation('account', { remoteId: '1', observedAt, impressions: 0 });
    expect(result).toMatchObject({ ageHours: 1, impressions: 0, bookmarks: null, source: 'manual' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("p.kind='post' AND p.remote_created_at <= $4::timestamptz");
    expect(params.slice(1)).toEqual(['account', '1', observedAt, 0, null, null, null]);
    await expect(addManualObservation('account', { remoteId: '1', observedAt: '9999-01-01T00:00:00Z', impressions: 0 })).rejects.toMatchObject({ status: 400 });
    query.mockResolvedValueOnce({ rows: [] });
    await expect(addManualObservation('account', { remoteId: '1', observedAt, impressions: 0 })).rejects.toMatchObject({ status: 409 });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('retrieves only recent and nearest observations for exact recent post IDs', async () => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    expect(await readAgeObservations('acct', [], Date.parse(observedAt))).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    await readAgeObservations('acct', [post], Date.parse(observedAt));
    expect(query.mock.calls[0][1]).toEqual(['acct', ['1'], '2026-01-01T01:00:00.000Z', [1,24,48], [0.5,3,6]]);
  });
});
