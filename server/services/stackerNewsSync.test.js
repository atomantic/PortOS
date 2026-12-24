import { beforeEach, describe, expect, it, vi } from 'vitest';

const accountId = '00000000-0000-4000-8000-000000000001';
const territoryId = '00000000-0000-4000-8000-000000000002';
let accountRow = {};
let credentialRows = [];
const query = vi.fn(async (sql) => {
  if (sql.startsWith('SELECT * FROM stacker_news_accounts')) return { rows: [accountRow] };
  if (sql.startsWith('SELECT api_key_enc')) return { rows: credentialRows };
  if (sql.startsWith('SELECT * FROM stacker_news_territories')) return { rows: [{ id: territoryId, account_id: accountId, slug: 'art', label: 'Art', is_owned: true, monitoring_enabled: true, inherit_account_rules: true, rules: {}, remote_settings: {} }] };
  if (sql.startsWith('SELECT remote_id,content_hash,analysis_pending')) return { rows: [] };
  if (sql.includes('INSERT INTO stacker_news_items')) return { rows: [{ id: '00000000-0000-4000-8000-000000000003', account_id: accountId, territory_id: territoryId, remote_id: '42', kind: 'post', author_name: 'artist', title: 'Example work', body: 'A post', source_url: 'https://stacker.news/items/42', image_urls: [], content_hash: 'hash', received_at: new Date() }] };
  return { rows: [], rowCount: 1 };
});
const itemsPage = (cursor) => cursor
  ? { items: { cursor: null, items: [] } }
  : { items: { cursor: 'page-2', items: [{ id: '42', title: 'Example work', text: 'A post', user: { name: 'artist' } }] } };
const executeStackerNewsOperation = vi.fn(async (name, input) => {
  if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
  if (name === 'sub') return { sub: { name: 'art', userId: 'owner-1' } };
  return itemsPage(input.cursor);
});
const browserRead = async (name, input = {}) => {
  if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
  if (name === 'sub') return { sub: { name: 'art', userId: 'owner-1' } };
  return itemsPage(input.cursor);
};
const executeStackerNewsBrowserRead = vi.fn(browserRead);
vi.mock('../lib/db.js', () => ({ query, withTransaction: vi.fn() }));
vi.mock('../lib/vaultCrypto.js', () => ({ decryptValue: () => 'api-key', encryptValue: vi.fn(), ensureVaultKey: vi.fn() }));
vi.mock('../integrations/stackerNews/index.js', () => ({ executeStackerNewsOperation, executeStackerNewsBrowserRead, stackerNewsCapabilities: {} }));
// Screening is the one step analysis cannot continue without; a block ends it
// with a deterministic policy verdict, so no test here reaches a model.
const screenUntrustedContent = vi.fn(async () => ({ ok: false, code: 'untrusted-content-blocked' }));
vi.mock('./untrustedContent.js', () => ({ screenUntrustedContent, jevBatchGate: vi.fn(), runUntrustedContentAnalysis: vi.fn() }));
const { listItems, syncAccount, verifyConnection } = await import('./stackerNews.js');

const baseAccount = { id: accountId, label: 'Example', username: 'example_user', enabled: true, monitoring_enabled: false, monitoring_interval_minutes: 30, analysis_enabled: false, text_model: '', vision_model: '', rules: {}, policy_version: 'v1' };

describe('Stacker News sync', () => {
  beforeEach(() => {
    query.mockClear();
    executeStackerNewsOperation.mockClear();
    executeStackerNewsBrowserRead.mockReset().mockImplementation(browserRead);
    accountRow = { ...baseAccount, read_transport: 'api' };
    credentialRows = [{ api_key_enc: 'ciphertext' }];
  });

  it('paginates named reads, verifies ownership, and ingests without analyzing when analysis is off', async () => {
    await expect(syncAccount(accountId, { force: true })).resolves.toMatchObject({ ingested: 1, analyzed: 0, transport: 'api' });
    const itemCalls = executeStackerNewsOperation.mock.calls.filter(([name]) => name === 'items');
    expect(itemCalls).toHaveLength(2);
    expect(itemCalls[0][1]).toMatchObject({ sub: 'art', cursor: null });
    expect(itemCalls[1][1]).toMatchObject({ sub: 'art', cursor: 'page-2' });
    expect(query.mock.calls.some(([sql, params]) => sql.startsWith('UPDATE stacker_news_territories') && params[1].ownershipVerified === true)).toBe(true);
  });

  it('honors a territory monitoring opt-in when account monitoring is off', async () => {
    await expect(syncAccount(accountId)).resolves.toMatchObject({ skipped: false, ingested: 1 });
    expect(executeStackerNewsOperation).toHaveBeenCalledWith('sub', expect.objectContaining({ name: 'art' }), 'api-key');
  });

  it.each(['skips', 'fails'])('runs one forced sync after an overlapping scheduled sync %s', async (outcome) => {
    accountRow.enabled = false;
    const scheduledAccount = Promise.withResolvers();
    query.mockImplementationOnce(() => scheduledAccount.promise);
    const scheduled = syncAccount(accountId);
    const manual = syncAccount(accountId, { force: true });
    const concurrentManual = syncAccount(accountId, { force: true });
    const results = Promise.allSettled([scheduled, manual, concurrentManual]);

    expect(query).toHaveBeenCalledTimes(1);
    expect(executeStackerNewsOperation).not.toHaveBeenCalled();

    const failure = new Error('Scheduled account read failed');
    if (outcome === 'fails') scheduledAccount.reject(failure);
    else scheduledAccount.resolve({ rows: [accountRow] });

    const [scheduledResult, ...manualResults] = await results;
    if (outcome === 'fails') {
      expect(scheduledResult).toEqual({ status: 'rejected', reason: failure });
    } else {
      expect(scheduledResult).toMatchObject({ status: 'fulfilled', value: { skipped: true, reason: 'monitoring_disabled' } });
    }
    for (const result of manualResults) {
      expect(result).toMatchObject({ status: 'fulfilled', value: {
        skipped: false, transport: 'api', username: 'example_user', territories: 1,
        ingested: 1, analyzed: 0, newestItemLimit: 30,
      } });
    }
    expect(executeStackerNewsOperation.mock.calls.filter(([name]) => name === 'me')).toHaveLength(1);
  });

  // Stacker News grants API keys on request only, so the default install has no
  // key at all — reads must still work through the signed-in pinned browser.
  it('syncs with no API key stored by reading through the pinned browser', async () => {
    accountRow = { ...baseAccount };
    credentialRows = [];
    await expect(syncAccount(accountId, { force: true })).resolves.toMatchObject({ ingested: 1, transport: 'browser' });
    expect(executeStackerNewsOperation).not.toHaveBeenCalled();
    const itemCalls = executeStackerNewsBrowserRead.mock.calls.filter(([name]) => name === 'items');
    expect(itemCalls.map(([, input]) => input.cursor)).toEqual([null, 'page-2']);
  });

  // The browser identity extractor's profile-link fallback has no user ID, and a
  // territory page can omit one too — two absences must not certify ownership.
  it('refuses to verify ownership when either side has no user ID', async () => {
    accountRow = { ...baseAccount };
    credentialRows = [];
    executeStackerNewsBrowserRead.mockImplementation(async (name, input = {}) => {
      if (name === 'me') return { me: { id: null, name: 'example_user' } };
      if (name === 'sub') return { sub: { name: 'art', userId: null } };
      return itemsPage(input.cursor);
    });
    await syncAccount(accountId, { force: true });
    expect(query.mock.calls.some(([sql, params]) => sql.startsWith('UPDATE stacker_news_territories') && params[1].ownershipVerified === false)).toBe(true);
  });

  it('still refuses an API-transport account with no key', async () => {
    credentialRows = [];
    await expect(syncAccount(accountId, { force: true })).rejects.toThrow('Stacker News API key is not configured');
  });

  it('resolves the signed-in username with no key, and can be forced onto the API', async () => {
    accountRow = { ...baseAccount };
    credentialRows = [];
    await expect(verifyConnection(accountId)).resolves.toMatchObject({ configured: true, connected: true, transport: 'browser', username: 'example_user', matchesConfigured: true });
    await expect(verifyConnection(accountId, { transport: 'api' })).resolves.toMatchObject({ configured: false, connected: false, transport: 'api' });
    credentialRows = [{ api_key_enc: 'ciphertext' }];
    await expect(verifyConnection(accountId, { transport: 'api' })).resolves.toMatchObject({ configured: true, transport: 'api', username: 'example_user' });
  });

  it('limits each territory sync to the configured newest-item cap and reports it', async () => {
    accountRow = { ...baseAccount, read_transport: 'api', sync_item_limit: 1 };
    await expect(syncAccount(accountId, { force: true })).resolves.toMatchObject({ ingested: 1, newestItemLimit: 1 });
    const itemCalls = executeStackerNewsOperation.mock.calls.filter(([name]) => name === 'items');
    expect(itemCalls).toHaveLength(1);
    expect(itemCalls[0][1]).toMatchObject({ limit: 1 });
  });

  it('captures a direct image URL from an image-first item for the vision stage', async () => {
    executeStackerNewsOperation.mockImplementation(async (name, input) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      if (name === 'sub') return { sub: { name: 'art', userId: 'owner-1' } };
      if (input.cursor) return { items: { cursor: null, items: [] } };
      return { items: { cursor: null, items: [{ id: '42', createdAt: '2026-08-06T10:00:00.000Z', title: 'Fresh artwork', text: '', url: 'https://cdn.example.com/artwork.png', user: { name: 'artist' } }] } };
    });
    await syncAccount(accountId, { force: true });
    const insert = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO stacker_news_items'));
    expect(JSON.parse(insert[1][9][0])).toEqual(['https://cdn.example.com/artwork.png']);
  });

  it('requests newest source items first and exposes the latest persisted analysis', async () => {
    const latestAnalysis = {
      id: '00000000-0000-4000-8000-000000000004',
      stage: 'policy',
      provider: 'deterministic',
      model: '',
      status: 'completed',
      source_content_hash: 'hash',
      rules_hash: 'rules-hash',
      policy_version: 'v1',
      result: { classification: 'review' },
      created_at: new Date('2026-08-06T10:01:00.000Z'),
    };
    query.mockImplementationOnce(async (sql, params) => {
      expect(sql).toContain('ORDER BY i.remote_created_at DESC NULLS LAST');
      expect(sql).toContain('PARTITION BY territory_id');
      expect(sql).toContain('queue_rank <= COALESCE');
      expect(params).toEqual([accountId, 30]);
      return {
        rows: [{
          id: '00000000-0000-4000-8000-000000000003',
          account_id: accountId,
          territory_id: territoryId,
          remote_id: '42',
          kind: 'post',
          author_name: 'artist',
          title: 'Fresh artwork',
          body: '',
          source_url: 'https://stacker.news/items/42',
          image_urls: ['https://cdn.example.com/artwork.png'],
          content_hash: 'hash',
          remote_created_at: new Date('2026-08-06T10:00:00.000Z'),
          remote_updated_at: null,
          received_at: new Date('2026-08-06T10:00:01.000Z'),
          created_at: new Date('2026-08-06T10:00:01.000Z'),
          latest_analysis_id: latestAnalysis.id,
          latest_analysis_stage: latestAnalysis.stage,
          latest_analysis_provider: latestAnalysis.provider,
          latest_analysis_model: latestAnalysis.model,
          latest_analysis_status: latestAnalysis.status,
          latest_analysis_source_content_hash: latestAnalysis.source_content_hash,
          latest_analysis_rules_hash: latestAnalysis.rules_hash,
          latest_analysis_policy_version: latestAnalysis.policy_version,
          latest_analysis_result: latestAnalysis.result,
          latest_analysis_moderator_feedback: 'Too harsh on a first post',
          latest_analysis_created_at: latestAnalysis.created_at,
        }],
      };
    });

    await expect(listItems(accountId)).resolves.toMatchObject([{
      remoteId: '42',
      latestAnalysis: {
        stage: 'policy',
        result: { classification: 'review' },
        moderatorFeedback: 'Too harsh on a first post',
      },
    }]);
  });

  // An install that synced BEFORE the image-aware digest landed has legacy hashes
  // in every stacker_news_items row. If those no longer compare equal, the first
  // sync after upgrading treats the whole back catalogue as changed: it re-runs
  // analysis on every item and re-stamps received_at, re-sorting the triage list.
  it('treats a legacy-digest row as unchanged so an upgrade does not re-analyze the back catalogue', async () => {
    const { createHash } = await import('node:crypto');
    // The pre-image-aware digest: sha256 over `${title}\n${body}` with no envelope.
    const legacyHash = createHash('sha256').update('Example work\nA post').digest('hex');
    accountRow = { ...baseAccount, read_transport: 'api', analysis_enabled: true };
    // `beforeEach` only mockClear()s this one, so pin the page explicitly rather
    // than inheriting whatever a prior test's mockImplementation left behind —
    // the hash under test is derived from the item's title/body.
    executeStackerNewsOperation.mockImplementation(async (name, input) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      if (name === 'sub') return { sub: { name: 'art', userId: 'owner-1' } };
      return itemsPage(input.cursor);
    });
    query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT * FROM stacker_news_accounts')) return { rows: [accountRow] };
      if (sql.startsWith('SELECT api_key_enc')) return { rows: credentialRows };
      if (sql.startsWith('SELECT * FROM stacker_news_territories')) return { rows: [{ id: territoryId, account_id: accountId, slug: 'art', label: 'Art', is_owned: true, monitoring_enabled: true, inherit_account_rules: true, rules: {}, remote_settings: {} }] };
      // A row stored before this upgrade: no analysis, and nothing marked pending.
      if (sql.startsWith('SELECT remote_id,content_hash,analysis_pending')) return { rows: [{ remote_id: '42', content_hash: legacyHash, analysis_pending: false }] };
      if (sql.includes('INSERT INTO stacker_news_items')) return { rows: [{ id: '00000000-0000-4000-8000-000000000003', account_id: accountId, territory_id: territoryId, remote_id: '42', kind: 'post', author_name: 'artist', title: 'Example work', body: 'A post', source_url: 'https://stacker.news/items/42', image_urls: [], content_hash: 'hash', received_at: new Date() }] };
      return { rows: [], rowCount: 1 };
    });

    await expect(syncAccount(accountId)).resolves.toMatchObject({ ingested: 1, analyzed: 0 });

    // The batch upsert must also tell Postgres the row is unchanged, or received_at is
    // re-stamped even though analysis was skipped.
    const upsert = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO stacker_news_items'));
    expect(upsert[0]).toContain('stacker_news_items.content_hash IN');
    expect(upsert[0]).toContain('incoming.legacy_hash');
    expect(upsert[1]).toHaveLength(15);
    expect(upsert[1][13]).toEqual([legacyHash]);
    expect(upsert[1][14]).toEqual([false]);
  });

  it('batches a page of N items into exactly 1 SELECT and 1 deduplicated UNNEST upsert', async () => {
    const pageItems = [
      { id: '101', title: 'Item 101', text: 'Body 101', createdAt: '2026-08-06T10:05:00.000Z', user: { name: 'a' } },
      { id: '102', title: 'Item 102', text: 'Body 102', createdAt: '2026-08-06T10:04:00.000Z', user: { name: 'b' } },
      { id: '103', title: 'Item 103', text: 'Body 103', createdAt: '2026-08-06T10:03:00.000Z', user: { name: 'c' } },
      { id: '104', title: 'Item 104', text: 'Body 104', createdAt: '2026-08-06T10:02:00.000Z', user: { name: 'd' } },
      { id: '105', title: 'Item 105', text: 'Body 105', createdAt: '2026-08-06T10:01:00.000Z', user: { name: 'e' } },
      // Duplicate remote_id on the same page must be deduplicated before ON CONFLICT DO UPDATE.
      { id: '102', title: 'Item 102 older dup', text: 'Body 102 dup', createdAt: '2026-08-06T10:00:00.000Z', user: { name: 'b' } },
    ];
    executeStackerNewsOperation.mockImplementation(async (name, input) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      if (name === 'sub') return { sub: { name: 'art', userId: 'owner-1' } };
      if (input.cursor) return { items: { cursor: null, items: [] } };
      return { items: { cursor: null, items: pageItems } };
    });
    query.mockImplementation(async (sql, params = []) => {
      if (sql.startsWith('SELECT * FROM stacker_news_accounts')) return { rows: [accountRow] };
      if (sql.startsWith('SELECT api_key_enc')) return { rows: credentialRows };
      if (sql.startsWith('SELECT * FROM stacker_news_territories')) return { rows: [{ id: territoryId, account_id: accountId, slug: 'art', label: 'Art', is_owned: true, monitoring_enabled: true, inherit_account_rules: true, rules: {}, remote_settings: {} }] };
      if (sql.startsWith('SELECT remote_id,content_hash,analysis_pending')) return { rows: [] };
      if (sql.includes('INSERT INTO stacker_news_items')) {
        return {
          rows: params[0].map((id, index) => ({
            id, account_id: params[1][index], territory_id: params[2][index], remote_id: params[3][index],
            kind: params[4][index], author_name: params[5][index], title: params[6][index], body: params[7][index],
            source_url: params[8][index], image_urls: JSON.parse(params[9][index]), content_hash: params[10][index],
            received_at: new Date(),
          })),
        };
      }
      return { rows: [], rowCount: 1 };
    });

    await expect(syncAccount(accountId, { force: true })).resolves.toMatchObject({ ingested: 5, analyzed: 0 });

    const itemSelects = query.mock.calls.filter(([sql]) => sql.startsWith('SELECT remote_id,content_hash,analysis_pending'));
    const itemInserts = query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO stacker_news_items'));
    expect(itemSelects).toHaveLength(1);
    expect(itemSelects[0][0]).toContain('remote_id = ANY($2::text[])');
    expect(itemSelects[0][1]).toEqual([accountId, ['101', '102', '103', '104', '105']]);
    expect(itemInserts).toHaveLength(1);
    expect(itemInserts[0][0]).toContain('UNNEST(');
    expect(itemInserts[0][1][3]).toEqual(['101', '102', '103', '104', '105']);
  });
});

// The failures a scheduled run must leave visible on the account (#25521).
describe('Stacker News sync failures', () => {
  const slugs = ['art', 'music', 'film'];
  const territoryRows = slugs.map((slug, index) => ({
    id: `00000000-0000-4000-8000-00000000001${index}`, account_id: accountId, slug, label: slug, is_owned: false,
    monitoring_enabled: true, inherit_account_rules: true, rules: {}, remote_settings: {},
  }));
  let items;
  let territories;
  let accountWrites;

  // Just enough of the item table to carry content and the pending flag from one
  // sync to the next.
  const storage = async (sql, params = []) => {
    if (sql.startsWith('SELECT * FROM stacker_news_accounts')) return { rows: [accountRow] };
    if (sql.startsWith('SELECT api_key_enc')) return { rows: credentialRows };
    if (sql.startsWith('SELECT * FROM stacker_news_territories')) return { rows: territories };
    if (sql.startsWith('SELECT remote_id,content_hash,analysis_pending')) {
      const requestedIds = Array.isArray(params[1]) ? params[1] : [params[1]];
      return { rows: requestedIds.filter((remoteId) => items.has(remoteId)).map((remoteId) => items.get(remoteId)) };
    }
    if (sql.includes('INSERT INTO stacker_news_items')) {
      const rows = params[0].map((id, index) => {
        const remoteId = params[3][index];
        const previous = items.get(remoteId);
        const row = {
          id: previous?.id ?? id,
          account_id: params[1][index],
          territory_id: params[2][index],
          remote_id: remoteId,
          title: params[6][index],
          body: params[7][index],
          image_urls: JSON.parse(params[9][index]),
          content_hash: params[10][index],
          analysis_pending: Boolean(previous?.analysis_pending || params[14][index]),
        };
        items.set(row.remote_id, row);
        return row;
      });
      return { rows };
    }
    const byId = [...items.values()].find((row) => row.id === params[0]);
    if (sql.startsWith('SELECT * FROM stacker_news_items') || sql.startsWith('SELECT content_hash FROM')) return { rows: byId ? [byId] : [] };
    if (sql.startsWith('UPDATE stacker_news_items SET analysis_pending=FALSE') && byId?.content_hash === params[1]) byId.analysis_pending = false;
    if (sql.startsWith('UPDATE stacker_news_accounts')) accountWrites.push({ sql, params });
    return { rows: [], rowCount: 1 };
  };
  const readCommunities = (failing = {}) => async (name, input = {}) => {
    if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
    if (failing[input.name ?? input.sub]) throw new Error(failing[input.name ?? input.sub]);
    if (name === 'sub') return { sub: { name: input.name, userId: 'owner-1' } };
    return { items: { cursor: null, items: [{ id: `${input.sub}-1`, title: `Example ${input.sub}`, text: 'A post', user: { name: 'artist' } }] } };
  };

  beforeEach(() => {
    items = new Map();
    territories = territoryRows;
    accountWrites = [];
    accountRow = { ...baseAccount };
    query.mockReset().mockImplementation(storage);
    executeStackerNewsBrowserRead.mockReset().mockImplementation(readCommunities());
    screenUntrustedContent.mockClear();
  });

  it('ingests the communities after a failed one and names the failed one', async () => {
    executeStackerNewsBrowserRead.mockImplementation(readCommunities({ music: 'The page did not load' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await syncAccount(accountId);

    expect(result).toMatchObject({ skipped: false, ingested: 2, failedCommunities: ['music'] });
    expect(result.error).toBe('1 of 3 communities failed: ~music (The page did not load)');
    expect([...items.keys()]).toEqual(['art-1', 'film-1']);
    expect(accountWrites).toHaveLength(1);
    expect(accountWrites[0].sql).toContain('last_sync_at=NOW()');
    expect(accountWrites[0].params).toEqual([accountId, result.error, true]);
    // One line, with no remote error text in it.
    expect(warn).toHaveBeenCalledExactlyOnceWith(`⚠️ Stacker News sync for account ${accountId}: 1/3 communities failed ~music, 0 analysis failure(s)`);
    warn.mockRestore();
  });

  it('clears the recorded error after a clean run', async () => {
    await expect(syncAccount(accountId)).resolves.toMatchObject({ error: '', failedCommunities: [] });
    expect(accountWrites[0].params).toEqual([accountId, '', false]);
  });

  it.each([
    ['every community fails', readCommunities({ art: 'Offline', music: 'Offline', film: 'Offline' }), '3 of 3 communities failed'],
    ['the browser is signed out', async () => ({ me: null }), 'does not match configured account'],
  ])('rejects and records the failure time, not a completed sync, when %s', async (_case, read, message) => {
    executeStackerNewsBrowserRead.mockImplementation(read);
    await expect(syncAccount(accountId)).rejects.toThrow(message);
    expect(accountWrites).toHaveLength(1);
    expect(accountWrites[0].sql).toContain('last_error_at=NOW()');
    expect(accountWrites[0].sql).not.toContain('last_sync_at');
    expect(accountWrites[0].params[1]).toContain(message);
  });

  it('retries an item whose analysis threw, and leaves an analyzed unchanged item alone', async () => {
    accountRow = { ...baseAccount, analysis_enabled: true };
    territories = territoryRows.slice(0, 2);
    screenUntrustedContent.mockRejectedValueOnce(new Error('Screening crashed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The first item throws; the second community is still read and analyzed.
    const first = await syncAccount(accountId);
    expect(first).toMatchObject({ ingested: 2, analyzed: 1, failedCommunities: [] });
    expect(first.error).toContain('Analysis failed for 1 item(s)');
    expect(accountWrites.at(-1).params).toEqual([accountId, first.error, true]);

    screenUntrustedContent.mockClear();
    await expect(syncAccount(accountId)).resolves.toMatchObject({ ingested: 2, analyzed: 1, error: '' });
    expect(screenUntrustedContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: 'Example art\nA post' }));

    screenUntrustedContent.mockClear();
    await expect(syncAccount(accountId)).resolves.toMatchObject({ analyzed: 0 });
    expect(screenUntrustedContent).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('runs up to 3 territories concurrently over api transport and preserves deterministic failure order', async () => {
    const fiveSlugs = ['art', 'music', 'film', 'books', 'code'];
    territories = fiveSlugs.map((slug, index) => ({
      id: `00000000-0000-4000-8000-00000000002${index}`, account_id: accountId, slug, label: slug, is_owned: false,
      monitoring_enabled: true, inherit_account_rules: true, rules: {}, remote_settings: {},
    }));
    accountRow = { ...baseAccount, read_transport: 'api' };
    credentialRows = [{ api_key_enc: 'ciphertext' }];

    const gates = Object.fromEntries(fiveSlugs.map((slug) => [slug, Promise.withResolvers()]));
    let active = 0;
    let peak = 0;
    const started = [];

    executeStackerNewsOperation.mockImplementation(async (name, input = {}) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      if (name === 'sub') {
        started.push(input.name);
        active += 1;
        peak = Math.max(peak, active);
        try {
          await gates[input.name].promise;
        } finally {
          active -= 1;
        }
        return { sub: { name: input.name, userId: 'owner-1' } };
      }
      return { items: { cursor: null, items: [{ id: `${input.sub}-1`, title: `Example ${input.sub}`, text: 'A post', user: { name: 'artist' } }] } };
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const syncPromise = syncAccount(accountId);
    // Wait until the bounded pool fills all 3 slots before releasing any territory.
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(peak).toBe(3);
    expect(started).toEqual(['art', 'music', 'film']);

    // Reject 'film' before 'art' to verify failedCommunities keeps original monitored order.
    gates.film.reject(Object.assign(new Error('Film failed'), { status: 503 }));
    gates.music.resolve();
    gates.art.reject(Object.assign(new Error('Art failed'), { status: 429 }));
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(peak).toBe(3);
    gates.books.resolve();
    gates.code.resolve();

    const result = await syncPromise;
    expect(result).toMatchObject({ ingested: 3, failedCommunities: ['art', 'film'] });
    expect(result.error).toBe('2 of 5 communities failed: ~art (Art failed); ~film (Film failed)');
    warn.mockRestore();
  });

  it('selects all-failed error status from the first monitored territory even when a later territory fails first', async () => {
    accountRow = { ...baseAccount, read_transport: 'api' };
    credentialRows = [{ api_key_enc: 'ciphertext' }];
    const gates = Object.fromEntries(slugs.map((slug) => [slug, Promise.withResolvers()]));

    executeStackerNewsOperation.mockImplementation(async (name, input = {}) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      await gates[input.name].promise;
      return { sub: { name: input.name, userId: 'owner-1' } };
    });

    const syncPromise = syncAccount(accountId);
    await vi.waitFor(() => expect(executeStackerNewsOperation).toHaveBeenCalledTimes(4));
    gates.film.reject(Object.assign(new Error('Film down'), { status: 503 }));
    gates.music.reject(Object.assign(new Error('Music down'), { status: 500 }));
    gates.art.reject(Object.assign(new Error('Art rate limited'), { status: 429 }));

    await expect(syncPromise).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('3 of 3 communities failed: ~art (Art rate limited); ~music (Music down); ~film (Film down)'),
    });
  });

  it('serializes territory reads one at a time over the browser transport', async () => {
    accountRow = { ...baseAccount, read_transport: 'browser' };
    let active = 0;
    let peak = 0;
    executeStackerNewsBrowserRead.mockImplementation(async (name, input = {}) => {
      if (name === 'me') return { me: { id: 'owner-1', name: 'example_user' } };
      if (name === 'sub') {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { sub: { name: input.name, userId: 'owner-1' } };
      }
      return { items: { cursor: null, items: [{ id: `${input.sub}-1`, title: `Example ${input.sub}`, text: 'A post', user: { name: 'artist' } }] } };
    });

    await expect(syncAccount(accountId)).resolves.toMatchObject({ ingested: 3, transport: 'browser' });
    expect(peak).toBe(1);
  });
});
