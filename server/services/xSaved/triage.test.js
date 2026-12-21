import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();
const screenUntrustedContentMock = vi.fn();

vi.mock('../../lib/db.js', () => ({
  query: (...args) => queryMock(...args),
}));

vi.mock('../untrustedContent.js', () => ({
  screenUntrustedContent: (...args) => screenUntrustedContentMock(...args),
}));

vi.mock('./reconcile.js', () => ({
  TRIAGE_UNDECIDED_NOTE: 'undecided',
  isTriageTaskFinished: vi.fn(() => false),
  lookupTask: vi.fn(async () => null),
  reconcileListedRows: vi.fn(async (rows) => rows),
}));

import { listMindSavedPosts, readMindSavedPost } from './triage.js';

const makeRow = (remoteId, body) => ({
  account_id: 'acc-1',
  remote_id: remoteId,
  username: 'owner',
  allow_mind_renders: false,
  body,
  author_handle: 'author',
  author_name: 'Author',
  source_url: `https://x.com/author/status/${remoteId}`,
  signals: {},
  suggestions: [],
  state: 'new',
  note: '',
  kind: 'like',
  posted_at: '2026-01-01T00:00:00.000Z',
  discovered_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  cursor_at: '2026-01-01T00:00:00.000Z',
  partial_text: false,
});

describe('listMindSavedPosts body clipping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    screenUntrustedContentMock.mockResolvedValue({ ok: true, safe: true });
  });

  it('marks a 601-character body with bodyClipped: true and bodyChars: 601, and leaves a 600-character body unflagged', async () => {
    const exact600 = 'a'.repeat(600);
    const over601 = 'b'.repeat(601);
    queryMock
      .mockResolvedValueOnce({ rows: [makeRow('600', exact600), makeRow('601', over601)] })
      .mockResolvedValueOnce({ rows: [{ count: 2 }] });

    const { total, posts } = await listMindSavedPosts({ limit: 10 });
    expect(total).toBe(2);

    const exactPost = posts.find(p => p.remoteId === '600');
    expect(exactPost.body).toHaveLength(600);
    expect(exactPost.bodyChars).toBe(600);
    expect(exactPost).not.toHaveProperty('bodyClipped');

    const clippedPost = posts.find(p => p.remoteId === '601');
    expect(clippedPost.body).toHaveLength(600);
    expect(clippedPost.bodyChars).toBe(601);
    expect(clippedPost.bodyClipped).toBe(true);
  });
});

describe('readMindSavedPost', () => {
  const ref = { accountId: 'acc-1', remoteId: '601' };

  beforeEach(() => {
    vi.resetAllMocks();
    screenUntrustedContentMock.mockResolvedValue({ ok: true, safe: true });
  });

  it('screens the complete stored post before returning a bounded page and preserves the capture gap', async () => {
    const body = 'a'.repeat(2400) + 'next';
    const row = { ...makeRow(ref.remoteId, body), partial_text: true };
    queryMock.mockResolvedValue({ rows: [row] });
    expect(await readMindSavedPost(ref)).toMatchObject({ body: 'a'.repeat(2400), nextOffset: 2400, sourcePartial: true });
    expect(await readMindSavedPost({ ...ref, offset: 2400 })).toMatchObject({ body: 'next', nextOffset: null, sourcePartial: true });
    expect(queryMock).toHaveBeenCalledWith(expect.stringMatching(/triage[\s\S]*p.account_id = \$1 AND p.remote_id = \$2/), ['acc-1', '601']);
    expect(JSON.parse(screenUntrustedContentMock.mock.calls[0][0].content).body).toBe(body);
  });

  it('does not read out-of-queue or screening-held rows', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [makeRow(ref.remoteId, 'never include this')] }).mockResolvedValueOnce({ rowCount: 1 });
    await expect(readMindSavedPost(ref)).rejects.toMatchObject({ code: 'X_SAVED_NOT_IN_MIND_QUEUE' });
    expect(screenUntrustedContentMock).not.toHaveBeenCalled();
    screenUntrustedContentMock.mockResolvedValue({ ok: true, safe: false, screening: { ok: true } });
    await expect(readMindSavedPost(ref)).rejects.toMatchObject({ code: 'X_SAVED_SCREENING_HELD' });
  });
});
