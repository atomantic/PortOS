// Builds bridge message rows from display facts and opaque transport identities.
import { v4 as uuidv4 } from '../../lib/uuid.js';

export function chatBridgeParticipant({ name, handle, phone } = {}) {
  return { name: name || null, email: '', ...(handle ? { handle } : {}), ...(phone ? { phone } : {}) };
}

export function chatBridgeMessage({ source, identity, outgoing = false, author, recipients = [], chatType, subject, bodyText, date, now = new Date() }) {
  return {
    id: uuidv4(),
    ...identity,
    chatType,
    from: outgoing ? chatBridgeParticipant({ name: 'You' }) : chatBridgeParticipant(author),
    to: outgoing ? recipients.map(chatBridgeParticipant) : [],
    cc: [],
    subject,
    bodyText,
    bodyFull: true,
    date: date.toISOString(),
    labels: outgoing ? ['SENT'] : [],
    source,
    syncMethod: 'bridge',
    syncedAt: now.toISOString(),
  };
}

export function chatBridgeCounterparts(row) {
  return row.labels?.includes('SENT') ? row.to || [] : [row.from];
}
