/**
 * Postgres-backed check that the notification-resolve listener lookup and the
 * Automations activity listing are servable from the partial indexes (#17278).
 * Runs via `npm run test:db` (portos_test only).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { checkHealth, ensureSchema, close, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/githubNotificationsIndexes.db.test', dbReady, skipReason);

// Plan text with seq scans disabled: the index is usable only when the query's
// WHERE implies the partial predicate, which is what this pins.
async function planWithoutSeqScan(sql, params) {
  return withTransaction(async (client) => {
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query(`EXPLAIN ${sql}`, params);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  });
}

const indexTail = (def) => def.slice(def.indexOf(' USING '));
const planNodes = (node) => [node, ...(node.Plans ?? []).flatMap(planNodes)];

// Maps the temp copy's index names back to the shipped names they were cloned from.
async function shippedIndexAliases(client) {
  const { rows: shipped } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = 'github_notifications'`,
  );
  const { rows: copies } = await client.query(
    `SELECT indexname, indexdef FROM pg_indexes
     WHERE schemaname = (SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema())
       AND tablename = 'github_notifications'`,
  );
  return Object.fromEntries(shipped.flatMap((s) => {
    const copy = copies.find((c) => indexTail(c.indexdef) === indexTail(s.indexdef));
    return copy ? [[copy.indexname, s.indexname]] : [];
  }));
}

// Shadows the shared table in pg_temp with the shipped indexes and the rows `seed`
// inserts, so planner stats are deterministic. The temp table and its ANALYZE stats are
// dropped at commit (ON COMMIT DROP), so no rows or statistics reach portos_test.
// Seq scans are off so the chosen index is the one the query's WHERE clause makes usable.
async function withSeededNotifications(seed, run) {
  return withTransaction(async (client) => {
    await client.query('SET LOCAL search_path = pg_temp, public');
    await client.query('CREATE TEMP TABLE github_notifications (LIKE public.github_notifications INCLUDING ALL) ON COMMIT DROP');
    await seed(client);
    await client.query('ANALYZE github_notifications');
    await client.query('SET LOCAL enable_seqscan = off');
    return run(client, await shippedIndexAliases(client));
  });
}

describe.skipIf(!runDb)('github notification partial indexes (#17278)', () => {
  afterAll(async () => { await close(); });

  it('resolve-task lookup uses the partial handoff index', async () => {
    const targetTaskId = 'task-resolve-target';
    const lookupSql = `SELECT account_id, thread_id FROM github_notifications
      WHERE state = 'open' AND evidence->'handoff'->>'lane' = 'notification-resolve' AND evidence->'handoff'->>'taskId' = $1`;

    const { nodes, aliases, rows } = await withSeededNotifications(async (client) => {
      // Representative open notifications without a resolve handoff (would otherwise
      // make idx_github_notifications_open_updated compete with the handoff index).
      await client.query(
        `INSERT INTO github_notifications (account_id, thread_id, repo_full_name, gh_updated_at, state, evidence)
         SELECT 'acct-' || ((g % 3) + 1), 'open-' || g, 'octocat/repo-' || (g % 5),
                TIMESTAMPTZ '2026-10-01T00:00:00Z' + g * INTERVAL '1 minute', 'open', '{}'::jsonb
         FROM generate_series(1, 600) g`,
      );
      // Non-matching handoffs: another lane with the same taskId, a closed row with
      // the same taskId, and open resolve-lane rows for other taskIds.
      await client.query(
        `INSERT INTO github_notifications (account_id, thread_id, repo_full_name, gh_updated_at, state, evidence)
         VALUES
           ('acct-1', 'other-lane', 'octocat/repo-1', TIMESTAMPTZ '2026-10-02T00:00:00Z', 'open',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'pr-reviewer', 'taskId', $1::text))),
           ('acct-1', 'done-match', 'octocat/repo-1', TIMESTAMPTZ '2026-10-02T00:01:00Z', 'done',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'notification-resolve', 'taskId', $1::text))),
           ('acct-1', 'other-task-1', 'octocat/repo-1', TIMESTAMPTZ '2026-10-02T00:02:00Z', 'open',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'notification-resolve', 'taskId', 'task-other-1'))),
           ('acct-2', 'other-task-2', 'octocat/repo-2', TIMESTAMPTZ '2026-10-02T00:03:00Z', 'open',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'notification-resolve', 'taskId', 'task-other-2'))),
           ('acct-1', 'match-1', 'octocat/repo-1', TIMESTAMPTZ '2026-10-02T00:04:00Z', 'open',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'notification-resolve', 'taskId', $1::text))),
           ('acct-2', 'match-2', 'octocat/repo-2', TIMESTAMPTZ '2026-10-02T00:05:00Z', 'open',
            jsonb_build_object('handoff', jsonb_build_object('lane', 'notification-resolve', 'taskId', $1::text)))`,
        [targetTaskId],
      );
    }, async (client, indexAliases) => {
      const { rows: [{ 'QUERY PLAN': [{ Plan }] }] } = await client.query(`EXPLAIN (FORMAT JSON) ${lookupSql}`, [targetTaskId]);
      const { rows: matchedRows } = await client.query(`${lookupSql} ORDER BY account_id, thread_id`, [targetTaskId]);
      return { nodes: planNodes(Plan), aliases: indexAliases, rows: matchedRows };
    });

    const usedIndexes = nodes.map((n) => aliases[n['Index Name']] || n['Index Name']).filter(Boolean);
    expect(usedIndexes).toContain('idx_github_notifications_resolve_task');
    expect(usedIndexes).not.toContain('idx_github_notifications_open_updated');
    expect(nodes.map((n) => n['Node Type'])).not.toContain('Seq Scan');
    expect(rows).toEqual([
      { account_id: 'acct-1', thread_id: 'match-1' },
      { account_id: 'acct-2', thread_id: 'match-2' },
    ]);
  });

  it('automation activity listing uses the partial events index', async () => {
    const plan = await planWithoutSeqScan(
      `SELECT e.id FROM github_notification_events e
       WHERE e.actor = 'automation' AND e.kind = ANY($1::text[]) AND e.account_id = ANY($2::text[])
       ORDER BY e.created_at DESC, e.id DESC LIMIT $3`,
      [['done', 'handed-off'], ['acct-1'], 50],
    );
    expect(plan).toContain('idx_github_notification_events_automation');
  });

  it('open-lane reads use the open partial index', async () => {
    // Many closed rows and few open ones make the partial index the cheap path against
    // idx_github_notifications_account_updated, which also covers acct-1 without a predicate.
    const indexes = await withSeededNotifications(async (client) => {
      await client.query(
        `INSERT INTO github_notifications (account_id, thread_id, repo_full_name, gh_updated_at, state, unread, evidence)
         SELECT 'acct-' || ((g % 2) + 1), 'closed-' || g, 'octocat/repo-' || (g % 5),
                TIMESTAMPTZ '2026-10-01T00:00:00Z' + g * INTERVAL '1 minute', 'done', FALSE, '{}'::jsonb
         FROM generate_series(1, 800) g`,
      );
      await client.query(
        `INSERT INTO github_notifications (account_id, thread_id, repo_full_name, gh_updated_at, state, unread, evidence)
         SELECT 'acct-1', 'open-' || g, 'octocat/repo-' || (g % 5),
                TIMESTAMPTZ '2026-11-01T00:00:00Z' + g * INTERVAL '1 minute', 'open', TRUE, '{}'::jsonb
         FROM generate_series(1, 20) g`,
      );
    }, async (client, aliases) => {
      const { rows: [{ 'QUERY PLAN': [{ Plan }] }] } = await client.query(
        `EXPLAIN (FORMAT JSON) SELECT * FROM github_notifications WHERE account_id = ANY($1::text[]) AND state = 'open' AND unread
         ORDER BY gh_updated_at DESC LIMIT 100`,
        [['acct-1']],
      );
      return planNodes(Plan).map((n) => aliases[n['Index Name']] || n['Index Name']).filter(Boolean);
    });
    expect(indexes).toContain('idx_github_notifications_open_updated');
    expect(indexes).not.toContain('idx_github_notifications_account_updated');
  });

  it('per-repo thread counts use the account+repo index', async () => {
    const plan = await planWithoutSeqScan(
      'SELECT repo_full_name, COUNT(*)::int AS n FROM github_notifications WHERE account_id = $1 AND repo_full_name = ANY($2::text[]) GROUP BY repo_full_name',
      ['acct-1', ['o/r']],
    );
    expect(plan).toContain('idx_github_notifications_account_repo');
  });

  it('audit change listing uses the account index', async () => {
    const plan = await planWithoutSeqScan(
      'SELECT * FROM github_notification_audit_changes WHERE account_id = ANY($1::text[]) ORDER BY applied_at DESC, id DESC LIMIT 100',
      [['acct-1']],
    );
    expect(plan).toContain('idx_github_notification_audit_changes_account');
  });

  it('inbox counts evaluate mutes with one join and no correlated SubPlans', async () => {
    const plan = await planWithoutSeqScan(
      `SELECT COUNT(*) FILTER (WHERE NOT muted_in_portos)::int
       FROM (SELECT n.*, (NOT n.suspect AND m.account_id IS NOT NULL) AS muted_in_portos
         FROM github_notifications n
         LEFT JOIN github_notification_mutes m ON m.account_id = n.account_id
           AND m.repo_full_name = lower(n.repo_full_name) AND m.reason = n.reason
         WHERE n.account_id = ANY($1::text[])) github_notifications`,
      [['acct-1']],
    );
    expect(plan).not.toContain('SubPlan');
  });

  it('index definitions exist', async () => {
    const { rows } = await query(`SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_github_notifications_resolve_task','idx_github_notification_events_automation','idx_github_notifications_open_updated','idx_github_notifications_account_repo','idx_github_notification_audit_changes_account')`);
    expect(rows).toHaveLength(5);
  });
});
