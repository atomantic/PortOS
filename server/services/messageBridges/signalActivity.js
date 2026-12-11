// Feeds linked-device messages into the same privacy, timeline and Tribe path as the Signal Desktop reader.
import { filterBlockedMessages, readBlocklist, withSignalPrivacyLock } from '../signalPrivacy.js';
import { signalActivityCandidates, signalTouchpointCandidates } from '../signalSync.js';
import { getUserTimezone } from '../userTimezone.js';

export function withSignalBridgeActivity(accountId, inbox, sent, apply) {
  return withSignalPrivacyLock(async () => {
    const normalize = (row) => {
      const isFromMe = row.labels.includes('SENT');
      const handle = (isFromMe ? row.to[0] : row.from)?.phone;
      return {
        row,
        messageId: `${accountId}:${row.externalId}`,
        conversationId: row.chatId,
        conversationName: row.subject,
        handles: handle ? [handle, row.chatId] : [row.chatId],
        at: new Date(row.date),
        text: row.bodyText,
        type: isFromMe ? 'outgoing' : 'incoming',
        isFromMe,
      };
    };
    const blocklist = await readBlocklist();
    const allowedInbox = filterBlockedMessages(inbox.map(normalize), blocklist);
    const allowedSent = filterBlockedMessages(sent.map(normalize), blocklist);
    const recordActivity = async () => {
      const messages = [...allowedInbox, ...allowedSent].map(({ row: _row, ...message }) => ({
        ...message,
        handles: message.handles.filter(handle => handle.startsWith('+')),
      }));
      if (!messages.length) return;
      const [{ recordEvents }, { autoLogTouchpoints }, timezone] = await Promise.all([
        import('../humanActivity.js'), import('../tribe.js'), getUserTimezone(),
      ]);
      await recordEvents(signalActivityCandidates(messages).map(event => ({ ...event, accountId })));
      await autoLogTouchpoints(signalTouchpointCandidates(messages, timezone).map(touchpoint => ({
        ...touchpoint,
        dedupeKey: `msg:${accountId}:${touchpoint.dedupeKey}`,
      })));
    };
    return apply(allowedInbox.map(({ row }) => row), allowedSent.map(({ row }) => row), recordActivity);
  });
}
