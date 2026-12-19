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

import { listMindSavedPosts } from './triage.js';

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
