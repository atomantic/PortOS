import { describe, it, expect, vi, beforeEach } from 'vitest';

// #15308: live Gmail sync records each message's RFC-822 Message-ID (the key the
// Takeout importer uses) and backfills it onto messages cached before it existed.
const gmail = vi.hoisted(() => ({ listed: [], details: new Map(), metadata: new Map(), metadataCalls: [], sendMessage: vi.fn() }));

vi.mock('./googleAuth.js', () => ({
  getAuthenticatedClient: async () => ({ getAccessToken: async () => ({}) }),
  GOOGLE_API_TIMEOUT_MS: 30_000,
}));
vi.mock('./gmailApi.js', () => ({
  createGmailApi: () => ({
    sendMessage: gmail.sendMessage,
    listSendAs: async () => ({ sendAs: [] }),
    listMessages: async () => ({ messages: gmail.listed }),
    getMessage: async (id, { format }) => {
      if (format === 'full') return gmail.details.get(id);
      gmail.metadataCalls.push(id);
      const answer = gmail.metadata.get(id);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }),
}));

import { sendGmail, syncGmail, RFC_MESSAGE_ID_BACKFILL_MAX } from './messageGmailSync.js';

const headers = (messageId) => [
  { name: 'From', value: 'Friend <friend@example.com>' },
  { name: 'Subject', value: 'Hello' },
  ...(messageId ? [{ name: 'Message-ID', value: messageId }] : []),
];
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

beforeEach(() => {
  gmail.listed = [];
  gmail.details.clear();
  gmail.metadata.clear();
  gmail.metadataCalls = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('syncGmail Message-ID identity (#15308)', () => {
  it('records the normalized Message-ID on fetched mail and backfills cached mail without an extra fetch for this sync\'s messages', async () => {
    gmail.listed = [{ id: 'fresh', threadId: 't1' }, { id: 'no-header', threadId: 't2' }];
    for (const [id, messageId] of [['fresh', ' <fresh@example.com> '], ['no-header', null]]) {
      gmail.details.set(id, { id, labelIds: ['INBOX'], payload: { headers: headers(messageId) }, internalDate: '1720000000000' });
    }
    gmail.metadata.set('cached', { id: 'cached', payload: { headers: [{ name: 'Message-ID', value: '<cached@example.com>' }] } });
    gmail.metadata.set('deleted', httpError(404));
    gmail.metadata.set('flaky', httpError(503));
    const cache = { messages: [
      { apiId: 'cached' },
      { apiId: 'deleted' },
      { apiId: 'flaky' },
      { apiId: 'known', rfcMessageId: 'known@example.com' },
      { apiId: 'fresh' },
      { externalId: 'browser-only' },
    ] };

    const result = await syncGmail({ id: 'acct', type: 'gmail', syncConfig: { ingestSent: false } }, cache, null, { mode: 'unread' });

    expect(result.messages.map((m) => [m.apiId, m.rfcMessageId])).toEqual([['fresh', 'fresh@example.com'], ['no-header', '']]);
    // Only cached API messages with an unknown Message-ID that this sync did not
    // fetch in full get a metadata request.
    expect(gmail.metadataCalls.sort()).toEqual(['cached', 'deleted', 'flaky']);
    const byApiId = new Map(cache.messages.map((m) => [m.apiId, m]));
    expect(byApiId.get('cached').rfcMessageId).toBe('cached@example.com');
    // A message Gmail no longer has is settled; a transient failure retries next sync.
    expect(byApiId.get('deleted').rfcMessageId).toBe('');
    expect(byApiId.get('flaky')).not.toHaveProperty('rfcMessageId');
    expect(byApiId.get('known').rfcMessageId).toBe('known@example.com');
  });

  it('caches the parsed newsletter headers, and null for mail without them', async () => {
    gmail.listed = [{ id: 'news' }, { id: 'personal' }];
    gmail.details.set('news', { id: 'news', labelIds: ['INBOX'], internalDate: '1720000000000',
      payload: { headers: [...headers('<n@example.com>'), { name: 'List-Unsubscribe', value: '<mailto:leave@example.com>' }] } });
    gmail.details.set('personal', { id: 'personal', labelIds: ['INBOX'], internalDate: '1720000000000', payload: { headers: headers('<p@example.com>') } });

    const { messages } = await syncGmail({ id: 'acct', syncConfig: { ingestSent: false } }, { messages: [] });

    expect(messages[0].newsletter).toMatchObject({ mailto: { to: 'leave@example.com' }, oneClick: false });
    expect(messages[1].newsletter).toBeNull();
  });

  it('sends an opt-out attempt Message-ID and preserves its direct reply header and receipt time', async () => {
    const account = { id: 'acct', type: 'gmail', syncConfig: { ingestSent: false } };
    gmail.sendMessage.mockResolvedValue({ id: 'sent' });
    expect(await sendGmail(account, { generatedBy: 'privacy-optout', sendAttemptId: 'example-attempt', to: ['broker@example.com'] }))
      .toEqual({ success: true });
    const wire = Buffer.from(gmail.sendMessage.mock.calls[0][0].raw, 'base64url').toString();
    const messageId = wire.match(/^Message-ID: ([^\r\n]+)/m)?.[1];
    expect(messageId).toBe('<portos-optout-example-attempt@requests.invalid>');
    gmail.listed = [{ id: 'reply', threadId: 'thread' }];
    gmail.details.set('reply', { id: 'reply', labelIds: ['INBOX'], internalDate: '1720000000000',
      payload: { headers: [{ name: 'In-Reply-To', value: messageId }] } });
    const result = await syncGmail(account, { messages: [] }, null, { mode: 'unread' });
    expect(result.messages).toMatchObject([{ inReplyTo: messageId, date: new Date(1720000000000).toISOString() }]);
  });

  it('unfolds sender headers and drops sender values with leftover control characters', async () => {
    gmail.listed = [{ id: 'folded' }, { id: 'malformed' }];
    for (const [id, value] of [
      ['folded', '"Example\r\n\tName"\r\n <friend@example.com>'],
      ['malformed', 'Example\nName <friend@example.com>']
    ]) {
      gmail.details.set(id, { id, labelIds: ['INBOX'], internalDate: '1720000000000',
        payload: { headers: [{ name: 'From', value }] } });
    }
    const result = await syncGmail({ id: 'acct', syncConfig: { ingestSent: false } }, { messages: [] });
    expect(result.messages).toMatchObject([
      { apiId: 'folded', from: { name: 'Example Name', email: 'friend@example.com' } },
      { apiId: 'malformed', from: { name: '', email: '' } }
    ]);
  });

  it('bounds the backfill per sync', async () => {
    const cache = { messages: Array.from({ length: RFC_MESSAGE_ID_BACKFILL_MAX + 5 }, (_, i) => ({ apiId: `m${i}` })) };
    for (const { apiId } of cache.messages) gmail.metadata.set(apiId, { id: apiId, payload: { headers: [] } });

    await syncGmail({ id: 'acct', type: 'gmail', syncConfig: { ingestSent: false } }, cache, null, { mode: 'unread' });

    expect(gmail.metadataCalls).toHaveLength(RFC_MESSAGE_ID_BACKFILL_MAX);
    expect(cache.messages.filter((m) => m.rfcMessageId === undefined)).toHaveLength(5);
  });
});
