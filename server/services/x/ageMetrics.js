/** Persist X post metric observations independently of the replaceable latest-post mirror.
 *
 * Storage: `db-primary` — local, non-federated history of actual observations;
 * manual analytics cannot be recovered from the public mirror or another install.
 */
import { randomUUID } from 'node:crypto';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { AGE_POST_LIMIT, AGE_WINDOWS, observationCount, observationView } from '../../lib/x/ageGrowth.js';

// Existing browser projection defaults absent action counters to zero. Do not
// copy those counters into history: only received non-null public views qualify.
export async function appendBrowserObservations(client, accountId, username, posts, reads) {
  const admitted = new Map(posts.filter(post => post.kind === 'post' && post.authorHandle === username).map(post => [post.remoteId, post]));
  const rows = [];
  for (const { source, receivedAt, result } of reads) {
    const seen = new Set();
    for (const raw of Array.isArray(result.posts) ? result.posts : []) {
      const post = admitted.get(raw.remoteId);
      if (!post || seen.has(raw.remoteId) || raw.kind === 'reply' || String(raw.authorHandle || '').replace(/^@/, '').toLowerCase() !== username) continue;
      const publishedMs = Date.parse(raw.remoteCreatedAt);
      const impressions = observationCount(raw.impressions);
      if (impressions === null || !Number.isFinite(publishedMs) || publishedMs !== Date.parse(post.remoteCreatedAt) || publishedMs > Date.parse(receivedAt)) continue;
      seen.add(raw.remoteId);
      rows.push({ id: randomUUID(), remoteId: raw.remoteId, source, publishedAt: new Date(publishedMs).toISOString(), receivedAt, impressions });
    }
  }
  if (!rows.length) return;
  const col = pick => rows.map(pick);
  await client.query(`INSERT INTO x_post_observations (id,account_id,remote_id,source,published_at,observed_at,impressions)
    SELECT t.id,$1,t.remote_id,t.source,t.published_at,t.observed_at,t.impressions FROM unnest(
      $2::uuid[],$3::text[],$4::text[],$5::timestamptz[],$6::timestamptz[],$7::integer[]
    ) AS t(id,remote_id,source,published_at,observed_at,impressions)
    ON CONFLICT (account_id,remote_id,source,observed_at) DO NOTHING`,
  [accountId,col(row => row.id),col(row => row.remoteId),col(row => row.source),col(row => row.publishedAt),col(row => row.receivedAt),col(row => row.impressions)]);
}

export async function addManualObservation(accountId, input, client = { query }) {
  // A supplied time is what the operator actually observed, not when saved.
  const observedMs = Date.parse(input.observedAt);
  if (!Number.isFinite(observedMs) || observedMs > Date.now()) throw new ServerError('Observation time cannot be in the future', { status: 400 });
  const { rows } = await client.query(`INSERT INTO x_post_observations (id,account_id,remote_id,source,published_at,observed_at,impressions,replies,reposts,bookmarks)
    SELECT $1,p.account_id,p.remote_id,'manual',p.remote_created_at,$4,$5,$6,$7,$8 FROM x_posts p
    WHERE p.account_id=$2 AND p.remote_id=$3 AND p.kind='post' AND p.remote_created_at <= $4::timestamptz
    ON CONFLICT (account_id,remote_id,source,observed_at) DO NOTHING RETURNING *`,
  [randomUUID(),accountId,input.remoteId,input.observedAt,input.impressions ?? null,input.replies ?? null,input.reposts ?? null,input.bookmarks ?? null]);
  if (!rows[0]) throw new ServerError('Choose a captured original post, an observation time after publication, and a time not already recorded', { status: 409 });
  return observationView(rows[0]);
}

export async function readAgeObservations(accountId, posts, nowMs, client = { query }) {
  const ids = posts.slice(0, AGE_POST_LIMIT).map(post => post.remoteId);
  if (!ids.length) return [];
  const { rows } = await client.query(`WITH candidates AS (
      SELECT * FROM x_post_observations WHERE account_id=$1 AND remote_id=ANY($2::text[]) AND observed_at <= $3::timestamptz
    ), ranked AS (
      SELECT id, row_number() OVER (PARTITION BY remote_id, w.target,
        CASE WHEN source='manual' THEN 'manual' ELSE 'browser' END
        ORDER BY abs(extract(epoch FROM observed_at-published_at)/3600 - w.target), observed_at DESC, id ASC) AS rank
      FROM candidates CROSS JOIN unnest($4::numeric[],$5::numeric[]) AS w(target,tolerance)
      WHERE abs(extract(epoch FROM observed_at-published_at)/3600 - w.target) <= w.tolerance
    ), recent AS (SELECT id FROM candidates ORDER BY observed_at DESC,id ASC LIMIT 20)
    SELECT c.* FROM candidates c JOIN (SELECT id FROM ranked WHERE rank=1 UNION SELECT id FROM recent) picked USING(id)`,
  [accountId,ids,new Date(nowMs).toISOString(),AGE_WINDOWS.map(window => window.targetHours),AGE_WINDOWS.map(window => window.toleranceHours)]);
  return rows.map(observationView);
}
