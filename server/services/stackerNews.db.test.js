import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { executeStackerNewsBrowserRead } from '../integrations/stackerNews/index.js';

// Stop both UPDATEs just before PostgreSQL executes them. On the old path this
// guarantees both callers already read the same stale configuration snapshot.
// The actual SQL, row locks, constraints and transactions remain real.
const gate = vi.hoisted(() => ({ table: null, waiting: [], release: null }));
const fetchWithTimeout = vi.hoisted(() => vi.fn());
const fetchAndNormalizeStackerNewsImage = vi.hoisted(() => vi.fn());
const screenUntrustedContent = vi.hoisted(() => vi.fn());
const jevBatchGate = vi.hoisted(() => vi.fn());
const runUntrustedContentAnalysis = vi.hoisted(() => vi.fn());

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
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout }));
vi.mock('./stackerNewsMedia.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, fetchAndNormalizeStackerNewsImage };
});
vi.mock('./untrustedContent.js', () => ({ jevBatchGate, screenUntrustedContent, runUntrustedContentAnalysis }));

const { createAccount, createAction, createTerritory, deleteAccount, getAccount, ingestItem, ingestItems, listItems, listTerritories, setAnalysisFeedback, syncAccount, updateAccount, updateActionState, updateTerritory } = await import('./stackerNews.js');
const { hashRemoteMediaUrl } = await import('./stackerNewsMedia.js');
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

  it('persists image_urls as JSONB arrays and handles null territory/timestamps across ingestItem and ingestItems', async () => {
    const isolatedAccount = await createAccount({ label: 'Batch ingest account', username: `batch_${randomUUID()}` });
    try {
      const isolatedTerritory = await createTerritory({ accountId: isolatedAccount.id, slug: 'example-batch' });
      const single = await ingestItem({
        accountId: isolatedAccount.id,
        territoryId: null,
        remoteId: 'single-img-1',
        kind: 'post',
        authorName: 'artist',
        title: 'Single with images',
        body: 'Body text',
        imageUrls: ['https://cdn.example.com/single-a.png', 'https://cdn.example.com/single-b.jpg'],
        remoteCreatedAt: null,
        remoteUpdatedAt: null,
      });
      await ingestItem({
        accountId: isolatedAccount.id,
        territoryId: null,
        remoteId: 'single-empty-1',
        kind: 'post',
        title: 'Single empty images',
        body: 'Plain body',
      });
      const batched = await ingestItems([
        {
          accountId: isolatedAccount.id,
          territoryId: isolatedTerritory.id,
          remoteId: 'batch-1',
          kind: 'post',
          title: 'Batch with territory',
          body: 'Batch body',
          imageUrls: ['https://cdn.example.com/batch-1.png'],
          remoteCreatedAt: '2026-08-06T10:00:00.000Z',
          remoteUpdatedAt: null,
          analysisPending: true,
        },
        {
          accountId: isolatedAccount.id,
          territoryId: null,
          remoteId: 'batch-null-territory',
          kind: 'comment',
          title: '',
          body: 'Null territory and timestamps',
          imageUrls: [],
          remoteCreatedAt: null,
          remoteUpdatedAt: null,
          analysisPending: false,
        },
        // Duplicate (accountId, remoteId) in the same batch must deduplicate and OR analysisPending.
        {
          accountId: isolatedAccount.id,
          territoryId: isolatedTerritory.id,
          remoteId: 'batch-1',
          kind: 'post',
          title: 'Batch with territory updated',
          body: 'Batch body v2',
          imageUrls: ['https://cdn.example.com/batch-1.png'],
          remoteCreatedAt: '2026-08-06T10:05:00.000Z',
          remoteUpdatedAt: '2026-08-06T10:06:00.000Z',
          analysisPending: false,
        },
      ]);

      expect(single.imageUrls).toEqual(['https://cdn.example.com/single-a.png', 'https://cdn.example.com/single-b.jpg']);
      expect(batched).toHaveLength(2);

      const rows = await query(
        `SELECT remote_id, territory_id, image_urls, jsonb_typeof(image_urls) AS image_urls_type,
                remote_created_at, remote_updated_at, analysis_pending, title
         FROM stacker_news_items
         WHERE account_id=$1
         ORDER BY remote_id ASC`,
        [isolatedAccount.id],
      );
      const byRemoteId = new Map(rows.rows.map((row) => [row.remote_id, row]));

      expect(byRemoteId.get('single-img-1')).toMatchObject({
        territory_id: null,
        image_urls: ['https://cdn.example.com/single-a.png', 'https://cdn.example.com/single-b.jpg'],
        image_urls_type: 'array',
        remote_created_at: null,
        remote_updated_at: null,
      });
      expect(byRemoteId.get('single-empty-1')).toMatchObject({
        territory_id: null,
        image_urls: [],
        image_urls_type: 'array',
      });
      expect(byRemoteId.get('batch-1')).toMatchObject({
        territory_id: isolatedTerritory.id,
        title: 'Batch with territory updated',
        image_urls: ['https://cdn.example.com/batch-1.png'],
        image_urls_type: 'array',
        analysis_pending: true,
      });
      expect(byRemoteId.get('batch-1').remote_created_at).toBeInstanceOf(Date);
      expect(byRemoteId.get('batch-1').remote_updated_at).toBeInstanceOf(Date);
      expect(byRemoteId.get('batch-null-territory')).toMatchObject({
        territory_id: null,
        image_urls: [],
        image_urls_type: 'array',
        remote_created_at: null,
        remote_updated_at: null,
        analysis_pending: false,
      });
    } finally {
      await query('DELETE FROM stacker_news_accounts WHERE id=$1', [isolatedAccount.id]);
    }
  });

  it('exercises page-level UNNEST item and media upserts through syncAccount against PostgreSQL', async () => {
    const isolatedAccount = await createAccount({
      label: 'Sync batch account',
      username: `sync_batch_${randomUUID()}`,
      enabled: true,
      monitoringEnabled: true,
      analysisEnabled: true,
      visionModel: 'llava',
    });
    try {
      const isolatedTerritory = await createTerritory({ accountId: isolatedAccount.id, slug: 'example-sync-batch' });
      const legacyReceivedAt = '2025-01-01T00:00:00.000Z';
      const legacyTitle = 'Legacy post';
      const legacyBody = 'Unchanged body from before image-aware hashing';
      const legacyHash = createHash('sha256').update(`${legacyTitle}\n${legacyBody}`).digest('hex');

      // Seed a pre-upgrade row with the legacy hash and an old received_at timestamp,
      // plus a row whose content will change during sync (with territory_id initially NULL).
      await query(
        `INSERT INTO stacker_news_items
         (id,account_id,territory_id,remote_id,kind,author_name,title,body,source_url,image_urls,content_hash,received_at,analysis_pending)
         VALUES
         ($1,$2,$3,'legacy-1','post','artist',$4,$5,'https://stacker.news/items/legacy-1','[]'::jsonb,$6,$7,FALSE),
         ($8,$2,NULL,'changed-1','post','artist','Editable post','Original body','https://stacker.news/items/changed-1','[]'::jsonb,$9,$7,FALSE)`,
        [
          randomUUID(), isolatedAccount.id, isolatedTerritory.id, legacyTitle, legacyBody, legacyHash, legacyReceivedAt,
          randomUUID(), createHash('sha256').update('Editable post\nOriginal body').digest('hex'),
        ],
      );

      const imgOne = 'https://cdn.example.com/sync-one.png';
      const imgTwo = 'https://cdn.example.com/sync-two.jpg';
      let failChangedAnalysis = true;
      let failSecondImage = true;

      jevBatchGate.mockImplementation(async () => ({ decided: new Map(), skipped: [], measure: vi.fn(async () => {}) }));
      screenUntrustedContent.mockImplementation(async ({ content }) => {
        if (failChangedAnalysis && content.includes('Edited body')) throw new Error('temporary screening outage');
        return { ok: true, safe: true };
      });
      fetchAndNormalizeStackerNewsImage.mockImplementation(async (url) => {
        if (url === imgTwo && failSecondImage) throw new Error('remote image timeout');
        return {
          base64: url === imgOne ? 'img-one-b64' : 'img-two-b64',
          sourceUrlHash: hashRemoteMediaUrl(url),
          contentHash: url === imgOne ? 'content-hash-1' : 'content-hash-2',
          mimeType: url === imgOne ? 'image/png' : 'image/jpeg',
          width: url === imgOne ? 640 : 800,
          height: url === imgOne ? 480 : 600,
          byteLength: url === imgOne ? 12_345 : 23_456,
        };
      });
      fetchWithTimeout.mockImplementation(async () => ({
        ok: true,
        json: async () => ({
          message: {
            content: JSON.stringify({
              classification: 'allowed', risk: 'low', summary: 'Visual check ok', findings: [], suggestedAction: 'none',
            }),
          },
        }),
      }));

      let pageItems = [
        // 1. Existing legacy-hash row: unchanged, must retain received_at and skip analysis.
        { id: 'legacy-1', title: legacyTitle, text: legacyBody, createdAt: '2026-08-06T09:00:00.000Z', user: { name: 'artist' } },
        // 2. Existing row with changed content: must update received_at, set analysis_pending=true, and attach territory_id.
        { id: 'changed-1', title: 'Editable post', text: 'Edited body', createdAt: null, updatedAt: null, user: { name: 'artist' } },
        // 3. New row with nonempty image_urls (markdown + direct image URL) and null updatedAt.
        {
          id: 'media-1', title: 'Artwork post', text: `Check ![one](${imgOne})`, url: imgTwo,
          createdAt: '2026-08-06T10:00:00.000Z', updatedAt: null, user: { name: 'painter' },
        },
        // 4. Duplicate remote_id on the same page: newest occurrence wins without ON CONFLICT self-collision.
        { id: 'dup-1', title: 'Dup older', text: 'Older copy', createdAt: '2026-08-06T08:00:00.000Z', user: { name: 'bob' } },
        { id: 'dup-1', title: 'Dup newer', text: 'Newer copy', createdAt: '2026-08-06T11:00:00.000Z', user: { name: 'bob' } },
      ];

      executeStackerNewsBrowserRead.mockImplementation(async (name, input = {}) => {
        if (name === 'me') return { me: { id: 'example-owner', name: isolatedAccount.username } };
        if (name === 'sub') return { sub: { name: isolatedTerritory.slug, userId: 'example-owner' } };
        if (input.cursor) return { items: { cursor: null, items: [] } };
        return { items: { cursor: null, items: pageItems } };
      });

      const firstSync = await syncAccount(isolatedAccount.id, { force: true });
      expect(firstSync).toMatchObject({ ingested: 4, analyzed: 2 });
      expect(firstSync.error).toContain('temporary screening outage');

      const firstRows = await query(
        `SELECT id, remote_id, territory_id, title, body, image_urls, jsonb_typeof(image_urls) AS image_urls_type,
                content_hash, remote_created_at, remote_updated_at, received_at, analysis_pending
         FROM stacker_news_items
         WHERE account_id=$1`,
        [isolatedAccount.id],
      );
      const firstByRemote = new Map(firstRows.rows.map((row) => [row.remote_id, row]));

      // Legacy row retained received_at, upgraded content_hash, stayed analysis_pending=false, and was not analyzed.
      const legacyRow = firstByRemote.get('legacy-1');
      expect(legacyRow.received_at.toISOString()).toBe(legacyReceivedAt);
      expect(legacyRow.content_hash).not.toBe(legacyHash);
      expect(legacyRow.analysis_pending).toBe(false);
      expect((await query('SELECT 1 FROM stacker_news_analyses WHERE item_id=$1', [legacyRow.id])).rowCount).toBe(0);

      // Changed row updated received_at, kept analysis_pending=true after failed analysis, and stored null timestamps.
      const changedRow = firstByRemote.get('changed-1');
      expect(changedRow.territory_id).toBe(isolatedTerritory.id);
      expect(changedRow.body).toBe('Edited body');
      expect(changedRow.remote_created_at).toBeNull();
      expect(changedRow.remote_updated_at).toBeNull();
      expect(changedRow.received_at.getTime()).toBeGreaterThan(Date.parse(legacyReceivedAt));
      expect(changedRow.analysis_pending).toBe(true);

      // Media item persisted nonempty image_urls as a JSONB array and both media rows (normalized + failed).
      const mediaItem = firstByRemote.get('media-1');
      expect(mediaItem.image_urls_type).toBe('array');
      expect(mediaItem.image_urls).toEqual([imgOne, imgTwo]);
      expect(mediaItem.remote_created_at).toBeInstanceOf(Date);
      expect(mediaItem.remote_updated_at).toBeNull();
      expect(mediaItem.analysis_pending).toBe(false);

      const firstMedia = await query(
        'SELECT source_url_hash, content_hash, mime_type, width, height, byte_length, status, error FROM stacker_news_media WHERE item_id=$1',
        [mediaItem.id],
      );
      const mediaByHash = new Map(firstMedia.rows.map((row) => [row.source_url_hash, row]));
      expect(firstMedia.rows).toHaveLength(2);
      expect(mediaByHash.get(hashRemoteMediaUrl(imgOne))).toMatchObject({
        content_hash: 'content-hash-1', mime_type: 'image/png', width: 640, height: 480, byte_length: 12_345, status: 'normalized', error: '',
      });
      expect(mediaByHash.get(hashRemoteMediaUrl(imgTwo))).toMatchObject({
        content_hash: '', mime_type: '', width: null, height: null, byte_length: null, status: 'failed', error: 'remote image timeout',
      });

      // Duplicate remote_id kept the newest occurrence.
      expect(firstByRemote.get('dup-1')).toMatchObject({ title: 'Dup newer', body: 'Newer copy', analysis_pending: false });

      // Second sync: changed-1 is now unchanged in content and analysis succeeds -> analysis_pending clears to false;
      // media-1 is edited and imgTwo now succeeds -> stacker_news_media ON CONFLICT DO UPDATE updates row in place.
      failChangedAnalysis = false;
      failSecondImage = false;
      pageItems = pageItems.map((entry) => (
        entry.id === 'media-1' ? { ...entry, text: `Updated ![one](${imgOne})` } : entry
      ));

      const secondSync = await syncAccount(isolatedAccount.id, { force: true });
      expect(secondSync).toMatchObject({ ingested: 4, analyzed: 2, error: '' });

      const changedAfter = await query('SELECT analysis_pending FROM stacker_news_items WHERE id=$1', [changedRow.id]);
      expect(changedAfter.rows[0].analysis_pending).toBe(false);

      const secondMedia = await query(
        'SELECT source_url_hash, content_hash, mime_type, width, height, byte_length, status, error FROM stacker_news_media WHERE item_id=$1',
        [mediaItem.id],
      );
      const updatedMediaByHash = new Map(secondMedia.rows.map((row) => [row.source_url_hash, row]));
      expect(secondMedia.rows).toHaveLength(2);
      expect(updatedMediaByHash.get(hashRemoteMediaUrl(imgTwo))).toMatchObject({
        content_hash: 'content-hash-2', mime_type: 'image/jpeg', width: 800, height: 600, byte_length: 23_456, status: 'normalized', error: '',
      });
    } finally {
      await query('DELETE FROM stacker_news_accounts WHERE id=$1', [isolatedAccount.id]);
    }
  });
});

afterAll(async () => { await close(); });
