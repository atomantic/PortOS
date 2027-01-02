import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
const mocks = vi.hoisted(() => ({
  account: vi.fn(),
  googleAuth: vi.fn(),
  message: vi.fn(),
  evaluate: vi.fn(),
  write: vi.fn(),
  trash: vi.fn(),
  modify: vi.fn(),
  correction: vi.fn(),
  findOrOpenPage: vi.fn(),
  getPages: vi.fn(),
  isAuthPage: vi.fn(),
  requestHelp: vi.fn(async () => {}),
  completeHelp: vi.fn(async () => []),
}));
vi.mock('./browser/helpRequests.js', () => ({ requestTabHelp: mocks.requestHelp, completeTabHelp: mocks.completeHelp }));
vi.mock('./messageAccounts.js', () => ({ getAccount: mocks.account }));
vi.mock('./messageSync.js', () => ({ getMessage: mocks.message, removeMessageFromCache: mocks.write }));
vi.mock('./messagePlaywrightSync.js', () => ({
  openProviderPage: (_type, url) => mocks.findOrOpenPage(url),
  getPages: (...args) => mocks.getPages(...args),
  isAuthPage: (...args) => mocks.isAuthPage(...args),
  evaluateOnPage: mocks.evaluate,
}));
vi.mock('./messageTriageRules.js', () => ({ recordCorrection: mocks.correction }));
vi.mock('./googleAuth.js', () => ({ getAuthenticatedClient: mocks.googleAuth, GOOGLE_API_TIMEOUT_MS: 30_000 }));
vi.mock('./gmailApi.js', () => ({ createGmailApi: () => ({ trashMessage: mocks.trash, modifyMessage: mocks.modify }) }));
import { executeAction } from './messageActions.js';
const accountId = '11111111-1111-1111-1111-111111111111';
const message = { id: 'requested', subject: 'Status update', from: { name: 'Example Sender', email: 'sender@example.com' }, date: '2026-09-26 10:30' };

// Execute the actual CDP script against a synthetic provider DOM, including the
// production field reader, click, and confirmation loop. No mailbox/network I/O.
function mailbox(records, { remove = true, scroll = false, missingControl = false, pageScroll = false } = {}) {
  const attr = values => ({ getAttribute: name => values[name] ?? null });
  const span = (text, title) => ({ ...attr({ title }), textContent: text });
  const list = { ...attr({}), isConnected: true, parentElement: pageScroll ? { scrollHeight: 100, clientHeight: 10 } : null, scrollHeight: scroll ? 100 : 0, clientHeight: 0 };
  const clicked = [];
  let visible;
  visible = records.map((record, index) => {
    const row = {
      ...attr({ 'data-itemid': record.providerRowId, 'data-legacy-message-id': record.providerRowId }),
      isConnected: true, matches: () => !!record.providerRowId,
      querySelector(selector) {
        if (selector === 'div[aria-label="Select a conversation"] > span[aria-label]') return attr({ 'aria-label': record.from?.name });
        if (selector === 'div[aria-label="Select a conversation"]') return { parentElement: { nextElementSibling: { children: [
          { querySelector: () => attr({ title: record.from?.email }) },
          { querySelectorAll: () => [span(record.subject), span(record.date, record.date)] }, span('Preview')
        ] } } };
        if (selector === '[email]') return { ...attr({ email: record.from?.email, name: record.from?.name }), textContent: record.from?.name };
        if (selector === 'td.xW [title]') return attr({ title: record.date });
        if (selector === '.bog') return span(record.subject);
        return null;
      },
      querySelectorAll: () => missingControl ? [] : ['Archive', 'Delete'].map(label => ({ ...attr({ 'aria-label': label }), click() { clicked.push({ index, label }); if (remove) visible = visible.filter(r => r !== row); } }))
    };
    return row;
  });
  list.querySelectorAll = () => visible;
  mocks.evaluate.mockImplementation((_page, script) => runInNewContext(script, {
    document: { querySelector: () => list }, location: { href: 'https://example.com/inbox' }, setTimeout: callback => callback()
  }));
  return clicked;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.message.mockResolvedValue({ ...message });
  mocks.googleAuth.mockResolvedValue({});
  mocks.correction.mockResolvedValue(undefined);
  mocks.findOrOpenPage.mockResolvedValue({ url: 'https://outlook.office.com/mail/' });
  mocks.getPages.mockResolvedValue([]);
  mocks.isAuthPage.mockReturnValue(false);
});
const MAIL_URLS = { gmail: 'https://mail.google.com/mail/u/0/', outlook: 'https://outlook.office.com/mail/' };
for (const provider of ['gmail', 'outlook']) describe(`${provider} browser identity`, () => {
  beforeEach(() => {
    mocks.account.mockResolvedValue({ type: provider });
    mocks.findOrOpenPage.mockResolvedValue({ url: MAIL_URLS[provider] });
  });
  it('selects the stable ID despite duplicate blank subjects and removes only its cache record', async () => {
    mocks.message.mockResolvedValue({ ...message, subject: '', providerRowId: 'second' });
    const clicked = mailbox([{ ...message, subject: '', providerRowId: 'first' }, { ...message, subject: '', providerRowId: 'second' }]);
    expect(await executeAction(accountId, message.id, 'delete')).toMatchObject({ success: true, messageId: message.id });
    expect(clicked).toEqual([{ index: 1, label: 'Delete' }]);
    expect(mocks.write).toHaveBeenCalledWith(accountId, 'requested');
  });
  it('requires exact legacy identity instead of a subject substring or first row', async () => {
    const clicked = mailbox([{ ...message, subject: 'Re: Status update' }, { ...message, from: { ...message.from, email: 'other@example.com' } }, message]);
    await executeAction(accountId, message.id, 'archive');
    expect(clicked).toEqual([{ index: 2, label: 'Archive' }]);
  });
  it('allows a complete non-scrolling inbox inside a scrollable page', async () => {
    const clicked = mailbox([message], { pageScroll: true });
    await executeAction(accountId, message.id, 'archive');
    expect(clicked).toEqual([{ index: 0, label: 'Archive' }]);
  });
  it('matches a cached ISO timestamp to an equivalent complete provider timestamp', async () => {
    mocks.message.mockResolvedValue({ ...message, date: '2026-09-26T10:30:00.000Z' });
    const clicked = mailbox([{ ...message, date: 'Sat, 26 Sep 2026 10:30:00 GMT' }]);
    await executeAction(accountId, message.id, 'archive');
    expect(clicked).toEqual([{ index: 0, label: 'Archive' }]);
  });
  it.each(['duplicate', 'blank', 'missing-date', 'missing-sender', 'missing-id', 'virtualized'])('rejects %s identity without action or cache writes', async scenario => {
    const target = { ...message };
    if (scenario === 'blank') target.subject = '';
    if (scenario === 'missing-date') target.date = '';
    if (scenario === 'missing-sender') target.from = {};
    if (scenario === 'missing-id') target.providerRowId = 'absent';
    mocks.message.mockResolvedValue(target);
    const clicked = mailbox(scenario === 'duplicate' ? [target, target] : [message], { scroll: scenario === 'virtualized' });
    await expect(executeAction(accountId, message.id, 'delete')).rejects.toMatchObject({ status: 409, code: 'MESSAGE_IDENTITY_CONFLICT' });
    expect(clicked).toEqual([]); expect(mocks.write).not.toHaveBeenCalled(); expect(mocks.correction).not.toHaveBeenCalled();
  });
  it('keeps cache when the row remains or CDP returns no confirmation', async () => {
    mailbox([message], { remove: false });
    await expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({ code: 'MESSAGE_ACTION_UNCONFIRMED' });
    mocks.evaluate.mockResolvedValue(null);
    await expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({ code: 'MESSAGE_ACTION_UNCONFIRMED' });
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('never uses a global action when the target lacks its own control', async () => {
    const clicked = mailbox([message], { missingControl: true });
    await expect(executeAction(accountId, message.id, 'delete')).rejects.toMatchObject({ code: 'MESSAGE_IDENTITY_CONFLICT' });
    expect(clicked).toEqual([]);
  });
});
it('preserves Gmail API-by-ID archive and delete without browser calls', async () => {
  mocks.account.mockResolvedValue({ type: 'gmail' }); mocks.message.mockResolvedValue({ ...message, apiId: 'api-target' });
  await executeAction(accountId, message.id, 'delete'); await executeAction(accountId, message.id, 'archive');
  expect(mocks.trash).toHaveBeenCalledWith('api-target');
  expect(mocks.modify).toHaveBeenCalledWith('api-target', { removeLabelIds: ['INBOX'] });
  expect(mocks.evaluate).not.toHaveBeenCalled();
});

describe('executeAction caller-error statuses', () => {
  beforeEach(() => { mocks.account.mockReset(); mocks.message.mockReset(); });
  it('answers a stale message or account with 404 NOT_FOUND', async () => {
    mocks.account.mockResolvedValueOnce({ id: accountId, type: 'gmail' });
    mocks.message.mockResolvedValueOnce(null);
    await expect(executeAction(accountId, 'gone', 'archive')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', message: 'Message not found' });
    mocks.account.mockResolvedValueOnce(null);
    await expect(executeAction(accountId, 'gone', 'archive')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', message: 'Account not found' });
  });
  it('answers an unknown provider with 400 before opening a browser tab', async () => {
    mocks.account.mockResolvedValue({ type: 'unknown' });
    mocks.message.mockResolvedValue(message);
    await expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({
      status: 400, code: 'UNSUPPORTED_PROVIDER',
    });
    expect(mocks.findOrOpenPage).not.toHaveBeenCalled();
  });

  it('answers a bad action with 400', async () => {
    await expect(executeAction(accountId, 'm', 'explode')).rejects.toMatchObject({ status: 400 });
  });
});

// Regression: a correction write failure cannot turn a completed provider action
// into a failed request that invites a duplicate archive/delete.
it('keeps a confirmed provider action successful when triage persistence fails', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.account.mockResolvedValue({ type: 'outlook' });
  mocks.message.mockResolvedValue({ ...message, evaluation: { action: 'keep' } });
  const clicked = mailbox([message]);
  mocks.correction.mockRejectedValue(new Error('Synthetic sensitive diagnostic'));
  expect(await executeAction(accountId, message.id, 'archive')).toMatchObject({ success: true });
  expect(clicked).toHaveLength(1);
  expect(mocks.correction).toHaveBeenCalledTimes(1);
  expect(mocks.write).toHaveBeenCalledWith(accountId, message.id);
  expect(log).toHaveBeenCalledWith('❌ Message triage correction could not be persisted');
  log.mockRestore();
});

it('ensureProviderPage ignores spoofed tabs while polling after an auth redirect', async () => {
  vi.useFakeTimers();
  try {
    mocks.account.mockResolvedValue({ type: 'outlook' });
    const authPage = { id: 'auth', url: 'https://login.microsoftonline.com/oauth2' };
    const legitPage = { id: 'legit', url: 'https://outlook.office.com/mail/inbox' };
    mocks.findOrOpenPage.mockResolvedValue(authPage);
    mocks.isAuthPage.mockImplementation((page) => page?.id === 'auth');
    mocks.getPages
      .mockResolvedValueOnce([
        { id: 'spoof-1', url: 'https://outlook.office.com.attacker.test/mail/' },
        { id: 'spoof-2', url: 'https://attacker.test/outlook.office.com' },
        { id: 'spoof-3', url: 'http://outlook.office.com/mail/' },
      ])
      .mockResolvedValueOnce([
        { id: 'spoof-1', url: 'https://outlook.office.com.attacker.test/mail/' },
        legitPage,
      ]);
    mocks.evaluate.mockResolvedValue({ success: true, messageId: message.id });

    const pending = executeAction(accountId, message.id, 'archive');
    await vi.advanceTimersByTimeAsync(6000);
    expect(await pending).toMatchObject({ success: true, messageId: message.id });
    expect(mocks.evaluate).toHaveBeenCalledWith(legitPage, expect.any(String));
    expect(mocks.requestHelp).toHaveBeenCalledExactlyOnceWith({ targetId: 'auth', site: 'https://outlook.office.com/mail/', reason: expect.any(String) });
    expect(mocks.completeHelp).toHaveBeenCalledExactlyOnceWith('auth');
  } finally {
    vi.useRealTimers();
  }
});

describe('provider tab on another site', () => {
  beforeEach(() => mocks.account.mockResolvedValue({ type: 'outlook' }));

  it.each(['https://example.com/', 'https://outlook.office.com.attacker.test/mail/', 'http://outlook.office.com/mail/'])(
    'refuses %s without running a script', async url => {
      mocks.findOrOpenPage.mockResolvedValue({ url });
      await expect(executeAction(accountId, message.id, 'delete')).rejects.toMatchObject({ status: 503, code: 'BROWSER_TAB_UNAVAILABLE' });
      expect(mocks.evaluate).not.toHaveBeenCalled();
      expect(mocks.write).not.toHaveBeenCalled();
    });

  it('acts after sign-in lands on a redirected host', async () => {
    vi.useFakeTimers();
    try {
      const signedIn = { id: 'moved', url: 'https://outlook.cloud.microsoft/mail/' };
      mocks.findOrOpenPage.mockResolvedValue({ id: 'auth', url: 'https://login.microsoftonline.com/oauth2' });
      mocks.isAuthPage.mockImplementation(page => page.id === 'auth');
      mocks.getPages.mockResolvedValue([signedIn]);
      mocks.evaluate.mockResolvedValue({ success: true, messageId: message.id });
      const pending = executeAction(accountId, message.id, 'archive');
      await vi.advanceTimersByTimeAsync(3000);
      expect(await pending).toMatchObject({ success: true });
      expect(mocks.evaluate).toHaveBeenCalledWith(signedIn, expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('message action availability errors', () => {
  it('returns 503 when the browser cannot open the provider tab', async () => {
    mocks.account.mockResolvedValue({ type: 'outlook' });
    mocks.findOrOpenPage.mockRejectedValueOnce(new Error('Browser offline'));
    await expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({
      status: 503, code: 'BROWSER_TAB_UNAVAILABLE',
    });
    expect(mocks.evaluate).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('returns 504 when browser login does not finish', async () => {
    vi.useFakeTimers();
    try {
      mocks.account.mockResolvedValue({ type: 'outlook' });
      mocks.findOrOpenPage.mockResolvedValue({ id: 'auth', url: 'https://login.microsoftonline.com/oauth2' });
      mocks.isAuthPage.mockReturnValue(true);
      // The action still waits when the notification cannot be saved.
      mocks.requestHelp.mockRejectedValueOnce(new Error('Store unavailable'));
      const result = expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({
        status: 504, code: 'PROVIDER_LOGIN_TIMEOUT',
        context: { livePath: `/browser/live/auth?${new URLSearchParams({ site: 'https://outlook.office.com/mail/', control: '1' })}` },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      await result;
      expect(mocks.evaluate).not.toHaveBeenCalled();
      expect(mocks.completeHelp).not.toHaveBeenCalled();
      expect(mocks.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting for sign-in when only an embedded frame matches the provider', async () => {
    vi.useFakeTimers();
    try {
      mocks.account.mockResolvedValue({ type: 'outlook' });
      mocks.findOrOpenPage.mockResolvedValue({ id: 'auth', type: 'page', url: 'https://login.live.com/' });
      mocks.isAuthPage.mockImplementation(p => p.id === 'auth');
      mocks.getPages.mockResolvedValue([{ id: 'frame', type: 'iframe', url: 'https://outlook.office.com/mail/' }]);
      const result = expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({
        status: 504, code: 'PROVIDER_LOGIN_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(120_000);
      await result;
      expect(mocks.evaluate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 503 when Google OAuth is unavailable', async () => {
    mocks.account.mockResolvedValue({ type: 'gmail' });
    mocks.message.mockResolvedValue({ ...message, apiId: 'api-target' });
    mocks.googleAuth.mockResolvedValueOnce(null);
    await expect(executeAction(accountId, message.id, 'archive')).rejects.toMatchObject({
      status: 503, code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
    });
    expect(mocks.modify).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
