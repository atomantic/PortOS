/**
 * The inbox cursor is client-supplied text that reaches a Postgres timestamptz cast. A forged
 * cursor must be refused with the coded 400 before any query runs, not fail inside Postgres as
 * a 500. Paging order itself is covered by `githubNotifications.db.test.js`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), accounts: vi.fn() }));
vi.mock('../../lib/db.js', () => ({ query: mocks.query, withTransaction: async (run) => run({ query: mocks.query }) }));
vi.mock('./github.js', () => ({ execGh: vi.fn() }));
vi.mock('./githubAccounts.js', () => ({ getAccount: vi.fn(), listAccounts: mocks.accounts, resolveGitHubAccountEnv: vi.fn() }));
vi.mock('./githubNotificationTriage.js', () => ({
  createManagedAppsLoader: vi.fn(), refreshOpenPullRequestStatus: vi.fn(), triageAccountNotifications: vi.fn(),
}));
vi.mock('./githubNotificationAssist.js', () => ({
  assistAccountNotifications: vi.fn(), learnSortReversal: vi.fn(), presentNotificationEvidence: vi.fn(),
}));
vi.mock('./githubNotificationAutopilot.js', () => ({ handOffThread: vi.fn() }));
vi.mock('../notifications.js', () => ({
  replaceByMetadata: vi.fn(), removeByMetadata: vi.fn(),
  NOTIFICATION_TYPES: { GITHUB_AUDIT: 'github-audit' }, PRIORITY_LEVELS: { LOW: 'low' },
}));

const { listNotifications } = await import('./githubNotifications.js');

const account = { id: 'account-1', label: 'Example', host: 'github.com', enabled: true, mode: 'assist' };
const encode = (parts) => Buffer.from(JSON.stringify(parts)).toString('base64url');
const NUL = String.fromCharCode(0);

describe('listNotifications cursor validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.accounts.mockResolvedValue([account]);
    mocks.query.mockResolvedValue({ rows: [] });
  });

  it.each([
    ['not base64 JSON', 'not-a-cursor'],
    ['a timestamp only Date.parse accepts', encode(['1', 'a', 'b'])],
    ['an impossible calendar date', encode(['2026-13-45 10:00:00+00', 'a', 'b'])],
    ['a NUL in a part', encode(['2026-10-01 10:00:00+00', `a${NUL}`, 'b'])],
    ['a non-string part', encode([123, 'a', 'b'])],
    ['the wrong number of parts', encode(['2026-10-01 10:00:00+00', 'a'])],
  ])('refuses %s with the bad-cursor 400 before querying', async (_name, cursor) => {
    await expect(listNotifications({ accountId: account.id, cursor }))
      .rejects.toMatchObject({ status: 400, code: 'GITHUB_NOTIFICATIONS_BAD_CURSOR' });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('accepts a timestamp in the form the server emits, with and without microseconds', async () => {
    for (const stamp of ['2026-10-01 10:00:00+00', '2026-10-05 10:00:00.123456-07']) {
      await listNotifications({ accountId: account.id, cursor: encode([stamp, account.id, '9']) });
    }
    expect(mocks.query).toHaveBeenCalled();
  });
});
