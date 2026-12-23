import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { executeStackerNewsBrowserRead } from '../integrations/stackerNews/index.js';

// Stop both UPDATEs just before PostgreSQL executes them. On the old path this
// guarantees both callers already read the same stale configuration snapshot.
// The actual SQL, row locks, constraints and transactions remain real.
const gate = vi.hoisted(() => ({ table: null, waiting: [], release: null }));
vi.mock('../lib/db.js', async (importOriginal) => {
  const actual = await importOriginal();
  const execute = async (run, sql, params) => {
    if (gate.table && sql.startsWith(`UPDATE ${gate.table} SET`)) {
      await new Promise((resolve) => {
        gate.waiting.push(resolve);
        if (gate.waiting.length === 2) gate.release();
      });
    }
    return run(sql, params);
  };
  return {
    ...actual,
    query: (sql, params) => execute(actual.query, sql, params),
    withTransaction: (work) => actual.withTransaction((client) => work({
      query: (sql, params) => execute(client.query.bind(client), sql, params),
    })),
  };
});
vi.mock('../integrations/stackerNews/index.js', () => ({
  executeStackerNewsOperation: vi.fn(), executeStackerNewsBrowserRead: vi.fn(), stackerNewsCapabilities: {},
}));

const { createAccount, createAction, createTerritory, deleteAccount, getAccount, ingestItem, listItems, listTerritories, setAnalysisFeedback, syncAccount, updateAccount, updateActionState, updateTerritory } = await import('./stackerNews.js');
const health = await checkHealth().catch(() => ({ connected: false }));
const ready = requireDbOrSkip('stackerNews.db.test', health.connected, 'test database unavailable');
let accountId;
let territoryId;

async function overlap(table, work) {
  gate.table = table;
  gate.waiting = [];
  gate.release = () => {
    gate.table = null;
    gate.waiting.forEach((resolve) => resolve());
  };
  try {
    await work();
  } finally {
    gate.release();
  }
}

describe.skipIf(!ready)('Stacker News configuration integrity', () => {
  beforeAll(async () => {
    await ensureSchema();
    const account = await createAccount({ label: 'Example account', username: `example_${randomUUID()}` });
    accountId = account.id;
    territoryId = (await createTerritory({ accountId, slug: 'example-art' })).id;
  });

  afterAll(async () => {
    if (accountId) await query('DELETE FROM stacker_news_accounts WHERE id=$1', [accountId]);
  });

  it('preserves disjoint concurrent account PATCHes, including false and empty values', async () => {
    await updateAccount(accountId, { enabled: true, textModel: 'example-model' });
    await overlap('stacker_news_accounts', () => Promise.all([
      updateAccount(accountId, { label: 'Updated account', textModel: '' }),
      updateAccount(accountId, { enabled: false, syncItemLimit: 17 }),
    ]));
    expect(await getAccount(accountId)).toMatchObject({
      label: 'Updated account', textModel: '', enabled: false, syncItemLimit: 17,
    });
  });

  it('preserves concurrent territory edits and distinguishes omitted monitoring from null', async () => {
    await updateTerritory(territoryId, { monitoringEnabled: true, isOwned: true });
    await overlap('stacker_news_territories', () => Promise.all([
      updateTerritory(territoryId, { label: 'Updated territory', isOwned: false }),
      updateTerritory(territoryId, { monitoringEnabled: null, inheritAccountRules: false }),
    ]));
    await updateTerritory(territoryId, { rules: {} });
    expect((await listTerritories(accountId))[0]).toMatchObject({
      label: 'Updated territory', isOwned: false, monitoringEnabled: null, inheritAccountRules: false,
    });
  });

  it('preserves refreshed remote evidence on edits and clears it only on an actual rename', async () => {
    const evidence = { ownershipVerified: true, name: 'example-art' };
    await query('UPDATE stacker_news_territories SET remote_settings=$2,remote_refreshed_at=NOW() WHERE id=$1', [territoryId, evidence]);
    const sameSlug = await updateTerritory(territoryId, { slug: 'example-art', label: '' });
    expect(sameSlug.remoteSettings).toEqual(evidence);
    expect(sameSlug.remoteRefreshedAt).not.toBeNull();
    const renamed = await updateTerritory(territoryId, { slug: 'example-new-art' });
    expect(renamed.remoteSettings).toEqual({});
    expect(renamed.remoteRefreshedAt).toBeNull();
  });

  it('returns null for deleted targets without attempting a credential write', async () => {
    const missingId = randomUUID();
    expect(await updateAccount(missingId, { apiKey: 'example-key' })).toBeNull();
    expect(await updateTerritory(missingId, { slug: 'example-missing' })).toBeNull();
  });

  it('returns the newest analysis feedback with the item list and cascades an account delete', async () => {
    const account = await createAccount({ label: 'Cascade account', username: `example_${randomUUID()}` });
    // Seed the credential row directly: saveCredential would write the vault key into the live .env.
    await query("INSERT INTO stacker_news_credentials (account_id, api_key_enc) VALUES ($1, 'example-ciphertext')", [account.id]);
    const analysisFor = async (itemId, stage, createdAt) => {
      const id = randomUUID();
      await query(
        `INSERT INTO stacker_news_analyses (id,item_id,stage,source_content_hash,created_at) VALUES ($1,$2,$3,'example-hash',$4)`,
        [id, itemId, stage, createdAt],
      );
      return id;
    };
    const [{ id: itemId }, { id: otherItemId }] = await Promise.all(['1', '2'].map((remoteId) => ingestItem({
      accountId: account.id, remoteId, kind: 'post', authorName: 'example_author', title: `Example ${remoteId}`, body: 'Example body',
    })));
    await analysisFor(itemId, 'ingress', '2026-01-01T00:00:00Z');
    const policyId = await analysisFor(itemId, 'policy', '2026-01-01T00:01:00Z');
    await analysisFor(otherItemId, 'policy', '2026-01-01T00:02:00Z');
    expect(await setAnalysisFeedback(policyId, 'note')).toMatchObject({ id: policyId, accountId: account.id, moderatorFeedback: 'note' });
    const items = await listItems(account.id);
    expect(items.find((item) => item.id === itemId).latestAnalysis).toMatchObject({ id: policyId, stage: 'policy', moderatorFeedback: 'note' });
    expect(items.find((item) => item.id === otherItemId).latestAnalysis.moderatorFeedback).toBe('');

    expect(await deleteAccount(account.id)).toBe(true);
    for (const [table, column] of [['stacker_news_credentials', 'account_id'], ['stacker_news_items', 'account_id']]) {
      expect((await query(`SELECT 1 FROM ${table} WHERE ${column}=$1`, [account.id])).rowCount).toBe(0);
    }
    expect((await query('SELECT 1 FROM stacker_news_analyses WHERE id=$1', [policyId])).rowCount).toBe(0);
  });

  it('returns only an expired approval to review', async () => {
    const item = await ingestItem({ accountId, remoteId: 'approval-1', kind: 'post', title: 'Example', body: 'Example body' });
    const { id } = await createAction({ accountId, itemId: item.id, kind: 'draft_comment', payload: { body: 'Example reply' } });
    // Only an approval can be re-submitted, and only an old one.
    expect(await updateActionState(id, 'pending_review')).toBeNull();
    expect(await updateActionState(id, 'approved')).toMatchObject({ state: 'approved' });
    expect(await updateActionState(id, 'pending_review')).toBeNull();
    await query("UPDATE stacker_news_actions SET approved_at=NOW() - INTERVAL '25 hours' WHERE id=$1", [id]);
    expect(await updateActionState(id, 'pending_review')).toMatchObject({ state: 'pending_review', approvedAt: null });
    expect(await updateActionState(id, 'approved')).toMatchObject({ state: 'approved' });
  });

  it('keeps an item pending analysis across a later unchanged ingest', async () => {
    const stored = (remoteId) => query('SELECT analysis_pending FROM stacker_news_items WHERE account_id=$1 AND remote_id=$2', [accountId, remoteId])
      .then((result) => result.rows[0].analysis_pending);
    const post = { accountId, remoteId: 'pending-1', kind: 'post', title: 'Example', body: 'Example body' };
    await ingestItem(post);
    expect(await stored('pending-1')).toBe(false);
    await ingestItem({ ...post, body: 'Edited body', analysisPending: true });
    await ingestItem({ ...post, body: 'Edited body' });
    expect(await stored('pending-1')).toBe(true);
  });

  it('records when a sync failed and clears it on the next clean run', async () => {
    executeStackerNewsBrowserRead.mockResolvedValue({ me: null });
    await expect(syncAccount(accountId, { force: true })).rejects.toThrow('does not match configured account');
    const failed = await getAccount(accountId);
    expect(failed.lastError).toContain('does not match configured account');
    expect(failed.lastErrorAt).toBeInstanceOf(Date);

    const { username } = failed;
    executeStackerNewsBrowserRead.mockImplementation(async (name) => {
      if (name === 'me') return { me: { id: 'example-owner', name: username } };
      if (name === 'sub') return { sub: { userId: 'example-owner' } };
      return { items: { cursor: null, items: [] } };
    });
    await syncAccount(accountId, { force: true });
    expect(await getAccount(accountId)).toMatchObject({ lastError: '', lastErrorAt: null, lastSyncAt: expect.any(Date) });
  });

  it('discards provider data fetched for a territory renamed during sync', async () => {
    const account = await getAccount(accountId);
    const previous = (await listTerritories(accountId))[0];
    executeStackerNewsBrowserRead.mockImplementation(async (name) => {
      if (name === 'me') return { me: { id: 'example-owner', name: account.username } };
      if (name === 'sub') {
        await updateTerritory(territoryId, { slug: 'example-renamed-during-sync' });
        return { sub: { name: previous.slug, userId: 'example-owner' } };
      }
      throw new Error('Old-slug items must not be read after a rename');
    });
    expect(await syncAccount(accountId, { force: true })).toMatchObject({ ingested: 0 });
    expect((await listTerritories(accountId))[0]).toMatchObject({
      slug: 'example-renamed-during-sync', remoteSettings: {}, remoteRefreshedAt: null,
    });
  });
});

afterAll(async () => { await close(); });
