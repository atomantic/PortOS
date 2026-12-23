/**
 * Telegram bridge adapter: logs in as the user over MTProto (mtcute core) and maps chats into Messages rows.
 *
 * One adapter instance per Messages account. Login is step-wise (phone → code → optional 2FA password) so
 * the pairing panel drives it without a terminal. The authorized session leaves this module only as the
 * string from `exportSession()`, which the bridge manager stores encrypted; nothing here writes to disk.
 * Incoming messages become inbox rows; the user's own messages are returned separately as `sent` rows that
 * only feed the activity timeline, matching how Gmail treats sent mail.
 */
import { loadBridgeSdk } from './bridgeSdk.js';
import { chatBridgeMessage } from './chatBridgeMessage.js';
import { createNodeCryptoProvider, createNodePlatform, createTcpTransport } from './telegramRuntime.js';

const MAX_TEXT_LENGTH = 4_096;
const DIALOG_LIMIT = 50;
const MESSAGES_PER_DIALOG = 20;

/** Parse the "API_ID:API_HASH" credential from my.telegram.org; `null` when absent or malformed. */
export function parseTelegramApiCredential(value) {
  const match = /^\s*(\d{3,12})\s*:\s*([0-9a-f]{32})\s*$/i.exec(String(value ?? ''));
  return match ? { apiId: Number(match[1]), apiHash: match[2].toLowerCase() } : null;
}

const MEDIA_LABELS = {
  photo: 'Photo', video: 'Video', audio: 'Audio', voice: 'Voice message', document: 'File', sticker: 'Sticker',
  contact: 'Contact', location: 'Location', live_location: 'Live location', poll: 'Poll', dice: 'Dice',
  game: 'Game', venue: 'Venue', webpage: '',
};

const describeMedia = (media) => {
  if (!media) return '';
  const label = MEDIA_LABELS[media.type] ?? 'Attachment';
  return label ? `[${label}]` : '';
};

const peerName = (peer) => peer?.displayName || peer?.title || (peer?.username ? `@${peer.username}` : '') || 'Unknown';

export const telegramThreadId = (chatId) => `telegram:${chatId}`;
export const telegramExternalId = (chatId, messageId) => `telegram:${chatId}:${messageId}`;

// A chat auto-delete timer or self-destructing media. The sender asked for it to disappear, so
// PortOS keeps no copy. `raw` covers media kinds mtcute exposes no `ttlSeconds` getter for.
const isExpiring = message => Boolean(message?.ttlPeriod || message?.media?.ttlSeconds || message?.raw?.media?.ttlSeconds);

/** A Telegram message as a Messages cache row, or `null` for service, disappearing and empty messages. */
export function telegramMessageRow(message, now = new Date()) {
  if (!message || message.isService || isExpiring(message)) return null;
  const chat = message.chat;
  if (!chat || chat.id == null || message.id == null) return null;
  const caption = message.text || '';
  const media = describeMedia(message.media);
  const bodyText = [media, caption].filter(Boolean).join(' ');
  if (!bodyText) return null;
  const sender = message.sender;
  const outgoing = message.isOutgoing === true;
  const chatId = String(chat.id);
  const participant = peer => ({
    name: peer?.displayName || peer?.title,
    handle: peer?.username ? `@${peer.username}` : undefined,
  });
  return chatBridgeMessage({
    source: 'telegram',
    identity: {
      externalId: telegramExternalId(chatId, message.id),
      providerMessageId: String(message.id),
      threadId: telegramThreadId(chatId),
      chatId,
      ...(message.replyToMessage?.id ? { inReplyToProviderId: String(message.replyToMessage.id) } : {}),
    },
    outgoing,
    author: participant(sender),
    recipients: chat.type === 'user' ? [participant(chat)] : [],
    chatType: chat.type === 'user' ? 'direct' : 'group',
    subject: peerName(chat),
    bodyText,
    date: message.date instanceof Date ? message.date : now,
    now,
  });
}

/** Split normalized rows into inbox rows, the user's own sent rows and the ids of disappearing messages. */
export function splitTelegramRows(messages, now = new Date()) {
  const inbox = [];
  const sent = [];
  const expiredExternalIds = [];
  for (const message of messages) {
    if (isExpiring(message) && message.chat?.id != null && message.id != null) {
      expiredExternalIds.push(telegramExternalId(String(message.chat.id), message.id));
    }
    const row = telegramMessageRow(message, now);
    if (!row) continue;
    (row.labels.includes('SENT') ? sent : inbox).push(row);
  }
  return { inbox, sent, expiredExternalIds };
}

// Telegram RPC error codes the pairing panel can act on. Anything else is reported generically,
// because raw RPC text can echo the input that caused it.
const PAIRING_ERRORS = {
  PHONE_NUMBER_INVALID: 'Telegram did not accept that phone number. Use the full international format, like +15551234567.',
  PHONE_NUMBER_BANNED: 'Telegram has banned this phone number.',
  PHONE_CODE_INVALID: 'That login code is not right. Check the latest code Telegram sent.',
  PHONE_CODE_EXPIRED: 'That login code expired. Start again to get a new one.',
  PHONE_CODE_EMPTY: 'Enter the login code Telegram sent.',
  PASSWORD_HASH_INVALID: 'That two-step verification password is not right.',
  API_ID_INVALID: 'Telegram rejected the API ID and hash. Check them at my.telegram.org.',
  API_ID_PUBLISHED_FLOOD: 'Telegram blocked this API ID. Create a new one at my.telegram.org.',
  AUTH_RESTART: 'Telegram asked to restart the login. Start again.',
};

const rpcCode = (error) => (typeof error?.text === 'string' ? error.text : typeof error?.message === 'string' ? error.message : '');

/** A user-facing message for a Telegram login failure that never quotes the submitted value. */
export function telegramPairingError(error) {
  const code = rpcCode(error);
  if (PAIRING_ERRORS[code]) return PAIRING_ERRORS[code];
  const flood = /^FLOOD_WAIT_(\d+)$/.exec(code) || (error?.seconds ? [null, error.seconds] : null);
  if (flood) return `Telegram asked PortOS to wait ${flood[1]} seconds before trying again.`;
  return 'Telegram login failed. Try again.';
}

const REVOKED_SESSION_CODES = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'AUTH_KEY_DUPLICATED']);

/** A user-facing reason a stored Telegram login could not connect, without provider text. */
export function telegramConnectionError(error) {
  return REVOKED_SESSION_CODES.has(rpcCode(error))
    ? 'Telegram ended this login. Unpair and pair again.'
    : 'Could not reach Telegram. PortOS will retry.';
}

const SEND_REFUSALS = {
  MESSAGE_TOO_LONG: 'The message is too long for Telegram.',
  PEER_ID_INVALID: 'Telegram could not find that conversation.',
  CHAT_WRITE_FORBIDDEN: 'Telegram does not allow sending to that conversation.',
};

function telegramSendRefusal(error, rpcError) {
  // A transport timeout, server error or duplicate random ID cannot rule out delivery.
  if (!rpcError?.is(error) || ![400, 401, 403, 406, 420].includes(error.code) || error.text === 'RANDOM_ID_DUPLICATE') return null;
  const reason = Object.hasOwn(SEND_REFUSALS, error.text) ? SEND_REFUSALS[error.text] : 'Telegram refused the message.';
  if (error.code === 420 && Number.isSafeInteger(error.seconds)) {
    return { success: false, status: 429, code: 'TELEGRAM_RATE_LIMITED', error: `Telegram asked PortOS to wait ${error.seconds} seconds before trying again.` };
  }
  return { success: false, status: 422, code: 'TELEGRAM_SEND_REFUSED', error: reason };
}

function loginKeyOf(user) {
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw new Error('Telegram returned an invalid user.');
  return String(user.id);
}

const identityOf = (user) => ({
  name: peerName(user),
  ...(user?.username ? { handle: `@${user.username}` } : {}),
});

/**
 * Build one account's Telegram client. `onMessage(row, { sent })` receives live messages once `connect()`
 * has run; it must not throw (the manager wraps it).
 */
export async function createTelegramBridge({ label, apiId, apiHash, onMessage, createClient }) {
  const sdk = createClient ? null : await loadBridgeSdk('telegram');
  const client = (createClient ?? (options => new sdk.TelegramClient(options)))({
    apiId,
    apiHash,
    ...(sdk ? {
      storage: new sdk.MemoryStorage(),
      crypto: createNodeCryptoProvider(sdk.factorizePQSync),
      transport: createTcpTransport(sdk),
    } : {}),
    platform: createNodePlatform(label),
    initConnectionOptions: { deviceModel: 'PortOS', appVersion: 'PortOS' },
  });
  let pendingLogin = null;
  let listening = false;

  const handleNewMessage = (message) => {
    const row = telegramMessageRow(message);
    if (row) onMessage?.(row, { sent: row.labels.includes('SENT') });
  };

  const finishLogin = async (user) => {
    pendingLogin = null;
    return { step: 'done', identity: identityOf(user), loginKey: loginKeyOf(user) };
  };

  return {
    async beginPairing({ phone }) {
      await client.connect();
      const sent = await client.sendCode({ phone });
      // An already-authorized session returns the user instead of a code.
      if (sent?.phoneCodeHash === undefined && sent?.id != null) return finishLogin(sent);
      pendingLogin = { phone, phoneCodeHash: sent.phoneCodeHash };
      return { step: 'code' };
    },

    async submitCode({ code }) {
      if (!pendingLogin) throw new Error('No Telegram login is waiting for a code. Start again.');
      try {
        const user = await client.signIn({ phone: pendingLogin.phone, phoneCodeHash: pendingLogin.phoneCodeHash, phoneCode: code });
        return finishLogin(user);
      } catch (error) {
        if (rpcCode(error) === 'SESSION_PASSWORD_NEEDED') return { step: 'password' };
        throw error;
      }
    },

    async submitPassword({ password }) {
      const user = await client.checkPassword(password);
      return finishLogin(user);
    },

    exportSession: () => client.exportSession(),

    /** Resume a stored session, start live updates and prime the peer cache so sends can resolve chats. */
    async connect(session, bindLogin) {
      if (session) await client.importSession(session, true);
      await client.connect();
      const me = await client.getMe();
      if (bindLogin) await bindLogin(loginKeyOf(me));
      if (!listening) {
        client.onNewMessage.add(handleNewMessage);
        listening = true;
      }
      await client.startUpdatesLoop();
      return identityOf(me);
    },

    /** Recent messages across the newest dialogs, split into inbox and sent rows. */
    async fetchRecent({ dialogLimit = DIALOG_LIMIT, perDialog = MESSAGES_PER_DIALOG } = {}) {
      const collected = [];
      for await (const dialog of client.iterDialogs({ limit: dialogLimit })) {
        if (dialog.isArchived) continue;
        const history = await client.getHistory(dialog.peer, { limit: perDialog });
        collected.push(...history);
      }
      return splitTelegramRows(collected);
    },

    /**
     * Make sure a chat id resolves before a send is claimed. Sessions live in memory storage, so after a
     * restart a chat resolves only once its dialog has been seen; load the dialog list once on a miss.
     * Returns false when the chat is not among this account's dialogs.
     */
    async resolveChat(chatId) {
      const chat = Number(chatId);
      if (!Number.isSafeInteger(chat)) return false;
      const found = await client.resolvePeer(chat).then(() => true, () => false);
      if (found) return true;
      for await (const dialog of client.iterDialogs({ limit: DIALOG_LIMIT * 4 })) if (dialog.peer.id === chat) return true;
      return false;
    },

    maxTextLength: MAX_TEXT_LENGTH,

    async sendText({ chatId, text, replyToId }) {
      const chat = Number(chatId);
      const replyTo = replyToId != null && Number.isSafeInteger(Number(replyToId)) ? Number(replyToId) : undefined;
      try {
        const message = await client.sendText(chat, text, replyTo ? { replyTo } : undefined);
        return { externalId: telegramExternalId(String(chat), message.id) };
      } catch (error) {
        const refusal = telegramSendRefusal(error, sdk?.tl.RpcError);
        if (refusal) return refusal;
        throw error;
      }
    },

    async logOut() {
      await client.logOut();
    },

    async destroy() {
      if (listening) client.onNewMessage.remove(handleNewMessage);
      listening = false;
      pendingLogin = null;
      await client.destroy();
    },
  };
}
