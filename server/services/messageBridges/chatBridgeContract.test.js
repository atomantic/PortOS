import { describe, expect, it } from 'vitest';
import { telegramMessageRow } from './telegram.js';
import { slackMessageRow } from './slack.js';
import { signalMessageRow } from './signal.js';
import { whatsappMessageBatch } from './whatsappMessages.js';
import { imessageInboxRow } from './imessage.js';

const at = new Date('2026-12-01T10:00:00.000Z');
const timestamp = at.getTime();
const ts = `${timestamp / 1000}.000000`;
const phone = '+15550100101';
const sender = 'Example sender';
const text = 'Example text';
const groupId = 'A'.repeat(43) + '=';
const wa = '15550100101@s.whatsapp.net';
const im = 'iMessage;-;example@example.com';

function whatsapp({ chatId = wa, fromMe, participant, ephemeralDuration } = {}) {
  const rows = whatsappMessageBatch([{
    key: { remoteJid: chatId, participant, id: '7', fromMe },
    messageTimestamp: timestamp / 1000,
    message: { conversation: text },
    ephemeralDuration,
    pushName: sender,
  }]);
  return (fromMe ? rows.sentMessages : rows.messages)[0];
}

function signal({ sent = false, group = false } = {}) {
  const message = { timestamp, message: text, ...(group ? { groupInfo: { groupId } } : {}) };
  return signalMessageRow(sent ? {
    sourceNumber: '+15550100102',
    syncMessage: { sentMessage: { ...message, destinationNumber: phone } },
  } : { sourceNumber: phone, sourceName: sender, dataMessage: message }, at);
}

const profiles = new Map([
  ['UREMOTE', { name: sender }],
  ['UPEER', { handle: 'peer' }],
]);
const directPeer = { id: 42, type: 'user', displayName: 'Example recipient' };
const telegram = (fields = {}) => telegramMessageRow({
  id: 7, chat: directPeer, sender: { displayName: sender }, text, date: at, ...fields,
}, at);
const slack = (fields = {}, conversation = { id: 'DDM', is_im: true, user: 'UPEER' }) =>
  slackMessageRow({ type: 'message', ts, user: 'UREMOTE', text, ...fields }, conversation, 'USELF', profiles);

function imessage(chatGuid = im) {
  return imessageInboxRow({ guid: 'guid-7', chatGuid, handle: 'example@example.com', text, at });
}

describe('chat bridge row contract and v5.0.0 identity fixtures', () => {
  it.each([
    ['telegram', telegram(), 'telegram:42:7', '7', 'telegram:42', '42', { name: sender }],
    ['slack', slack(), `slack:DDM:${ts}`, ts, 'slack:DDM', 'DDM', { name: sender }],
    ['signal', signal(), `signal:${phone}:${phone}:${timestamp}`, String(timestamp), `signal:${phone}`, phone, { name: sender, phone }],
    ['whatsapp', whatsapp(), `whatsapp:${wa}:${wa}:7`, '7', `whatsapp:${wa}`, wa, { name: sender, phone }],
    ['imessage', imessage(), 'imsg:guid-7', 'guid-7', `imessage:${im}`, im, { name: null, handle: 'example@example.com' }],
  ])('%s inbound uses the remote author and released IDs', (source, row, externalId, providerMessageId, threadId, chatId, from) => {
    expect(row).toMatchObject({
      source, externalId, providerMessageId, threadId, chatId, chatType: 'direct',
      from: { ...from, email: '' }, to: [], cc: [], labels: [],
      bodyText: text, bodyFull: true, date: at.toISOString(), syncMethod: 'bridge',
    });
  });

  it.each([
    ['telegram', telegram({ isOutgoing: true, replyToMessage: { id: 6 } }), { name: 'Example recipient' }, '6', 'telegram:42:7'],
    ['slack', slack({ user: 'USELF', thread_ts: '1796119199.000000' }), { name: null, handle: 'peer' }, '1796119199.000000', `slack:DDM:${ts}`],
    ['signal', signal({ sent: true }), { name: null, phone }, undefined, `signal:${phone}:+15550100102:${timestamp}`],
    ['whatsapp', whatsapp({ fromMe: true }), { name: null, phone }, undefined, `whatsapp:${wa}:self:7`],
  ])('%s outbound uses the local author and remote recipient', (_source, row, recipient, replyToken, externalId) => {
    expect(row).toMatchObject({ from: { name: 'You', email: '' }, to: [recipient], labels: ['SENT'], externalId });
    expect(row.inReplyToProviderId).toBe(replyToken);
  });

  it.each([
    ['telegram', telegram({ chat: { id: -42, type: 'group' } }), 'telegram:-42:7'],
    ['slack', slack({}, { id: 'GDM', is_mpim: true }), `slack:GDM:${ts}`],
    ['signal', signal({ group: true }), `signal:group:${groupId}:${phone}:${timestamp}`],
    ['whatsapp', whatsapp({ chatId: '12-34@g.us', participant: wa }), `whatsapp:12-34@g.us:${wa}:7`],
    ['imessage', imessage('iMessage;+;group'), 'imsg:guid-7'],
  ])('%s keeps the group distinct from its author', (_source, row, externalId) => {
    expect(row).toMatchObject({ chatType: 'group', externalId, labels: [] });
    expect(row.from.name).toBe(row.source === 'imessage' ? null : sender);
  });

  it('stores nothing for a WhatsApp history item whose timer is outside the message content', () => {
    expect(whatsapp({ ephemeralDuration: 86_400 })).toBeUndefined();
    expect(whatsapp({ ephemeralDuration: 0 })).toBeDefined();
  });

  it('keeps distinct authors when a group message has the same clock and provider ID', () => {
    const incoming = signal({ group: true });
    const another = signalMessageRow({
      sourceNumber: '+15550100103',
      dataMessage: { timestamp, message: text, groupInfo: { groupId } },
    }, at);
    expect(another.providerMessageId).toBe(incoming.providerMessageId);
    expect(another.externalId).not.toBe(incoming.externalId);
    const group = '12-34@g.us';
    expect(whatsapp({ chatId: group, participant: wa }).externalId)
      .not.toBe(whatsapp({ chatId: group, participant: '15550100103@s.whatsapp.net' }).externalId);
  });
});
