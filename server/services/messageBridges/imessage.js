// Reads the local iMessage inbox and delivers approved replies to existing Messages.app chats on macOS.
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { chatDbPath, readRecentImessageInbox, resolveMessageText } from '../imessageSync.js';
import { readBlocklist, blocklistKey } from '../imessagePrivacy.js';
import { getAccount, supportsImessageAccount } from '../messageAccounts.js';

const runScript = promisify(execFile);
const queueSend = createFileWriteQueue();
const SEND_SCRIPT = `on run argv
  set chatGuid to item 1 of argv
  set replyText to item 2 of argv
  tell application id "com.apple.MobileSMS" to send replyText to chat id chatGuid
end run`;

const CHAT_GUID = /^(?:iMessage|any);[-+];.+$/;
const CHAT_ERROR = 'Could not read Messages on this Mac. Sign in to Messages and grant PortOS Full Disk Access.';
const PLATFORM_ERROR = 'iMessage accounts require PortOS to run on macOS.';
const failure = (status, code, error) => ({ success: false, status, code, error });

export async function syncImessageBridge(account) {
  if (!supportsImessageAccount()) return { messages: [], status: 'error', error: PLATFORM_ERROR };
  const blocked = new Set((await readBlocklist()).handles);
  let messages;
  try {
    messages = readRecentImessageInbox(account.syncConfig?.maxMessages ?? 500);
  } catch {
    return { messages: [], status: 'error', error: CHAT_ERROR };
  }
  return {
    status: 'success',
    inboxComplete: true,
    messages: messages.filter(msg => msg.text && msg.guid && CHAT_GUID.test(msg.chatGuid ?? '')
      && !blocked.has(blocklistKey(msg.handle))).map(msg => ({
      id: uuidv4(),
      externalId: `imsg:${msg.guid}`,
      providerMessageId: msg.guid,
      chatId: msg.chatGuid,
      chatType: msg.chatGuid.includes(';+;') ? 'group' : 'direct',
      threadId: `imessage:${msg.chatGuid}`,
      from: { name: msg.handle || 'iMessage', email: '', handle: msg.handle },
      to: [],
      cc: [],
      subject: msg.chatName || 'iMessage',
      bodyText: msg.text,
      bodyFull: true,
      date: msg.at.toISOString(),
      labels: [],
      source: 'imessage',
      syncMethod: 'bridge',
      syncedAt: new Date().toISOString(),
    })),
  };
}

// Require the actual source message in the same chat, over iMessage. Never infer a recipient
// from a draft field, display name, or participants of a group.
function findReply(db, chatId, messageGuid) {
  return db.prepare(`
    SELECT h.id AS handle FROM chat c
    JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
    JOIN message m ON m.ROWID = cmj.message_id
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    WHERE c.guid = ? AND m.guid = ? AND m.service = 'iMessage' AND m.is_from_me = 0
  `).get(chatId, messageGuid);
}

export function prepareImessageDelivery(draft, replyTarget) {
  if (!supportsImessageAccount()) return { refusal: failure(400, 'IMESSAGE_MACOS_REQUIRED', PLATFORM_ERROR) };
  if (!CHAT_GUID.test(replyTarget?.chatId ?? '') || !replyTarget.providerMessageId) {
    return { refusal: failure(400, 'IMESSAGE_REPLY_REQUIRED', 'Reply to an iMessage from this account’s inbox.') };
  }
  if (!draft.body?.trim() || draft.body.includes('\0')) {
    return { refusal: failure(400, 'IMESSAGE_BODY_INVALID', 'Enter a non-empty reply without null characters.') };
  }
  return { delivery: { chatId: replyTarget.chatId, replyToId: replyTarget.providerMessageId } };
}

/** Compare against the target chat after dispatch. Script success alone cannot confirm a send. */
export function sendImessageDraft(account, draft, { chatId, replyToId }) {
  return queueSend(async () => {
    const current = await getAccount(account.id);
    if (!supportsImessageAccount() || current?.type !== 'imessage' || !current.enabled) {
      return failure(409, 'IMESSAGE_ACCOUNT_UNAVAILABLE', 'This Mac’s iMessage account is unavailable.');
    }
    const blocked = new Set((await readBlocklist()).handles);
    let db;
    let lastRow;
    try {
      db = new DatabaseSync(chatDbPath(), { readOnly: true });
      const reply = findReply(db, chatId, replyToId);
      if (!reply || blocked.has(blocklistKey(reply.handle))) {
        return failure(404, 'IMESSAGE_REPLY_NOT_FOUND', 'This message is no longer in that iMessage conversation.');
      }
      lastRow = db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS rowid FROM message').get().rowid;
    } catch {
      return failure(503, 'IMESSAGE_DATABASE_UNAVAILABLE', CHAT_ERROR);
    } finally {
      db?.close();
    }

    // The program is fixed. The GUID and text follow the option terminator as literal argv.
    await runScript('/usr/bin/osascript', ['-e', SEND_SCRIPT, '--', chatId, draft.body], {
      timeout: 20_000,
      env: {},
    }).catch(() => { throw new Error('Messages.app did not confirm dispatch'); });

    db = new DatabaseSync(chatDbPath(), { readOnly: true });
    try {
      const sentRows = db.prepare(`
        SELECT m.guid, m.text, m.attributedBody FROM message m
        JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
        JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE m.ROWID > ? AND c.guid = ? AND m.is_from_me = 1
          AND m.service = 'iMessage' AND m.is_sent = 1 AND COALESCE(m.error, 0) = 0
          AND COALESCE(m.associated_message_type, 0) = 0
      `);
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const matches = sentRows.all(lastRow, chatId).filter(row => row.guid && resolveMessageText(row, { trim: false }).text === draft.body);
        if (matches.length === 1) return { success: true, externalId: `imsg:${matches[0].guid}` };
        if (matches.length > 1) break;
        await delay(250);
      }
      throw new Error('A matching sent row could not be confirmed in Messages');
    } finally {
      db.close();
    }
  });
}
