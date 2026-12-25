// Reads the local iMessage inbox and delivers approved replies to existing Messages.app chats on macOS.
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { runSqliteWorker } from '../../lib/sqliteWorker.js';
import { chatBridgeMessage } from './chatBridgeMessage.js';
import { chatDbPath, readRecentImessageInbox } from '../imessageSync.js';
import { readBlocklist, blocklistKey, withImessagePrivacyLock } from '../imessagePrivacy.js';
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

export function imessageInboxRow(msg) {
  return chatBridgeMessage({
    source: 'imessage',
    identity: {
      externalId: `imsg:${msg.guid}`,
      providerMessageId: msg.guid,
      chatId: msg.chatGuid,
      threadId: `imessage:${msg.chatGuid}`,
    },
    chatType: msg.chatGuid.includes(';+;') ? 'group' : 'direct',
    author: { handle: msg.handle },
    subject: msg.chatName || 'iMessage',
    bodyText: msg.text,
    date: msg.at,
  });
}

export async function syncImessageBridge(account) {
  if (!supportsImessageAccount()) return { messages: [], status: 'error', error: PLATFORM_ERROR };
  const blocked = new Set((await readBlocklist()).handles);
  let messages;
  try {
    messages = await readRecentImessageInbox(account.syncConfig?.maxMessages ?? 500);
  } catch {
    return { messages: [], status: 'error', error: CHAT_ERROR };
  }
  return {
    status: 'success',
    inboxComplete: true,
    messages: messages.filter(msg => msg.text && msg.guid && CHAT_GUID.test(msg.chatGuid ?? '')
      && !blocked.has(blocklistKey(msg.handle))).map(imessageInboxRow),
  };
}

export function imessageReplyChatId(replyTarget) {
  return CHAT_GUID.test(replyTarget?.chatId ?? '') && replyTarget.providerMessageId ? replyTarget.chatId : null;
}

export function prepareImessageDelivery(draft, chatId, replyToId) {
  if (!supportsImessageAccount()) return { refusal: failure(400, 'IMESSAGE_MACOS_REQUIRED', PLATFORM_ERROR) };
  if (!draft.body?.trim() || draft.body.includes('\0')) {
    return { refusal: failure(400, 'IMESSAGE_BODY_INVALID', 'Enter a non-empty reply without null characters.') };
  }
  return { delivery: { chatId, replyToId } };
}

async function checkSendAccount(accountId) {
  const current = await getAccount(accountId);
  if (!supportsImessageAccount() || current?.type !== 'imessage' || !current.enabled) {
    return failure(409, 'IMESSAGE_ACCOUNT_UNAVAILABLE', 'This Mac’s iMessage account is unavailable.');
  }
  return null;
}

/** Compare against the target chat after dispatch. Script success alone cannot confirm a send. */
export function sendImessageDraft(account, draft, { chatId, replyToId }) {
  return queueSend(async () => {
    const initialRefusal = await checkSendAccount(account.id);
    if (initialRefusal) return initialRefusal;

    let replyHandle;
    let lastRow;
    try {
      // Require the actual source message in the same chat, over iMessage. Never infer a recipient
      // from a draft field, display name, or participants of a group.
      const verification = await runSqliteWorker('imessage:verifyReplyTarget', {
        dbPath: chatDbPath(),
        chatId,
        messageGuid: replyToId,
      });
      if (!verification.reply) {
        return failure(404, 'IMESSAGE_REPLY_NOT_FOUND', 'This message is no longer in that iMessage conversation.');
      }
      replyHandle = verification.reply.handle;
      lastRow = verification.lastRow;
    } catch {
      return failure(503, 'IMESSAGE_DATABASE_UNAVAILABLE', CHAT_ERROR);
    }

    // Recheck blocklist and account state under the privacy lock at the dispatch boundary.
    // Read the blocklist before the final account check so an account disable/delete completing
    // while verification or blocklist I/O waits is observed immediately before osascript starts.
    const dispatchRefusal = await withImessagePrivacyLock(async () => {
      const blocked = new Set((await readBlocklist()).handles);
      if (blocked.has(blocklistKey(replyHandle))) {
        return failure(404, 'IMESSAGE_REPLY_NOT_FOUND', 'This message is no longer in that iMessage conversation.');
      }
      const accountRefusal = await checkSendAccount(account.id);
      if (accountRefusal) return accountRefusal;

      // The program is fixed. The GUID and text follow the option terminator as literal argv.
      await runScript('/usr/bin/osascript', ['-e', SEND_SCRIPT, '--', chatId, draft.body], {
        timeout: 20_000,
        env: {},
      }).catch(() => { throw new Error('Messages.app did not confirm dispatch'); });
      return null;
    });
    if (dispatchRefusal) return dispatchRefusal;

    for (let attempt = 0; attempt < 15; attempt += 1) {
      const { guids } = await runSqliteWorker('imessage:findSentMatches', {
        dbPath: chatDbPath(),
        lastRow,
        chatId,
        body: draft.body,
      });
      if (guids.length === 1) return { success: true, externalId: `imsg:${guids[0]}` };
      if (guids.length > 1) break;
      await delay(250);
    }
    throw new Error('A matching sent row could not be confirmed in Messages');
  });
}
