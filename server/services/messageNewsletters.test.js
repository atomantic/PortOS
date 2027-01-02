import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Everything below the network is real: stores, drafts, the sender and the public fetch guard.
// Gmail, DNS and the HTTP request are fakes, so no mailbox or address is ever contacted.
const net = vi.hoisted(() => ({ http: vi.fn(), dns: vi.fn(), getMessage: vi.fn(), sendMessage: vi.fn(), trash: vi.fn(), modify: vi.fn() }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-newsletters-') }));
vi.mock('./readinessSignal.js', () => ({ noteReadinessChanged: vi.fn() }));
vi.mock('../lib/pinnedHttpRequest.js', () => ({ pinnedHttpRequest: net.http }));
vi.mock('node:dns/promises', () => ({ default: { lookup: net.dns }, lookup: net.dns }));
vi.mock('./googleAuth.js', () => ({ getAuthenticatedClient: async () => ({ getAccessToken: async () => ({}) }), GOOGLE_API_TIMEOUT_MS: 30_000 }));
vi.mock('./gmailApi.js', () => ({
  createGmailApi: () => ({ getMessage: net.getMessage, sendMessage: net.sendMessage, trashMessage: net.trash, modifyMessage: net.modify }),
}));

import { PATHS } from '../lib/fileUtils.js';
import { createAccount } from './messageAccounts.js';
import { listDrafts, reconcileDraftSend } from './messageDrafts.js';
import { getCachedMessages, getMessages } from './messageSync.js';
import {
  clearNewsletterMail, dismissNewsletterRecord, listNewsletterMessages, listNewsletters, requestUnsubscribe, scanNewsletters,
} from './messageNewsletters.js';
import {
  deleteUnsubscribeRecords, dismissUnsubscribeRecord, dismissUnsubscribeRecords,
} from './messageUnsubscribeRecords.js';

const DAY = 24 * 60 * 60 * 1000;
const RECORDS = join(PATHS.messages, 'unsubscribes.json');
const NEWS = { listId: 'news.example.com', url: 'https://news.example.com/u?t=1', mailto: null, oneClick: true };
const MAIL = { listId: null, url: null, mailto: { to: 'leave@example.com', subject: 'stop', body: '' }, oneClick: false };
const KEY = 'list:news.example.com';
const MAIL_KEY = 'from:sender@example.com';

let accountId;
const message = (id, fields = {}) => ({
  id, apiId: `api-${id}`, from: { name: 'Example Sender', email: 'sender@example.com' }, subject: `Issue ${id}`,
  date: new Date(Date.now() - DAY).toISOString(), labels: ['INBOX'], newsletter: NEWS, ...fields,
});
const seed = async (...messages) => {
  await mkdir(join(PATHS.messages, 'cache'), { recursive: true });
  await writeFile(join(PATHS.messages, 'cache', `${accountId}.json`), JSON.stringify({ messages }));
};
const answer = (status) => ({ status, ok: status >= 200 && status < 300, body: null, headers: new Headers({ location: 'https://other.example.com/' }) });
const only = async () => (await listNewsletters()).lists[0];
const ask = (fields = {}) => requestUnsubscribe({ accountId, listKey: KEY, messageId: 'a', ...fields });
const cachedIds = async () => (await getCachedMessages(accountId)).map(({ id }) => id);

beforeEach(async () => {
  await rm(PATHS.messages, { recursive: true, force: true });
  for (const fake of Object.values(net)) fake.mockReset();
  net.dns.mockResolvedValue({ address: '93.184.216.34', family: 4 });
  net.http.mockResolvedValue(answer(200));
  net.sendMessage.mockResolvedValue({ id: 'sent' });
  net.trash.mockResolvedValue({});
  net.modify.mockResolvedValue({});
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  ({ id: accountId } = await createAccount({ name: 'Example mailbox', type: 'gmail' }));
});
afterEach(() => vi.useRealTimers());
afterAll(cleanupTempDataRoots);

const expectNothingSent = () => {
  for (const fake of [net.http, net.sendMessage, net.trash, net.modify]) expect(fake).not.toHaveBeenCalled();
};

describe('finding newsletters', () => {
  it('groups by list id, then by sender, and leaves out Spam, Trash and mail without the header', async () => {
    await createAccount({ name: 'Example Outlook', type: 'outlook' });
    await createAccount({ name: 'Example Teams', type: 'teams' });
    await seed(
      message('a', { date: '2026-01-01T00:00:00.000Z' }),
      message('b', { date: '2026-01-02T00:00:00.000Z', from: { name: 'Example News', email: 'other@example.com' } }),
      message('c', { newsletter: MAIL }),
      message('spam', { labels: ['SPAM'] }), message('trash', { labels: ['TRASH'] }),
      message('personal', { newsletter: null }), message('old', { newsletter: undefined }),
    );
    const view = await listNewsletters();
    expect(view.accounts).toEqual([
      { id: accountId, name: 'Example mailbox', type: 'gmail', supported: true, unscanned: 1 },
      expect.objectContaining({ name: 'Example Outlook', supported: false }),
    ]);
    expect(view.lists).toMatchObject([
      { key: KEY, groupedBy: 'list-id', name: 'Example News', messageIds: ['b', 'a'], latestAt: '2026-01-02T00:00:00.000Z', sampleSubject: 'Issue b',
        method: { type: 'one-click', destination: 'news.example.com' }, sourceMessageId: 'b', request: null, canRequest: true },
      { key: MAIL_KEY, groupedBy: 'sender', messageIds: ['c'], method: { type: 'email', destination: 'leave@example.com' } },
    ]);
    expectNothingSent();
    expect(net.getMessage).not.toHaveBeenCalled();
  });

  it('scans metadata only, once per message, and keeps failures unscanned', async () => {
    await seed(...['a', 'plain', 'gone', 'flaky', 'moved'].map(id => message(id, { newsletter: undefined })), message('known'));
    const headers = [{ name: 'List-Unsubscribe', value: '<mailto:leave@example.com>' }];
    net.getMessage.mockImplementation(async (id) => {
      if (id === 'api-gone') throw Object.assign(new Error('gone'), { response: { status: 404 } });
      if (id === 'api-flaky') throw new Error('timeout');
      return { id, labelIds: [id === 'api-moved' ? 'SPAM' : 'INBOX'], payload: { headers: id === 'api-plain' ? [] : headers } };
    });
    const [first, second] = await Promise.all([scanNewsletters(accountId), scanNewsletters(accountId)]);
    expect(first).toEqual({ scanned: 4, failed: 1 });
    expect(second).toBe(first);
    expect(net.getMessage).toHaveBeenCalledTimes(5);
    for (const [, options] of net.getMessage.mock.calls) expect(options.format).toBe('metadata');
    const byId = new Map((await getCachedMessages(accountId)).map(entry => [entry.id, entry]));
    expect(byId.get('plain').newsletter).toBeNull();
    expect(byId.get('gone').newsletter).toBeNull();
    expect(byId.get('flaky')).not.toHaveProperty('newsletter');
    const view = await listNewsletters();
    expect(view.accounts[0].unscanned).toBe(1);
    expect(view.lists.map(({ key, messageIds }) => [key, messageIds]).sort()).toEqual([[MAIL_KEY, ['a']], [KEY, ['known']]]);
    expectNothingSent();
  });

  it('refuses an account without header access, and keeps Gmail out of model reads', async () => {
    const outlook = await createAccount({ name: 'Example Outlook', type: 'outlook' });
    await expect(scanNewsletters(outlook.id)).rejects.toMatchObject({ code: 'NEWSLETTERS_NOT_SUPPORTED' });
    await seed(message('a'));
    expect((await getMessages({ forModel: true })).messages).toEqual([]);
  });
});

describe('one-click requests', () => {
  beforeEach(() => seed(message('a')));

  it('posts the RFC 8058 body without cookies, after the claim is on disk', async () => {
    net.http.mockImplementation(async () => {
      expect(JSON.parse(await readFile(RECORDS, 'utf8'))).toMatchObject([{ status: 'sending', destination: 'news.example.com' }]);
      return answer(200);
    });
    expect(await ask()).toMatchObject({ status: 'requested', method: 'one-click' });
    expect(net.http).toHaveBeenCalledOnce();
    const [url, options] = net.http.mock.calls[0];
    expect(url).toBe(NEWS.url);
    expect(options).toMatchObject({ method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(Object.keys(options.headers)).toEqual(['content-type']);
    expect(await only()).toMatchObject({ request: { status: 'requested' }, canRequest: false, stillSending: false });
  });

  it('sends one request for a double click and for a second tab', async () => {
    const results = await Promise.allSettled([ask(), ask(), ask()]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.http).toHaveBeenCalledOnce();
  });

  it.each([
    ['a private address', () => net.dns.mockResolvedValue({ address: '10.0.0.5', family: 4 }), 0],
    ['a redirect', () => net.http.mockResolvedValue(answer(302)), 1],
    ['an HTTP refusal', () => net.http.mockResolvedValue(answer(404)), 1],
  ])('records %s as failed', async (_name, arrange, calls) => {
    arrange();
    expect(await ask()).toMatchObject({ status: 'failed', detail: expect.any(String) });
    expect(net.http).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ['a lost reply', () => net.http.mockRejectedValue(new Error('socket hang up'))],
    ['a server error', () => net.http.mockResolvedValue(answer(502))],
  ])('records %s as unknown and repeats it only for a new click on that attempt', async (_name, arrange) => {
    arrange();
    const first = await ask();
    expect(first.status).toBe('unknown');
    await listNewsletters();
    await expect(ask()).rejects.toMatchObject({ code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.http).toHaveBeenCalledOnce();
    net.http.mockResolvedValue(answer(200));
    expect(await ask({ previousRequestId: first.id })).toMatchObject({ status: 'requested' });
    await expect(ask({ previousRequestId: first.id })).rejects.toMatchObject({ code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.http).toHaveBeenCalledTimes(2);
  });

  it('reads a request cut off by a crash as unknown', async () => {
    await writeFile(RECORDS, JSON.stringify([{
      id: 'cut-off', accountId, listKey: KEY, name: 'Example', method: 'one-click', destination: 'news.example.com', status: 'sending', requestedAt: new Date().toISOString(),
    }]));
    expect((await only()).request.status).toBe('unknown');
    await expect(ask()).rejects.toMatchObject({ code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.http).not.toHaveBeenCalled();
  });

  it('sends nothing when the claim cannot be stored safely', async () => {
    await writeFile(RECORDS, '{broken');
    await expect(ask()).rejects.toMatchObject({ status: 503, code: 'UNSUBSCRIBE_RECORDS_UNAVAILABLE' });
    expect(await readFile(RECORDS, 'utf8')).toBe('{broken');
    expect(net.http).not.toHaveBeenCalled();
  });

  it.each([
    ['without a DKIM pass', { newsletter: { ...NEWS, oneClick: false } }, 'UNSUBSCRIBE_NOT_SUPPORTED'],
    ['with an http link', { newsletter: { ...NEWS, url: 'http://news.example.com/u', oneClick: false } }, 'UNSUBSCRIBE_NOT_SUPPORTED'],
    ['in Spam', { labels: ['SPAM'] }, 'NEWSLETTER_CHANGED'],
  ])('never contacts the sender of a message %s', async (_name, fields, code) => {
    await seed(message('a', fields));
    await expect(ask()).rejects.toMatchObject({ code });
    expectNothingSent();
  });

  it('labels mail that arrives 10 days after the request and then allows another one', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 11 * DAY });
    const { id } = await ask();
    vi.useRealTimers();
    await seed(message('a', { date: new Date(Date.now() - 2 * DAY).toISOString() }));
    expect(await only()).toMatchObject({ stillSending: false, canRequest: false });
    await seed(message('a', { date: new Date().toISOString() }));
    expect(await only()).toMatchObject({ stillSending: true, canRequest: true, request: { status: 'requested' } });
    expect(await ask({ previousRequestId: id })).toMatchObject({ status: 'requested' });
  });

  it('forgets the requests of a deleted account', async () => {
    await ask();
    await deleteUnsubscribeRecords(accountId);
    expect((await only()).request).toBeNull();
  });
});

describe('email requests', () => {
  const askByMail = (fields) => ask({ listKey: MAIL_KEY, ...fields });
  const gmailError = (status) => Object.assign(new Error('refused'), status && { response: { status } });
  beforeEach(() => seed(message('a', { newsletter: MAIL })));

  it('sends one draft through the Messages sender', async () => {
    expect(await askByMail()).toMatchObject({ status: 'requested', destination: 'leave@example.com' });
    await expect(askByMail()).rejects.toMatchObject({ code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.sendMessage).toHaveBeenCalledOnce();
    const wire = Buffer.from(net.sendMessage.mock.calls[0][0].raw, 'base64url').toString();
    expect(wire.split('\r\n\r\n')[0].split('\r\n').slice(0, 2)).toEqual(['To: leave@example.com', 'Subject: stop']);
    expect(await listDrafts()).toMatchObject([{ status: 'sent', generatedBy: 'newsletter-unsubscribe', sendAttempts: [{ outcome: 'sent' }] }]);
    expect(net.http).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed email unknown until its draft is reconciled', async () => {
    net.sendMessage.mockRejectedValue(gmailError());
    const { id, status } = await askByMail();
    expect(status).toBe('unknown');
    expect(await only()).toMatchObject({ canRequest: false, request: { status: 'unknown' } });
    await expect(askByMail({ previousRequestId: id })).rejects.toMatchObject({ code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.sendMessage).toHaveBeenCalledOnce();
    const [draft] = await listDrafts();
    await reconcileDraftSend(draft.id, { attemptId: draft.sendAttemptId, outcome: 'sent' });
    expect((await only()).request.status).toBe('requested');
  });

  it('repeats a failed email from the same draft', async () => {
    net.sendMessage.mockRejectedValueOnce(gmailError(400));
    const { id, status } = await askByMail();
    expect(status).toBe('failed');
    expect(await askByMail({ previousRequestId: id })).toMatchObject({ status: 'requested' });
    expect(await listDrafts()).toMatchObject([{ status: 'sent', sendAttempts: [{ outcome: 'failed' }, { outcome: 'sent' }] }]);
  });
});

describe('clearing mail', () => {
  const clear = (messageIds, action = 'trash') => clearNewsletterMail({ accountId, listKey: KEY, messageIds, action });
  beforeEach(() => seed(message('a'), message('b'), message('new'), message('foreign', { newsletter: MAIL }), message('personal', { newsletter: null })));

  it('moves only the confirmed messages of this list', async () => {
    expect(await clear(['a', 'b', 'foreign', 'personal', 'missing'])).toEqual({ action: 'trash', movedIds: ['a', 'b'], failed: 0, skipped: 3 });
    expect(net.trash.mock.calls).toEqual([['api-a'], ['api-b']]);
    expect(net.modify).not.toHaveBeenCalled();
    expect(await cachedIds()).toEqual(['new', 'foreign', 'personal']);
  });

  it('archives by removing the inbox label, reports partial failure and keeps what did not move', async () => {
    net.modify.mockImplementation(async (id) => { if (id === 'api-b') throw new Error('rate limited'); });
    expect(await clear(['a', 'b'], 'archive')).toEqual({ action: 'archive', movedIds: ['a'], failed: 1, skipped: 0 });
    expect(net.modify).toHaveBeenCalledWith('api-a', { removeLabelIds: ['INBOX'] });
    expect(net.trash).not.toHaveBeenCalled();
    expect(await cachedIds()).toEqual(['b', 'new', 'foreign', 'personal']);
  });

  it('refuses ids of another account', async () => {
    const other = await createAccount({ name: 'Second mailbox', type: 'gmail' });
    expect(await clearNewsletterMail({ accountId: other.id, listKey: KEY, messageIds: ['a'], action: 'trash' })).toMatchObject({ movedIds: [], skipped: 1 });
    expectNothingSent();
  });

  it('keeps the request visible after its mail is gone', async () => {
    await ask();
    await clear(['a', 'b', 'new']);
    expect((await listNewsletters()).lists.find(({ key }) => key === KEY))
      .toMatchObject({ name: 'Example Sender', groupedBy: 'list-id', messageIds: [], method: null, request: { status: 'requested' } });
  });
});

describe('previewing newsletter messages', () => {
  it('returns cached messages for one list with detached 100-char previews and never contacts senders', async () => {
    const longBody = 'A'.repeat(150);
    await seed(
      message('a', { date: '2026-01-01T00:00:00.000Z', subject: 'First issue', bodyText: longBody }),
      message('b', { date: '2026-01-02T00:00:00.000Z', subject: 'Second issue', bodyText: 'Short snippet' }),
      message('other', { newsletter: MAIL, bodyText: 'Other list' }),
      message('spam', { labels: ['SPAM'], bodyText: 'Spam body' }),
    );
    const result = await listNewsletterMessages({ accountId, listKey: KEY });
    expect(result).toEqual({
      messages: [
        {
          id: 'b', subject: 'Second issue', date: '2026-01-02T00:00:00.000Z',
          from: { name: 'Example Sender', email: 'sender@example.com' }, preview: 'Short snippet',
        },
        {
          id: 'a', subject: 'First issue', date: '2026-01-01T00:00:00.000Z',
          from: { name: 'Example Sender', email: 'sender@example.com' }, preview: 'A'.repeat(100),
        },
      ],
    });
    expectNothingSent();
    expect(net.getMessage).not.toHaveBeenCalled();
  });

  it('refuses previewing an unsupported account', async () => {
    const outlook = await createAccount({ name: 'Example Outlook', type: 'outlook' });
    await expect(listNewsletterMessages({ accountId: outlook.id, listKey: KEY })).rejects.toMatchObject({ code: 'NEWSLETTERS_NOT_SUPPORTED' });
  });
});

describe('dismissing unsubscribe records', () => {
  it('removes a single cleared record when account, cleared state, and receipt id match', async () => {
    await seed(message('a'));
    const rec = await ask();
    await clearNewsletterMail({ accountId, listKey: KEY, messageIds: ['a'], action: 'archive' });
    expect(await dismissNewsletterRecord({ accountId, listKey: KEY, requestId: rec.id })).toEqual({
      dismissed: 1,
      skipped: 0,
      dismissedRecords: [{ accountId, listKey: KEY, requestId: rec.id }],
    });
    expect(JSON.parse(await readFile(RECORDS, 'utf8'))).toEqual([]);
    expect((await listNewsletters()).lists).toEqual([]);
  });

  it('refuses single dismissal while the list still has cached mail, keeping the duplicate-request guard intact', async () => {
    await seed(message('a'));
    const rec = await ask();
    await expect(dismissNewsletterRecord({ accountId, listKey: KEY, requestId: rec.id }))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
    expect(JSON.parse(await readFile(RECORDS, 'utf8'))).toMatchObject([{ id: rec.id, listKey: KEY, status: 'requested' }]);
    await expect(ask()).rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_ALREADY_REQUESTED' });
    expect(net.http).toHaveBeenCalledOnce();
  });

  it('refuses dismissal when the receipt id is stale or the account is invalid', async () => {
    await seed(message('a'));
    const rec = await ask();
    await clearNewsletterMail({ accountId, listKey: KEY, messageIds: ['a'], action: 'archive' });
    await expect(dismissNewsletterRecord({ accountId, listKey: KEY, requestId: '00000000-0000-4000-8000-000000000000' }))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
    const outlook = await createAccount({ name: 'Example Outlook', type: 'outlook' });
    await expect(dismissNewsletterRecord({ accountId: outlook.id, listKey: KEY, requestId: rec.id }))
      .rejects.toMatchObject({ code: 'NEWSLETTERS_NOT_SUPPORTED' });
    await expect(dismissNewsletterRecord({ accountId: '00000000-0000-4000-8000-000000000001', listKey: KEY, requestId: rec.id }))
      .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(JSON.parse(await readFile(RECORDS, 'utf8'))).toMatchObject([{ id: rec.id }]);
  });

  it('dismisses only the exact requested cleared records while keeping unrequested, active, and protected records intact', async () => {
    const secondKey = 'list:keep.example.com';
    const hiddenClearedKey = 'list:hidden.example.com';
    await seed(
      message('a'),
      message('active', { newsletter: { ...NEWS, listId: 'keep.example.com' } }),
      message('hidden', { newsletter: { ...NEWS, listId: 'hidden.example.com' } }),
      message('mail', { newsletter: MAIL }),
    );
    const recA = await ask();
    const recActive = await requestUnsubscribe({ accountId, listKey: secondKey, messageId: 'active' });
    await requestUnsubscribe({ accountId, listKey: hiddenClearedKey, messageId: 'hidden' });
    // Unsettled unknown email draft on MAIL_KEY
    net.sendMessage.mockRejectedValueOnce(new Error('network lost'));
    const recMail = await requestUnsubscribe({ accountId, listKey: MAIL_KEY, messageId: 'mail' });
    await clearNewsletterMail({ accountId, listKey: KEY, messageIds: ['a'], action: 'trash' });
    await clearNewsletterMail({ accountId, listKey: hiddenClearedKey, messageIds: ['hidden'], action: 'trash' });
    await clearNewsletterMail({ accountId, listKey: MAIL_KEY, messageIds: ['mail'], action: 'trash' });

    const result = await dismissNewsletterRecord({
      records: [
        { accountId, listKey: KEY, requestId: recA.id },
        { accountId, listKey: secondKey, requestId: recActive.id },
        { accountId, listKey: MAIL_KEY, requestId: recMail.id },
      ],
    });
    expect(result).toEqual({
      dismissed: 1,
      skipped: 2,
      dismissedRecords: [{ accountId, listKey: KEY, requestId: recA.id }],
    });
    const stored = JSON.parse(await readFile(RECORDS, 'utf8'));
    expect(stored.map(r => r.listKey).sort()).toEqual([MAIL_KEY, hiddenClearedKey, secondKey]);
  });

  it('refuses dismissing a record while it is actively sending', async () => {
    await seed(message('a'));
    let releaseHttp;
    net.http.mockImplementationOnce(() => new Promise(resolve => { releaseHttp = () => resolve(answer(200)); }));
    const inFlight = ask();
    // Wait until the sending record is written and claimed.
    let sendingId;
    await vi.waitFor(async () => {
      const stored = JSON.parse(await readFile(RECORDS, 'utf8'));
      expect(stored[0]?.status).toBe('sending');
      sendingId = stored[0].id;
    });
    await expect(dismissUnsubscribeRecord(accountId, KEY, { requestId: sendingId }))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
    await expect(dismissUnsubscribeRecords([{ accountId, listKey: KEY, requestId: sendingId }]))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
    releaseHttp();
    await inFlight;
  });

  it('refuses dismissing an unsettled unknown email draft until reconciled', async () => {
    await seed(message('a', { newsletter: MAIL }));
    net.sendMessage.mockRejectedValueOnce(new Error('network lost'));
    const rec = await requestUnsubscribe({ accountId, listKey: MAIL_KEY, messageId: 'a' });
    await clearNewsletterMail({ accountId, listKey: MAIL_KEY, messageIds: ['a'], action: 'archive' });
    await expect(dismissNewsletterRecord({ accountId, listKey: MAIL_KEY, requestId: rec.id }))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
    await expect(dismissNewsletterRecord({ records: [{ accountId, listKey: MAIL_KEY, requestId: rec.id }] }))
      .rejects.toMatchObject({ status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });

    const [draft] = await listDrafts();
    await reconcileDraftSend(draft.id, { attemptId: draft.sendAttemptId, outcome: 'sent' });
    expect(await dismissNewsletterRecord({ accountId, listKey: MAIL_KEY, requestId: rec.id })).toEqual({
      dismissed: 1,
      skipped: 0,
      dismissedRecords: [{ accountId, listKey: MAIL_KEY, requestId: rec.id }],
    });
  });
});
