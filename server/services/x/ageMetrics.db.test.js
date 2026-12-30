/** SQL contract for historical X metrics; scratch schema inside rolled-back portos_test transaction only. */
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { xDdl } from '../../lib/db/schema/x.js';
import { computeAgeGrowth } from '../../lib/x/ageGrowth.js';
import { addManualObservation, appendBrowserObservations, readAgeObservations } from './ageMetrics.js';
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const runDb = requireDbOrSkip('services/x/ageMetrics.db.test', health.connected, health.error || 'Postgres not reachable');
afterAll(async () => { if (health.connected) await close(); });
const ROLLBACK = Symbol('rollback');

describe.skipIf(!runDb)('X observation SQL', () => {
  it('scopes history to the account/post, preserves unknown and 0, chooses nearest per source, and cascades a removed post', async () => {
    const account = randomUUID();
    const other = randomUUID();
    const publishedAt = '2026-01-01T00:00:00Z';
    const post = { remoteId: '123', authorHandle: 'example', kind: 'post', remoteCreatedAt: publishedAt, body: 'Example' };
    await withTransaction(async client => {
      await client.query('CREATE SCHEMA x_observation_fixture');
      await client.query('SET LOCAL search_path = x_observation_fixture, public');
      for (const sql of xDdl) await client.query(sql);
      await client.query("INSERT INTO x_accounts (id,label,username) VALUES ($1,'Example','example'),($2,'Other','other')", [account, other]);
      await client.query("INSERT INTO x_posts (id,account_id,remote_id,remote_created_at,content_hash) VALUES ($1,$2,'123',$3,'hash'),($4,$5,'123',$3,'hash'),($6,$2,'124',$3,'hash')", [randomUUID(),account,publishedAt,randomUUID(),other,randomUUID()]);
      await client.query("UPDATE x_posts SET kind='reply' WHERE remote_id='124'");
      await addManualObservation(account, { remoteId: '123', observedAt: '2026-01-01T01:10:00Z', impressions: 100, replies: 0 }, client);
      await addManualObservation(account, { remoteId: '123', observedAt: '2026-01-01T01:20:00Z', impressions: 120, replies: 1 }, client);
      await addManualObservation(other, { remoteId: '123', observedAt: '2026-01-01T01:00:00Z', impressions: 999 }, client);
      await appendBrowserObservations(client, account, 'example', [post], [{ source: 'browser-profile', receivedAt: '2026-01-01T01:00:00Z', result: { posts: [{ ...post, impressions: 80, bookmarks: 0 }] } }]);
      await expect(addManualObservation(account, { remoteId: '124', observedAt: '2026-01-01T01:00:00Z', impressions: 1 }, client)).rejects.toMatchObject({ status: 409 });
      await expect(addManualObservation(account, { remoteId: '123', observedAt: '2025-12-31T23:59:00Z', impressions: 1 }, client)).rejects.toMatchObject({ status: 409 });
      await expect(addManualObservation(account, { remoteId: '123', observedAt: '2026-01-01T01:10:00Z', impressions: 1 }, client)).rejects.toMatchObject({ status: 409 });
      const nowMs = Date.parse('2026-01-02T00:00:00Z');
      const observations = await readAgeObservations(account, [post], nowMs, client);
      expect(observations).toHaveLength(3);
      const growth = computeAgeGrowth({ observations, posts: [post], nowMs });
      const manual = growth.cohorts.find(item => item.source === 'manual' && item.targetHours === 1);
      expect(manual).toMatchObject({ sampleCount: 1, medianImpressions: 100, rates: { replies: { count: 1, median: 0 }, bookmarks: { count: 0, median: null } } });
      const browser = growth.cohorts.find(item => item.source === 'browser' && item.targetHours === 1);
      expect(browser).toMatchObject({ sampleCount: 1, medianImpressions: 80, rates: { bookmarks: { count: 0, median: null } } });
      await client.query("DELETE FROM x_posts WHERE account_id=$1 AND remote_id='123'", [account]);
      expect(await readAgeObservations(account, [post], nowMs, client)).toEqual([]);
      expect(await readAgeObservations(other, [post], nowMs, client)).toHaveLength(1);
      throw ROLLBACK;
    }).catch(error => { if (error !== ROLLBACK) throw error; });
  });
});
