// Maps WhatsApp chat deliveries into the account inbox and the WhatsApp activity format used by chat exports.
import { chatActivityCandidate } from './chatActivity.js';
import { chatBridgeCounterparts, chatBridgeMessage } from './chatBridgeMessage.js';

const directJid = /^\d+@(s\.whatsapp\.net|lid)$/;
const groupJid = /^[\d-]+@g\.us$/;
const phoneFrom = jid => /^\d+@s\.whatsapp\.net$/.test(jid) ? `+${jid.split('@')[0]}` : undefined;

export function whatsappMessageBatch(items) {
  const messages = [];
  const sentMessages = [];
  const seen = new Set();
  for (const item of items ?? []) {
    const { remoteJid: chatId, id, fromMe, participant } = item?.key ?? {};
    const group = groupJid.test(chatId);
    if ((!directJid.test(chatId) && !group) || !id) continue;
    const content = item.message;
    // History items carry the disappearing timer here, outside the message content.
    if (!content || item.ephemeralDuration > 0 || content.ephemeralMessage || content.viewOnceMessage) continue;
    const media = content.imageMessage ?? content.videoMessage ?? content.documentMessage ?? content.audioMessage ?? content.stickerMessage;
    if (media?.viewOnce || content.extendedTextMessage?.contextInfo?.expiration || media?.contextInfo?.expiration) continue;
    const bodyText = content.conversation || content.extendedTextMessage?.text || media?.caption || (media ? '[Attachment]' : '');
    const date = new Date(Number(item.messageTimestamp) * 1000);
    if (typeof bodyText !== 'string' || !bodyText || !item.messageTimestamp || Number.isNaN(date.getTime())) continue;
    const author = group ? participant : chatId;
    const phone = phoneFrom(group ? item.key.participantAlt : item.key.remoteJidAlt) ?? phoneFrom(author);
    const peer = { name: (!fromMe && item.pushName) || phone || author || 'WhatsApp group', email: '', ...(phone ? { phone } : {}) };
    const externalId = `whatsapp:${chatId}:${fromMe ? 'self' : author}:${id}`;
    if (seen.has(externalId)) continue;
    seen.add(externalId);
    const row = chatBridgeMessage({
      source: 'whatsapp',
      identity: { externalId, providerMessageId: id, threadId: `whatsapp:${chatId}`, chatId },
      outgoing: Boolean(fromMe),
      author: { name: item.pushName, phone, handle: phone },
      recipients: group ? [] : [{ phone, handle: phone }],
      chatType: group ? 'group' : 'direct',
      subject: group ? 'WhatsApp group' : peer.name,
      bodyText,
      date,
    });
    (fromMe ? sentMessages : messages).push(row);
  }
  return { messages, sentMessages };
}

export function whatsappActivityCandidates(account, rows) {
  return rows.map(row => {
    const outgoing = row.labels.includes('SENT');
    const conversationId = `${account.id}:${row.chatId}`;
    return chatActivityCandidate({
      source: 'whatsapp',
      accountId: account.id,
      dedupeKey: `${account.id}:${row.externalId}`,
      outgoing,
      happenedAt: row.date,
      title: row.subject,
      summary: row.bodyText.slice(0, 300),
      participants: chatBridgeCounterparts(row),
      handle: row.from?.phone || row.from?.handle,
      metadata: { chatTitle: row.subject, chatScope: conversationId, conversationId, sender: row.from?.name, direction: outgoing ? 'sent' : 'received' },
    });
  });
}
