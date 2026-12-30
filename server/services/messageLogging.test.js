import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

const doubles = vi.hoisted(() => ({
  files: new Map(),
  send: vi.fn(), list: vi.fn(), get: vi.fn(), trash: vi.fn(), modify: vi.fn(),
  fetch: vi.fn(), token: vi.fn(), evaluate: vi.fn(), tabUrl: ''
}));
vi.mock('../lib/fileUtils.js', async (original) => ({
  ...await original(),
  PATHS: { messages: '/mock/messages' },
  ensureDir: async () => {},
  readJSONFile: async (path, defaultValue, options = {}) => {
    const content = doubles.files.get(path);
    if (content == null) return defaultValue;
    try {
      const parsed = JSON.parse(content);
      if (options.allowArray === false && Array.isArray(parsed)) throw new Error('array not allowed');
      return parsed;
    } catch (error) {
      if (options.strict) throw error;
      return defaultValue;
    }
  },
  readJSONFileStrict: async (path, fallback) => ({
    ok: true, value: doubles.files.has(path) ? JSON.parse(doubles.files.get(path)) : fallback
  }),
  tryReadFile: async path => doubles.files.get(path) ?? null,
  atomicWrite: async (path, value) => { doubles.files.set(path, JSON.stringify(value)); }
}));
vi.mock('./readinessSignal.js', () => ({ noteReadinessChanged: () => {} }));
vi.mock('./googleAuth.js', () => ({ getAuthenticatedClient: async () => ({ getAccessToken: async () => ({ token: 'synthetic-token' }) }), GOOGLE_API_TIMEOUT_MS: 30_000 }));
vi.mock('./gmailApi.js', () => ({
  createGmailApi: () => ({
    sendMessage: doubles.send, listMessages: doubles.list, getMessage: doubles.get,
    trashMessage: doubles.trash, modifyMessage: doubles.modify,
    listSendAs: async () => ({ sendAs: [] })
  })
}));
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: doubles.fetch }));
vi.mock('./messageTokenExtractor.js', () => ({ getToken: doubles.token, clearTokenCache: () => {} }));
vi.mock('./browserService.js', () => ({
  findOrOpenPage: async url => ({ url, webSocketDebuggerUrl: 'ws://example.invalid' }),
  listCdpPages: async () => [{ url: doubles.tabUrl, webSocketDebuggerUrl: 'ws://example.invalid' }],
  isAuthPage: () => false,
  evaluateOnPage: doubles.evaluate
}));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
vi.mock('./humanActivity.js', () => ({ recordEvents: async () => ({ recorded: 0 }) }));
vi.mock('./tribe.js', () => ({ autoLogTouchpoints: async () => ({ created: 0 }) }));
vi.mock('./messageTriageRules.js', () => ({ recordCorrection: async () => {} }));

import { createAccount } from './messageAccounts.js';
import { createDraft, getDraft, updateDraft } from './messageDrafts.js';
import { sendDraft } from './messageSender.js';
import { syncAccount, refreshMessage, getMessage } from './messageSync.js';
import { syncOutlookApi } from './messageApiSync.js';
import { executeAction } from './messageActions.js';
import { syncPlaywright, sendPlaywright } from './messagePlaywrightSync.js';

const PRIVATE = {
  subject: 'SYNTHETIC_PRIVATE_SUBJECT',
  body: 'SYNTHETIC_PRIVATE_BODY',
  name: 'SYNTHETIC_PRIVATE_DISPLAY_NAME',
  email: 'synthetic-private@example.com'
};
const credential = 'Bearer synthetic-credential-must-not-be-logged';
const failure = () => Object.assign(
  new Error(Object.values(PRIVATE).join(' ') + ' ' + credential),
  { code: PRIVATE.subject, response: { status: 403 } }
);
let logs;
function output() { return logs.flatMap(spy => spy.mock.calls.flat()).join('\n'); }
function expectPrivateOutputAbsent() {
  for (const marker of [...Object.values(PRIVATE), credential]) expect(output()).not.toContain(marker);
}
function seedMessage(account) {
  const message = { id: 'local-message-1', apiId: 'api-message-1', subject: PRIVATE.subject, bodyText: PRIVATE.body, from: { name: PRIVATE.name, email: PRIVATE.email } };
  doubles.files.set(join('/mock/messages/cache', account.id + '.json'), JSON.stringify({ messages: [message] }));
  return message;
}

beforeEach(() => {
  doubles.tabUrl = 'https://outlook.office.com/mail/';
  vi.clearAllMocks();
  doubles.files.clear();
  doubles.send.mockResolvedValue({ id: 'api-message-1' });
  doubles.list.mockResolvedValue({ messages: [] });
  doubles.get.mockResolvedValue({});
  doubles.token.mockResolvedValue({ token: 'synthetic-token' });
  doubles.evaluate.mockResolvedValue({ notInInbox: true, error: 'Not found' });
  logs = ['log', 'warn', 'error'].map(method => vi.spyOn(console, method).mockImplementation(() => {}));
});
afterEach(() => vi.restoreAllMocks());

describe('mailbox operational log privacy', () => {
  it('creates and sends drafts without duplicating content, including provider failure diagnostics', async () => {
    const account = await createAccount({ ...PRIVATE, type: 'gmail' });
    const draft = await createDraft({ ...PRIVATE, to: [PRIVATE.email], accountId: account.id });
    await updateDraft(draft.id, { status: 'approved' });
    expect(await sendDraft(draft.id)).toEqual({ success: true });
    expect((await getDraft(draft.id)).status).toBe('sent');
    expect((await getDraft(draft.id)).body).toBe(PRIVATE.body);

    const failedDraft = await createDraft({ ...PRIVATE, to: [PRIVATE.email], accountId: account.id });
    await updateDraft(failedDraft.id, { status: 'approved' });
    doubles.send.mockRejectedValueOnce(failure());
    expect(await sendDraft(failedDraft.id)).toMatchObject({ success: false, code: 'GMAIL_SEND_FAILED' });
    expect((await getDraft(failedDraft.id)).status).toBe('failed');
    expect(output()).toContain(draft.id);
    expect(output()).toContain(account.id);
    expect(output()).toContain('HTTP 403');
    expect(output()).toContain('GMAIL_SEND_FAILED');
    expectPrivateOutputAbsent();
  });

  it('syncs accounts without names or addresses and keeps transport errors bounded', async () => {
    const account = await createAccount({ ...PRIVATE, type: 'gmail' });
    await syncAccount(account.id);
    doubles.list.mockRejectedValueOnce(failure());
    await syncAccount(account.id);
    expect(output()).toContain(account.id);
    expect(output()).toContain('HTTP 403');
    expectPrivateOutputAbsent();
  });

  it('does not log Outlook response bodies or token diagnostics while falling back', async () => {
    const account = await createAccount({ ...PRIVATE, type: 'outlook' });
    doubles.fetch.mockResolvedValue({ ok: false, status: 403, text: async () => failure().message });
    expect(await syncOutlookApi(account, {})).toMatchObject({ status: 'api-error' });
    doubles.token.mockResolvedValueOnce({ error: true, message: failure().message });
    expect(await syncOutlookApi(account, {})).toBeNull();
    doubles.evaluate.mockResolvedValueOnce([]);
    await syncPlaywright(account, { messages: [] });
    await sendPlaywright(account, PRIVATE);
    expect(output()).toContain('HTTP 403');
    expect(output()).toContain(account.id);
    expectPrivateOutputAbsent();
  });

  it('refreshes and removes an Outlook message without logging its subject', async () => {
    const account = await createAccount({ ...PRIVATE, type: 'outlook' });
    const message = seedMessage(account);
    doubles.evaluate.mockResolvedValueOnce({ found: false, hasListbox: true });
    await refreshMessage(account.id, message.id);
    doubles.evaluate.mockResolvedValueOnce({ success: true, messageId: message.id });
    expect(await executeAction(account.id, message.id, 'archive')).toMatchObject({ success: true });
    expect(await getMessage(account.id, message.id)).toBeNull();
    expect(output()).toContain(message.id);
    expectPrivateOutputAbsent();
  });

  it('archives and deletes Gmail messages through the API and browser fallback without subjects', async () => {
    const account = await createAccount({ ...PRIVATE, type: 'gmail' });
    for (const action of ['archive', 'delete']) {
      const message = seedMessage(account);
      expect(await executeAction(account.id, message.id, action)).toMatchObject({ success: true });
      expect(await getMessage(account.id, message.id)).toBeNull();
    }
    const message = seedMessage(account);
    delete message.apiId;
    doubles.tabUrl = 'https://mail.google.com/mail/u/0/';
    doubles.files.set(join('/mock/messages/cache', account.id + '.json'), JSON.stringify({ messages: [message] }));
    doubles.evaluate.mockResolvedValueOnce({ success: true, messageId: message.id });
    expect(await executeAction(account.id, message.id, 'delete')).toMatchObject({ success: true });
    expect(doubles.modify).toHaveBeenCalledOnce();
    expect(doubles.trash).toHaveBeenCalledOnce();
    expect(output()).toContain(message.id);
    expectPrivateOutputAbsent();
  });
});
