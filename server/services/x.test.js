import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/db.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../integrations/x/index.js', () => ({ executeXBrowserRead: vi.fn() }));
vi.mock('./xBrowser.js', () => ({ openXHandoff: vi.fn() }));
vi.mock('./x/draftMedia.js', () => ({
  validateDraftAttachments: vi.fn(async (items = []) => items.map((item) => ({
    kind: item.kind,
    ref: item.ref,
    mediaKey: `${item.kind}:${item.ref}`,
    filename: item.kind === 'video' ? `${item.ref}.mp4` : item.ref,
  }))),
  hydrateDraftAttachments: vi.fn(async (items = []) => (Array.isArray(items) ? items : []).map((item) => ({
    kind: item.kind,
    ref: item.ref,
    mediaKey: item.mediaKey || `${item.kind}:${item.ref}`,
    filename: item.filename || item.ref,
    mimeType: item.kind === 'video' ? 'video/mp4' : 'image/png',
    mediaUrl: item.kind === 'video' ? `/data/videos/${item.filename || `${item.ref}.mp4`}` : `/data/images/${item.ref}`,
    previewUrl: item.kind === 'video' ? null : `/data/images/${item.ref}`,
    thumbnailUrl: item.kind === 'video' ? null : `/data/images/${item.ref}`,
    width: 1280,
    height: 720,
    durationSec: item.kind === 'video' ? 6 : null,
    fileSizeBytes: 1024,
    missing: false,
  }))),
}));

const { query, withTransaction } = await import('../lib/db.js');
const { executeXBrowserRead } = await import('../integrations/x/index.js');
const { openXHandoff } = await import('./xBrowser.js');
const { validateDraftAttachments } = await import('./x/draftMedia.js');
const { buildXReadError, deriveXDiagnostics, syncAccount, reviewDraft, openApprovedDraft, createAccount, updateAccount, createDraft, updateDraft, linkDraftToPost, getAccountGrowth, deleteDraft, listPendingReviewActions, openAccountDestination } = await import('./x.js');

describe('X diagnostics', () => {
  it('distinguishes observable public/search reach from unknown recommendation eligibility', () => {
    const result = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: { username: 'example_user' },
      latest: { posts: [
        { authorHandle: 'example_user', remoteId: '1' },
        { authorHandle: 'other_user', remoteId: '2' },
      ] },
      people: { handles: ['other_user', 'Example_User'] },
    });

    expect(result).toMatchObject({
      profileRead: true,
      profilePublic: true,
      profileHandleMatches: true,
      appearsInPeopleSearch: true,
      recentPostsInLatestSearch: true,
      latestSearchPostCount: 1,
      recommendationEligibility: 'unknown',
    });
  });

  it('reports unknown rather than false when the profile page read came back empty', () => {
    const result = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: { username: '' },
      latest: { posts: [] },
      people: {},
    });

    expect(result).toMatchObject({
      profileRead: false,
      profilePublic: null,
      profileHandleMatches: null,
      appearsInPeopleSearch: null,
      recentPostsInLatestSearch: null,
      latestSearchPostCount: null,
      recommendationEligibility: 'unknown',
    });
  });

  it('scores each read on its own evidence rather than collapsing them into the profile read', () => {
    const searchesUnread = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: { username: 'example_user' },
      latest: {},
      people: { handles: [] },
    });

    expect(searchesUnread).toMatchObject({
      profileRead: true,
      profilePublic: true,
      appearsInPeopleSearch: null,
      recentPostsInLatestSearch: null,
      latestSearchPostCount: null,
    });

    const searchesRead = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: {},
      latest: { posts: [{ authorHandle: 'other_user', remoteId: '1' }] },
      people: { handles: ['other_user'] },
    });

    expect(searchesRead).toMatchObject({
      profileRead: false,
      profilePublic: null,
      appearsInPeopleSearch: false,
      recentPostsInLatestSearch: false,
      latestSearchPostCount: 0,
    });
  });

  it('keeps false for a profile page that read fine but did not return the configured handle', () => {
    const result = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: { username: 'someone_else' },
      latest: { posts: [{ authorHandle: 'someone_else', remoteId: '1' }] },
      people: { handles: ['someone_else'] },
    });

    expect(result).toMatchObject({
      profileRead: true,
      profilePublic: false,
      profileHandleMatches: false,
      appearsInPeopleSearch: false,
      recentPostsInLatestSearch: false,
      latestSearchPostCount: 0,
    });
  });

  it('keeps a positive search observation true even when the profile page read came back empty', () => {
    const result = deriveXDiagnostics({
      accountUsername: '@Example_User',
      profile: {},
      latest: { posts: [{ authorHandle: 'example_user', remoteId: '1' }] },
      people: { exactMatch: true },
    });

    expect(result).toMatchObject({
      profileRead: false,
      profilePublic: null,
      appearsInPeopleSearch: true,
      recentPostsInLatestSearch: true,
      latestSearchPostCount: 1,
    });
  });
});

describe('syncAccount error reporting', () => {
  const accountRow = { id: 'acct-1', username: 'example_user', enabled: true, label: 'Example', profile_snapshot: {} };

  beforeEach(() => {
    vi.clearAllMocks();
    query.mockImplementation(async (sql) => {
      if (/FROM x_accounts/.test(sql)) return { rows: [accountRow] };
      return { rows: [] };
    });
  });

  const runSync = async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));
    const result = await syncAccount('acct-1');
    const update = client.query.mock.calls.find(([sql]) => /UPDATE x_accounts/.test(sql));
    return { result, update };
  };

  it('appends public-view observations from the existing successful diagnostic receipts, without using stored latest counters', async () => {
    const post = { remoteId: '42', authorHandle: 'example_user', kind: 'post', remoteCreatedAt: '2026-01-01T00:00:00Z', impressions: 11, replies: 0 };
    executeXBrowserRead.mockImplementation(async name => name === 'people' ? { handles: ['example_user'] }
      : { profile: { username: 'example_user' }, posts: [{ ...post, impressions: name === 'profile' ? 10 : 11 }] });
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async callback => callback(client));
    await syncAccount('acct-1');
    expect(executeXBrowserRead).toHaveBeenCalledTimes(3);
    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO x_post_observations/.test(sql));
    expect(insert[1][2]).toEqual(['42', '42']);
    expect(insert[1][3]).toEqual(['browser-profile', 'browser-latest']);
    expect(insert[1][6]).toEqual([10, 11]);
    expect(insert[1][5].every(value => Number.isFinite(Date.parse(value)))).toBe(true);
    expect(insert[0]).not.toMatch(/replies|reposts|bookmarks/);
  });

  it('records a read failure instead of clearing last_error when the pages come back empty', async () => {
    executeXBrowserRead.mockResolvedValue({ profile: { username: '' }, posts: [], handles: [] });

    const { result, update } = await runSync();

    expect(result.diagnostics.profilePublic).toBeNull();
    expect(update[1][2]).toBe(buildXReadError({ profileRead: false, peopleRead: false, latestRead: false }));
    expect(update[1][2]).toMatch(/profile page, account search, Latest search/);
  });

  it('clears last_error when every page read successfully', async () => {
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user' }, posts: [{ authorHandle: 'example_user', remoteId: '1' }] }));

    const { result, update } = await runSync();

    expect(result.diagnostics.profilePublic).toBe(true);
    expect(result.diagnostics.appearsInPeopleSearch).toBe(true);
    expect(update[1][2]).toBe('');
  });

  // A browser read can hand back a "post" whose id is a slug, an `analytics`
  // path segment, or an empty string — anything that is not the numeric status
  // id X actually keys on. Persisting one writes a row that can never
  // ON CONFLICT-merge with the real post, so the same post ingests twice.
  it('drops remote posts whose id is not a numeric X status id', async () => {
    executeXBrowserRead.mockImplementation(async (name) => {
      if (name === 'people') return { handles: [], exactMatch: false };
      if (name === 'profile') {
        return {
          profile: { username: 'example_user' },
          posts: [
            { authorHandle: 'example_user', remoteId: '1750000000000000001' },
            { authorHandle: 'example_user', remoteId: 'analytics' },
          ],
        };
      }
      return {
        posts: [
          { authorHandle: 'example_user', remoteId: '' },
          { authorHandle: 'example_user', remoteId: '17500000000000000zz' },
          { authorHandle: 'example_user', remoteId: '1750000000000000002' },
        ],
      };
    });

    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));
    const result = await syncAccount('acct-1');

    const insertCalls = client.query.mock.calls.filter(([sql]) => /INSERT INTO x_posts/.test(sql));
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0][1][2]).toEqual(['1750000000000000001', '1750000000000000002']);
    expect(result.ingested).toBe(2);
  });

  it('stores only the account\'s own posts, purges stored reposts, and keeps posts with no readable handle', async () => {
    executeXBrowserRead.mockImplementation(async (name) => {
      if (name === 'people') return { handles: [], exactMatch: false };
      if (name === 'profile') {
        return {
          profile: { username: 'example_user' },
          posts: [
            { authorHandle: '@Example_User', remoteId: '1750000000000000001' },
            { authorHandle: 'other_user', remoteId: '1750000000000000002' },
            { authorHandle: '', remoteId: '1750000000000000003' },
          ],
        };
      }
      return { posts: [] };
    });
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    const result = await syncAccount('acct-1');

    const insertCalls = client.query.mock.calls.filter(([sql]) => /INSERT INTO x_posts/.test(sql));
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0][1][2]).toEqual(['1750000000000000001', '1750000000000000003']);
    const purge = client.query.mock.calls.find(([sql]) => /DELETE FROM x_posts/.test(sql));
    expect(purge[1]).toEqual(['acct-1', ['1750000000000000002']]);
    expect(result.ingested).toBe(2);
  });

  it('applies the 100-post cap after dropping reposts', async () => {
    const reposts = Array.from({ length: 100 }, (_, i) => ({ authorHandle: 'other_user', remoteId: String(1760000000000000000n + BigInt(i)) }));
    const own = { authorHandle: 'example_user', remoteId: '1750000000000000001' };
    executeXBrowserRead.mockImplementation(async (name) => (name === 'profile'
      ? { profile: { username: 'example_user' }, posts: [...reposts, own] }
      : { posts: [], handles: [] }));
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    await syncAccount('acct-1');

    const insertCalls = client.query.mock.calls.filter(([sql]) => /INSERT INTO x_posts/.test(sql));
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0][1][2]).toEqual([own.remoteId]);
  });

  // Re-entrancy guard, not a concurrency defense (see the Security Model): the
  // UI can fire the same sync twice — from a button and a socket refresh — and
  // the second must join the in-flight read instead of opening a second browser
  // session against the same account.
  it('joins an in-flight sync for the same account instead of reading twice', async () => {
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user' }, posts: [] }));
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    const first = syncAccount('acct-1');
    const second = syncAccount('acct-1');
    await Promise.all([first, second]);

    // profile + latest + people, once — not six reads.
    expect(executeXBrowserRead).toHaveBeenCalledTimes(3);

    // The lock releases once the run settles, so a later sync is a fresh read.
    await syncAccount('acct-1');
    expect(executeXBrowserRead).toHaveBeenCalledTimes(6);
  });

  // The release lives in a `.finally()`, so a failed read must free the account
  // too — otherwise the cached rejection is handed to every later sync and the
  // account can never be retried without a restart.
  it('releases the sync lock after a failed read so the account can be retried', async () => {
    executeXBrowserRead.mockRejectedValue(new Error('browser session died'));
    await expect(syncAccount('acct-1')).rejects.toThrow('browser session died');

    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user' }, posts: [] }));
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    await expect(syncAccount('acct-1')).resolves.toMatchObject({ ingested: 0 });
  });

  it('records a daily follower snapshot on successful profile read and skips it when profile read is empty', async () => {
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user', followers: 1400, following: 320, postCount: 910 }, posts: [] }));
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    await syncAccount('acct-1');

    const snapCall = client.query.mock.calls.find(([sql]) => /INSERT INTO x_follower_snapshots/.test(sql));
    expect(snapCall).toBeTruthy();
    expect(snapCall[0]).toMatch(/ON CONFLICT \(account_id,snapshot_date\) DO UPDATE/);
    expect(snapCall[1].slice(1)).toEqual(['acct-1', 1400, 320, 910]);

    // Empty profile read must not write a daily snapshot.
    const emptyClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(emptyClient));
    executeXBrowserRead.mockResolvedValue({ profile: { username: '' }, posts: [], handles: [] });
    await syncAccount('acct-1');
    expect(emptyClient.query.mock.calls.some(([sql]) => /x_follower_snapshots/.test(sql))).toBe(false);
  });

  it('auto-links unlinked opened drafts to matching original posts during sync', async () => {
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : {
        profile: { username: 'example_user', followers: 1400 },
        posts: [{
          authorHandle: 'example_user',
          remoteId: '1750000000000000099',
          kind: 'post',
          body: 'Local-first drafting loop just shipped',
          remoteCreatedAt: '2026-08-05T12:15:00.000Z',
        }],
      }));
    const client = {
      query: vi.fn(async (sql) => {
        if (/FROM x_drafts WHERE account_id/.test(sql)) {
          return {
            rows: [{
              id: 'draft-opened-1',
              body: 'Local-first drafting loop just shipped',
              created_at: '2026-08-05T12:00:00.000Z',
              updated_at: '2026-08-05T12:05:00.000Z',
              published_remote_id: null,
            }],
          };
        }
        return { rows: [] };
      }),
    };
    withTransaction.mockImplementation(async (callback) => callback(client));

    const result = await syncAccount('acct-1');

    expect(result.linkedDrafts).toBe(1);
    const linkUpdate = client.query.mock.calls.find(([sql]) => /UPDATE x_drafts SET published_remote_id/.test(sql));
    expect(linkUpdate[1]).toEqual([['draft-opened-1'], ['1750000000000000099'], 'acct-1']);
  });

  it('batches 100 post upserts and multiple draft links into one query each inside the transaction', async () => {
    const posts = Array.from({ length: 100 }, (_, i) => ({
      authorHandle: 'example_user',
      remoteId: String(1800000000000000000n + BigInt(i)),
      kind: 'post',
      body: i < 3 ? `Shipped feature milestone #${i} in PortOS` : `Timeline update #${i}`,
      remoteCreatedAt: `2026-08-05T12:${String(i % 60).padStart(2, '0')}:00.000Z`,
      impressions: 100 + i,
      engagements: 10 + i,
      replies: 1,
      reposts: 2,
      likes: 3,
      bookmarks: 4,
    }));
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user', followers: 1400 }, posts }));
    const client = {
      query: vi.fn(async (sql) => {
        if (/FROM x_drafts WHERE account_id/.test(sql)) {
          return {
            rows: [0, 1, 2].map((i) => ({
              id: `draft-opened-${i}`,
              body: `Shipped feature milestone #${i} in PortOS`,
              created_at: '2026-08-05T11:55:00.000Z',
              updated_at: '2026-08-05T11:59:00.000Z',
              published_remote_id: null,
            })),
          };
        }
        if (/UPDATE x_drafts SET published_remote_id/.test(sql)) return { rows: [], rowCount: 3 };
        return { rows: [] };
      }),
    };
    withTransaction.mockImplementation(async (callback) => callback(client));

    const result = await syncAccount('acct-1');

    const postInserts = client.query.mock.calls.filter(([sql]) => /INSERT INTO x_posts/.test(sql));
    const draftUpdates = client.query.mock.calls.filter(([sql]) => /UPDATE x_drafts SET published_remote_id/.test(sql));
    expect(postInserts).toHaveLength(1);
    expect(postInserts[0][0]).toMatch(/FROM unnest\(/);
    expect(postInserts[0][1][0]).toBe('acct-1');
    for (const column of postInserts[0][1].slice(1)) {
      expect(column).toHaveLength(100);
    }
    expect(draftUpdates).toHaveLength(1);
    expect(draftUpdates[0][0]).toMatch(/FROM unnest\(\$1::uuid\[\],\$2::text\[\]\)/);
    expect(draftUpdates[0][0]).toMatch(/published_remote_id IS NULL/);
    expect(draftUpdates[0][1][0]).toHaveLength(3);
    expect(draftUpdates[0][1][1]).toHaveLength(3);
    expect(draftUpdates[0][1][2]).toBe('acct-1');
    expect(result.ingested).toBe(100);
    expect(result.linkedDrafts).toBe(3);
  });

  it('skips post upsert and draft link queries when no posts are fetched', async () => {
    executeXBrowserRead.mockImplementation(async (name) => (name === 'people'
      ? { handles: ['example_user'], exactMatch: true }
      : { profile: { username: 'example_user' }, posts: [] }));
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    withTransaction.mockImplementation(async (callback) => callback(client));

    const result = await syncAccount('acct-1');

    expect(result.ingested).toBe(0);
    expect(result.linkedDrafts).toBe(0);
    expect(client.query.mock.calls.some(([sql]) => /INSERT INTO x_posts/.test(sql))).toBe(false);
    expect(client.query.mock.calls.some(([sql]) => /UPDATE x_drafts SET published_remote_id/.test(sql))).toBe(false);
  });
});

describe('reviewDraft state transitions', () => {
  const accountRow = { id: 'acct-1', username: 'example_user', enabled: true, label: 'Example' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const runReview = async (id, state, rows) => {
    query.mockImplementation(async (sql) => {
      if (/UPDATE x_drafts/.test(sql)) return { rows };
      if (/FROM x_accounts/.test(sql)) return { rows: [accountRow] };
      return { rows: [] };
    });
    const draft = await reviewDraft(id, state);
    const update = query.mock.calls.find(([sql]) => /UPDATE x_drafts/.test(sql));
    return { draft, params: update?.[1] };
  };

  it('only promotes a draft to pending_review from draft', async () => {
    const { params } = await runReview('draft-1', 'pending_review', [
      { id: 'draft-1', account_id: 'acct-1', body: 'hello', state: 'pending_review' },
    ]);
    // The WHERE clause pins the state the caller believed it was acting on, so a
    // second click (or a stale UI) can't re-run the transition.
    expect(params[3]).toBe('draft');
  });

  it.each(['approved', 'rejected'])('only moves a draft to %s from pending_review', async (state) => {
    const { params } = await runReview('draft-1', state, [
      { id: 'draft-1', account_id: 'acct-1', body: 'hello', state },
    ]);
    expect(params[3]).toBe('pending_review');
  });

  it('lets a stale approval return to review but keeps a fresh approval locked', async () => {
    const { draft, params } = await runReview('draft-1', 'pending_review', [
      { id: 'draft-1', account_id: 'acct-1', body: 'hello', state: 'pending_review', approved_at: null },
    ]);
    expect(draft.state).toBe('pending_review');
    const sql = query.mock.calls.find(([text]) => /UPDATE x_drafts/.test(text))[0];
    expect(sql).toMatch(/state='approved' AND \(approved_at IS NULL OR approved_at < NOW\(\) - \(\$5 \* interval '1 millisecond'\)\)/);
    expect(sql).toMatch(/WHEN \$2='pending_review' THEN NULL/);
    expect(params[4]).toBe(24 * 60 * 60 * 1000);
  });

  it('returns null when the draft exists but is no longer in the expected state', async () => {
    query.mockImplementation(async (sql) => (/SELECT 1 FROM x_drafts/.test(sql) ? { rows: [{ '?column?': 1 }] } : { rows: [] }));
    await expect(reviewDraft('draft-1', 'approved')).resolves.toBeNull();
  });

  it('throws 404 when the draft does not exist', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(reviewDraft('draft-gone', 'approved')).rejects.toMatchObject({ status: 404 });
  });

  it.each(['draft', 'opened', 'deleted'])('rejects %s as a review target state', async (state) => {
    await expect(reviewDraft('draft-1', state)).rejects.toThrow('Unsupported X draft review state');
  });
});

describe('X draft edits and deletion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockReset();
  });

  it('edits only saved and rejected drafts and clears prior review data in the update', async () => {
    query.mockResolvedValueOnce({ rows: [{
      id: 'draft-1', account_id: 'acct-1', body: 'Revision', state: 'draft', review_note: '', approved_at: null,
    }] }).mockResolvedValueOnce({ rows: [{ label: 'Example', username: 'example_user' }] });

    await expect(updateDraft('draft-1', { body: ' Revision ' })).resolves.toMatchObject({
      id: 'draft-1', accountId: 'acct-1', body: 'Revision', state: 'draft', reviewNote: '', approvedAt: null,
      accountLabel: 'Example', username: 'example_user',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/SET body=\$2,state='draft',review_note='',approved_at=NULL/);
    expect(sql).toMatch(/WHERE id=\$1 AND state IN \('draft','rejected'\)/);
    expect(params).toEqual(['draft-1', 'Revision']);
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  it('distinguishes a wrong-state edit from a missing draft', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ exists: true }] })
      .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    await expect(updateDraft('draft-1', { body: 'Revision' })).resolves.toBeNull();
    await expect(updateDraft('draft-gone', { body: 'Revision' })).rejects.toMatchObject({ status: 404 });
  });

  it('deletes only the requested draft and returns its account for the notification', async () => {
    query.mockResolvedValueOnce({ rows: [{ account_id: 'acct-1' }] }).mockResolvedValueOnce({ rows: [] });
    await expect(deleteDraft('draft-1')).resolves.toBe('acct-1');
    await expect(deleteDraft('draft-1')).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith('DELETE FROM x_drafts WHERE id=$1 RETURNING account_id', ['draft-1']);
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  it('refuses a compose handoff while the same draft is being deleted', async () => {
    const id = '00000000-0000-4000-8000-000000000abc';
    let finishDelete;
    query.mockImplementationOnce(() => new Promise((resolve) => { finishDelete = resolve; }));
    const deleting = deleteDraft(id);
    await expect(openApprovedDraft(id.toUpperCase())).rejects.toMatchObject({ status: 409 });
    expect(openXHandoff).not.toHaveBeenCalled();
    finishDelete({ rows: [{ account_id: 'acct-1' }] });
    await expect(deleting).resolves.toBe('acct-1');
  });

  it('persists validated attachments on create, preserves them when omitted on edit, and clears them when empty', async () => {
    const account = { id: 'acct-1', label: 'Example', username: 'example_user' };
    query
      .mockResolvedValueOnce({ rows: [account] })
      .mockResolvedValueOnce({ rows: [{
        id: 'draft-media', account_id: 'acct-1', body: 'Launch cut',
        attachments: [{ kind: 'image', ref: 'shot-1.png', mediaKey: 'image:shot-1.png', filename: 'shot-1.png' }],
        state: 'draft', review_note: '', approved_at: null,
      }] });

    const created = await createDraft({
      accountId: 'acct-1',
      body: 'Launch cut',
      attachments: [{ kind: 'image', ref: 'shot-1.png' }],
    });
    expect(validateDraftAttachments).toHaveBeenCalledWith([{ kind: 'image', ref: 'shot-1.png' }]);
    expect(created.attachments).toEqual([expect.objectContaining({ kind: 'image', ref: 'shot-1.png', missing: false })]);

    // Explicitly clearing attachments updates only attachments and resets review state.
    query
      .mockResolvedValueOnce({ rows: [{
        id: 'draft-media', account_id: 'acct-1', body: 'Launch cut', attachments: [], state: 'draft', review_note: '', approved_at: null,
      }] })
      .mockResolvedValueOnce({ rows: [account] });

    const cleared = await updateDraft('draft-media', { attachments: [] });
    const [clearSql, clearParams] = query.mock.calls[2];
    expect(clearSql).toMatch(/SET attachments=\$2::jsonb,state='draft',review_note='',approved_at=NULL/);
    expect(clearSql).not.toMatch(/body=/);
    expect(clearParams).toEqual(['draft-media', '[]']);
    expect(cleared.attachments).toEqual([]);
  });

  it('includes hydrated attachments in pending review actions', async () => {
    query.mockResolvedValueOnce({ rows: [{
      id: 'draft-review', account_id: 'acct-1', account_label: 'Example', username: 'example_user',
      body: 'Check this cut', state: 'pending_review',
      attachments: [{ kind: 'video', ref: 'vid-1', mediaKey: 'video:vid-1', filename: 'cut.mp4' }],
    }] });

    const pending = await listPendingReviewActions({ limit: 10 });
    expect(pending).toHaveLength(1);
    expect(pending[0].attachments).toEqual([expect.objectContaining({ kind: 'video', ref: 'vid-1', filename: 'cut.mp4', mediaUrl: '/data/videos/cut.mp4' })]);
    expect(pending[0].payload.attachments).toEqual(pending[0].attachments);
  });
});

describe('openApprovedDraft approval gates', () => {
  const draftRow = (overrides = {}) => ({
    id: 'draft-1',
    account_id: 'acct-1',
    body: 'hello world',
    state: 'approved',
    approved_at: new Date().toISOString(),
    account_label: 'Example',
    username: 'example_user',
    enabled: true,
    ...overrides,
  });

  const mockDraft = (row) => {
    query.mockImplementation(async (sql) => {
      if (/UPDATE x_drafts/.test(sql)) return { rows: row ? [{ ...row, state: 'opened' }] : [] };
      if (/FROM x_drafts/.test(sql)) return { rows: row ? [row] : [] };
      return { rows: [] };
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    openXHandoff.mockResolvedValue({ url: 'https://x.com/compose/post' });
  });

  it('opens a compose window for a freshly approved draft', async () => {
    mockDraft(draftRow());
    const opened = await openApprovedDraft('draft-1');
    expect(openXHandoff).toHaveBeenCalledWith({ kind: 'compose', value: 'hello world' });
    expect(opened.state).toBe('opened');
    // Both statements bind the id the caller asked for — the mock answers any
    // SQL, so the parameter is what pins the lookup to the right draft.
    const bound = query.mock.calls.filter(([sql]) => /x_drafts/.test(sql)).map(([, params]) => params[0]);
    expect(bound).toEqual(['draft-1', 'draft-1']);
  });

  it('keeps local media paths out of X compose text and records the manual attachment step', async () => {
    mockDraft(draftRow({
      attachments: [{ kind: 'video', ref: 'vid-1', mediaKey: 'video:vid-1', filename: 'cut.mp4' }],
    }));
    const opened = await openApprovedDraft('draft-1');
    expect(openXHandoff).toHaveBeenCalledWith({ kind: 'compose', value: 'hello world' });
    const updateCall = query.mock.calls.find(([sql]) => /UPDATE x_drafts/.test(sql));
    expect(updateCall[1][1]).toEqual({
      handoffOpened: true,
      url: 'https://x.com/compose/post',
      manualMediaAttachmentRequired: true,
      attachmentCount: 1,
    });
    expect(opened.attachments).toEqual([expect.objectContaining({ kind: 'video', ref: 'vid-1', filename: 'cut.mp4' })]);
  });

  it('throws 404 for a draft id that does not exist', async () => {
    mockDraft(null);
    await expect(openApprovedDraft('draft-missing')).rejects.toMatchObject({ status: 404 });
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  // The 24h gate is the feature's safety story: an approval the user made
  // yesterday must not silently open a compose window they no longer intend.
  it('refuses a draft approved more than 24h ago', async () => {
    mockDraft(draftRow({ approved_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }));
    await expect(openApprovedDraft('draft-stale')).rejects.toThrow('X draft approval is stale');
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  it('still opens a draft approved just inside the 24h window', async () => {
    mockDraft(draftRow({ approved_at: new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString() }));
    await expect(openApprovedDraft('draft-fresh')).resolves.toMatchObject({ state: 'opened' });
    expect(openXHandoff).toHaveBeenCalledWith({ kind: 'compose', value: 'hello world' });
  });

  it('refuses an approved-state draft with no approval timestamp', async () => {
    mockDraft(draftRow({ approved_at: null }));
    await expect(openApprovedDraft('draft-no-stamp')).rejects.toThrow('X draft approval is stale');
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  it.each(['draft', 'pending_review', 'rejected', 'opened'])('returns null for a %s draft', async (state) => {
    mockDraft(draftRow({ state }));
    await expect(openApprovedDraft(`draft-${state}`)).resolves.toBeNull();
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  it('refuses to open a draft whose account is disabled', async () => {
    mockDraft(draftRow({ enabled: false }));
    await expect(openApprovedDraft('draft-disabled')).rejects.toThrow('Selected X account is disabled');
    expect(openXHandoff).not.toHaveBeenCalled();
  });

  // Same re-entrancy guard as syncAccount: a double-click must not open two
  // compose windows for one approval.
  it('joins an in-flight open for the same draft instead of handing off twice', async () => {
    mockDraft(draftRow());
    const first = openApprovedDraft('draft-1');
    const second = openApprovedDraft('draft-1');
    await Promise.all([first, second]);
    expect(openXHandoff).toHaveBeenCalledTimes(1);
  });

  // Same `.finally()` release as syncAccount: a refusal must not leave a cached
  // rejection behind as the answer to every later attempt on that draft. A
  // leaked lock is observable without any state change — the second call would
  // hand back the memoized promise instead of re-reading the draft.
  it('releases the open lock after a refusal instead of memoizing the rejection', async () => {
    mockDraft(draftRow({ approved_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }));

    await expect(openApprovedDraft('draft-1')).rejects.toThrow('X draft approval is stale');
    await expect(openApprovedDraft('draft-1')).rejects.toThrow('X draft approval is stale');

    const reads = query.mock.calls.filter(([sql]) => /FROM x_drafts/.test(sql));
    expect(reads).toHaveLength(2);
  });
});

describe('updateAccount', () => {
  beforeEach(() => {
    query.mockReset();
  });

  it('preserves concurrent patches to different fields in a single statement per patch', async () => {
    const row = { id: 'a', username: 'example_user', label: 'Example', enabled: true, notes: 'Old notes' };
    query.mockImplementation(async (sql, params) => {
      // Apply the UPDATE assignments to the current row, as PostgreSQL does.
      expect(sql).toMatch(/^UPDATE x_accounts SET .* WHERE id = \$1 RETURNING \*$/);
      expect(params[0]).toBe(row.id);
      for (const [, column, parameter] of sql.matchAll(/(\w+) = \$(\d+)/g)) {
        if (column !== 'id') row[column] = params[Number(parameter) - 1];
      }
      return { rows: [{ ...row }] };
    });

    const [disabled, cleared] = await Promise.all([
      updateAccount('a', { enabled: false }),
      updateAccount('a', { notes: '' }),
    ]);

    expect(query.mock.calls.map(([, params]) => params)).toEqual([['a', false], ['a', '']]);
    expect(disabled).toMatchObject({ enabled: false });
    expect(cleared).toMatchObject({ enabled: false, notes: '', label: 'Example', username: 'example_user' });
  });

  it('returns null when the update matches no account', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(updateAccount('missing', { label: 'Example' })).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('X service refusals are 4xx, not 500', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  it('maps unique and foreign-key violations to safe 409 and 404 errors', async () => {
    query.mockRejectedValueOnce(Object.assign(new Error('duplicate key value violates unique constraint "x_accounts_username_key"'), { code: '23505' }));
    await expect(createAccount({ label: 'A', username: 'example_user' })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'An X account with that username already exists',
    });

    query.mockRejectedValueOnce(Object.assign(new Error('violates foreign key constraint "x_accounts_pkey"'), { code: '23503' }));
    await expect(updateAccount('a', { label: 'B' })).rejects.toMatchObject({ status: 404, message: 'X account not found' });
  });

  it('answers 404 for an unknown draft account and 409 for a disabled account', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await expect(createDraft({ accountId: 'missing', body: 'hi' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    query.mockResolvedValueOnce({ rows: [{ id: 'a', username: 'example_user', enabled: false }] });
    await expect(openAccountDestination('a', 'profile')).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    query.mockResolvedValueOnce({ rows: [{ id: 'a', username: 'example_user', enabled: false }] });
    await expect(syncAccount('a')).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });
});

describe('X growth drafting metadata, linking, and analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockReset();
  });

  it('persists optional pillar, format, and hookType on draft create and update', async () => {
    const account = { id: 'acct-1', label: 'Example', username: 'example_user' };
    query
      .mockResolvedValueOnce({ rows: [account] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'draft-tagged',
          account_id: 'acct-1',
          body: 'Shipped a new feature',
          attachments: [],
          pillar: 'build-in-public',
          format: 'demo',
          hook_type: 'metric',
          published_remote_id: null,
          state: 'draft',
          review_note: '',
          approved_at: null,
        }],
      });

    const created = await createDraft({
      accountId: 'acct-1',
      body: 'Shipped a new feature',
      pillar: ' build-in-public ',
      format: 'demo',
      hookType: 'metric',
    });
    expect(created).toMatchObject({
      pillar: 'build-in-public',
      format: 'demo',
      hookType: 'metric',
      publishedRemoteId: null,
    });

    query
      .mockResolvedValueOnce({
        rows: [{
          id: 'draft-tagged',
          account_id: 'acct-1',
          body: 'Shipped a new feature',
          attachments: [],
          pillar: 'product',
          format: null,
          hook_type: 'metric',
          published_remote_id: null,
          state: 'draft',
          review_note: '',
          approved_at: null,
        }],
      })
      .mockResolvedValueOnce({ rows: [account] });

    const updated = await updateDraft('draft-tagged', { pillar: 'product', format: '' });
    const [updateSql, updateParams] = query.mock.calls[2];
    expect(updateSql).toMatch(/pillar=\$2,format=\$3/);
    expect(updateParams).toEqual(['draft-tagged', 'product', null]);
    expect(updated).toMatchObject({ pillar: 'product', format: null, hookType: 'metric' });
  });

  it('links and unlinks a published post id without altering draft review state', async () => {
    const account = { id: 'acct-1', label: 'Example', username: 'example_user' };
    query
      .mockResolvedValueOnce({
        rows: [{
          id: 'draft-opened',
          account_id: 'acct-1',
          body: 'Opened draft',
          attachments: [],
          pillar: 'shipping',
          format: null,
          hook_type: null,
          published_remote_id: '1750000000000000042',
          state: 'opened',
          review_note: '',
          approved_at: '2026-08-05T10:00:00.000Z',
        }],
      })
      .mockResolvedValueOnce({ rows: [account] });

    const linked = await linkDraftToPost('draft-opened', '1750000000000000042');
    expect(linked).toMatchObject({ state: 'opened', publishedRemoteId: '1750000000000000042' });
    expect(query.mock.calls[0][0]).not.toMatch(/state='draft'/);

    query.mockResolvedValueOnce({ rows: [] });
    await expect(linkDraftToPost('draft-missing', '123')).rejects.toMatchObject({ status: 404 });
  });

  it('computes breakouts, follower snapshots, batch review, and tag suggestions in getAccountGrowth', async () => {
    const nowMs = Date.parse('2026-08-10T12:00:00.000Z');
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'p1', account_id: 'acct-1', remote_id: '101', kind: 'post', body: 'Breakout post', impressions: 2000, remote_created_at: '2026-08-10T06:00:00.000Z', replies: 5, reposts: 10, likes: 50, bookmarks: 12 },
          { id: 'p2', account_id: 'acct-1', remote_id: '102', kind: 'post', body: 'Normal 1', impressions: 200, remote_created_at: '2026-08-08T06:00:00.000Z', replies: 1, reposts: 0, likes: 4, bookmarks: 0 },
          { id: 'p3', account_id: 'acct-1', remote_id: '103', kind: 'post', body: 'Normal 2', impressions: 180, remote_created_at: '2026-08-07T06:00:00.000Z', replies: 0, reposts: 0, likes: 3, bookmarks: 0 },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'd1', pillar: 'shipping', format: 'demo', hook_type: 'metric', published_remote_id: '101' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { snapshot_date: '2026-08-10', followers: 1320, following: 500, post_count: 105, captured_at: '2026-08-10T10:00:00.000Z' },
          { snapshot_date: '2026-08-09', followers: 1300, following: 499, post_count: 103, captured_at: '2026-08-09T10:00:00.000Z' },
        ],
      });

    query.mockResolvedValueOnce({ rows: [] });
    const growth = await getAccountGrowth('acct-1', { nowMs });
    expect(growth.originalsCount).toBe(3);
    expect(growth.medianImpressions).toBe(200);
    expect(growth.breakouts).toHaveLength(1);
    expect(growth.breakouts[0]).toMatchObject({ remoteId: '101', multiplier: 10, draft: { id: 'd1', pillar: 'shipping', format: 'demo', hookType: 'metric' } });
    expect(growth.followerDelta).toMatchObject({ followers: 20, sinceDate: '2026-08-09' });
    expect(growth.batchReview.nextBatchProgress).toEqual({ count: 3, target: 30 });
    expect(growth.tagSuggestions).toEqual({ pillars: ['shipping'], formats: ['demo'], hookTypes: ['metric'] });
    expect(growth.ageGrowth.cohorts.every(cohort => cohort.sampleCount === 0)).toBe(true);
    expect(growth.ageGrowth.recent).toEqual([]);
    expect(growth.ageGrowth.posts).toHaveLength(3);
  });
});
