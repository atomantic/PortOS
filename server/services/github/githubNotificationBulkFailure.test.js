/**
 * Bulk GitHub notification actions that reach nothing must say so: a clear,
 * an audit mute and an audit undo where every gh write fails are errors that
 * record nothing; a partial result keeps its counts and the first error. The
 * database, `gh` and the account store are doubled; the services run for real.
 * The database-backed paths are covered by `githubNotifications.db.test.js`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), gh: vi.fn(), accounts: vi.fn(), account: vi.fn(), env: vi.fn() }));
vi.mock('../../lib/db.js', () => ({
  query: mocks.query,
  withTransaction: async (run) => run({ query: mocks.query }),
}));
vi.mock('./github.js', () => ({ execGh: mocks.gh }));
vi.mock('./githubAccounts.js', () => ({
  getAccount: mocks.account, listAccounts: mocks.accounts, resolveGitHubAccountEnv: mocks.env,
}));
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

const { clearFinishedNotifications, resolveWithAgent } = await import('./githubNotifications.js');
const { applyAuditSuggestion, runAccountAudit, undoAuditChange } = await import('./githubNotificationAudit.js');

const account = { id: 'account-1', label: 'Example', host: 'github.example.com', enabled: true, mode: 'assist' };
const threadRow = (threadId) => ({ thread_id: threadId, account_id: account.id, decision: 'finished', evidence: {}, repo_full_name: 'example-org/example-repo' });
let inserted;

// Answers the queries these paths issue by their SQL text.
function answer(sql, params, { threads, change }) {
  if (sql.includes('FROM github_notifications WHERE account_id = $1 AND state')) return { rows: threads.map(threadRow) };
  if (sql.startsWith('SELECT * FROM github_notifications WHERE')) return { rows: [threadRow(params[1])] };
  if (sql.startsWith('UPDATE github_notifications SET')) return { rows: [{ ...threadRow(params[1]), muted_in_portos: false }] };
  if (sql.includes('FROM github_notification_audit_changes WHERE account_id')) return { rows: [] };
  if (sql.startsWith('SELECT * FROM github_notification_audit_changes')) return { rows: change ? [change] : [] };
  if (sql.startsWith('INSERT INTO github_notification_audit_changes')) {
    inserted.push(params);
    return { rows: [{ id: 7 }] };
  }
  if (sql.includes('WITH recent AS')) {
    return { rows: [{ repo_full_name: 'example-org/example-repo', reason: 'ci_activity', total: 3, acted: 0, handled: 3, handled_open: ['t1', 't2'] }] };
  }
  return { rows: [], rowCount: 1 };
}

const ghFailing = (failing) => mocks.gh.mockImplementation(async (args) => {
  const target = args.find((arg) => String(arg).includes('notifications/threads/')) || '';
  if (args.includes('user/subscriptions?per_page=100')) return '';
  if (failing === 'all' || failing.some((id) => target.includes(`/${id}`))) throw new Error('GitHub said no');
  return '';
});

beforeEach(() => {
  vi.clearAllMocks();
  inserted = [];
  mocks.accounts.mockResolvedValue([account]);
  mocks.account.mockResolvedValue(account);
  mocks.env.mockResolvedValue({ env: { GH_TOKEN: 'placeholder' }, status: 'ok' });
});

describe('clearFinishedNotifications', () => {
  const rows = { threads: ['t1', 't2'] };
  const setup = () => mocks.query.mockImplementation(async (sql, params) => answer(sql, params, rows));

  it('throws a 502 with the first GitHub error when every thread fails', async () => {
    setup();
    mocks.gh.mockRejectedValue(new Error('GitHub said no'));
    await expect(clearFinishedNotifications({ accountId: account.id })).rejects.toMatchObject({
      status: 502, code: 'GITHUB_NOTIFICATIONS_CLEAR_FAILED', message: expect.stringContaining('GitHub said no'),
    });
  });

  it('returns the counts and first error for a partial clear', async () => {
    setup();
    ghFailing(['t2']);
    expect(await clearFinishedNotifications({ accountId: account.id })).toEqual({ cleared: 1, failed: 1, firstError: 'GitHub said no' });
  });

  it('returns a null firstError when nothing failed', async () => {
    setup();
    ghFailing([]);
    expect(await clearFinishedNotifications({ accountId: account.id })).toEqual({ cleared: 2, failed: 0, firstError: null });
  });
});

describe('resolveWithAgent', () => {
  it('returns the computed mute flag, not a column the re-read left out', async () => {
    mocks.query.mockImplementation(async (sql, params) => (sql.includes('AS muted_in_portos')
      ? { rows: [{ ...threadRow(params[1]), muted_in_portos: true }] }
      : { rows: [threadRow(params[1])] }));
    expect(await resolveWithAgent(account.id, 't1')).toMatchObject({ mutedInPortOS: true });
  });
});

describe('notification audit mute and undo', () => {
  const setup = (change) => mocks.query.mockImplementation(async (sql, params) => answer(sql, params, { threads: [], change }));
  const offeredMute = async () => {
    const audit = await runAccountAudit(account.id);
    return audit.suggestions.find((suggestion) => suggestion.kind === 'mute-handled');
  };

  it('records nothing and throws 502 when no thread could be muted', async () => {
    setup();
    const suggestion = await offeredMute();
    ghFailing('all');
    await expect(applyAuditSuggestion(account.id, suggestion.id)).rejects.toMatchObject({
      status: 502, code: 'GITHUB_AUDIT_MUTE_FAILED', message: expect.stringContaining('GitHub said no'),
    });
    expect(inserted).toEqual([]);
    // Still on offer, not marked applied.
    expect((await runAccountAudit(account.id)).suggestions.find((entry) => entry.id === suggestion.id).applied).toBe(false);
  });

  it('records only the threads that were muted on a partial apply', async () => {
    setup();
    const suggestion = await offeredMute();
    ghFailing(['t2']);
    const result = await applyAuditSuggestion(account.id, suggestion.id);
    expect(result.threadIds).toEqual(['t1']);
    expect(inserted).toHaveLength(1);
  });

  it('leaves the change un-undone when nothing could be resubscribed', async () => {
    setup({ id: 7, account_id: account.id, kind: 'mute-handled', repo_full_name: 'example-org/example-repo', detail: { threadIds: ['t1', 't2'] }, undone_at: null });
    ghFailing('all');
    await expect(undoAuditChange(7)).rejects.toMatchObject({ status: 502, code: 'GITHUB_AUDIT_UNDO_FAILED' });
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('SET undone_at'))).toBe(false);
  });

  it('marks the change undone when at least one thread was resubscribed', async () => {
    setup({ id: 7, account_id: account.id, kind: 'mute-handled', repo_full_name: 'example-org/example-repo', detail: { threadIds: ['t1', 't2'] }, undone_at: null });
    ghFailing(['t2']);
    expect(await undoAuditChange(7)).toEqual({ id: '7', undone: true });
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('SET undone_at'))).toBe(true);
  });
});
