// Feeds linked-device messages into the Timeline and Tribe under the Signal privacy lock.
import { signalBridgeMessageKeys } from '../signalPrivacy.js';
import { getSignalLiveSince, signalActivityCandidates, signalTouchpointCandidates } from '../signalSync.js';
import { getUserTimezone } from '../userTimezone.js';

export async function recordSignalBridgeActivity(accountId, rows) {
  const liveSince = await getSignalLiveSince();
  const cutoff = liveSince ? Date.parse(liveSince) : 0;
  const messages = rows.map(row => {
    const isFromMe = row.labels?.includes('SENT');
    return {
      messageId: `${accountId}:${row.externalId}`,
      conversationId: row.chatId,
      conversationName: row.subject,
      handles: signalBridgeMessageKeys(row).handles.filter(handle => handle.startsWith('+')),
      at: new Date(row.date),
      text: row.bodyText,
      type: isFromMe ? 'outgoing' : 'incoming',
      isFromMe,
    };
  }).filter(message => message.at >= cutoff);
  if (!messages.length) return;
  const [{ recordEvents }, { autoLogTouchpoints }, timezone] = await Promise.all([
    import('../humanActivity.js'), import('../tribe.js'), getUserTimezone(),
  ]);
  await recordEvents(signalActivityCandidates(messages).map(event => ({ ...event, accountId })), { fromSync: true });
  await autoLogTouchpoints(signalTouchpointCandidates(messages, timezone).map(touchpoint => ({
    ...touchpoint,
    dedupeKey: `msg:${accountId}:${touchpoint.dedupeKey}`,
  })));
}
