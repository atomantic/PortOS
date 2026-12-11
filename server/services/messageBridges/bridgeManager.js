/**
 * Runs PortOS-owned messaging bridges: pairing, live connections, sync, sends and unpairing per Messages account.
 *
 * Each bridge account type has an adapter module (Telegram first, #22244). This manager keeps one live
 * adapter per paired, enabled account; stores the session only through `./sessions.js`; records the
 * paired identity on the account; and feeds live messages into the account's Messages cache. Connection
 * state is runtime-only and reported with `messages:bridge:status`. Boot reconnects paired accounts with
 * network logins only; nothing here calls a model.
 */
import { emitToOperatorsOn } from '../socketIo.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isBridgeAccountType } from '../../lib/messageTransport.js';
import { messageLogError } from '../../lib/messageLogError.js';
import { getAccount, listAccounts, updateBridgeState } from '../messageAccounts.js';
import { deleteBridgeSession, readBridgeSession, writeBridgeSession } from './sessions.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';

const PAIRING_TTL_MS = 10 * 60 * 1000;
const RECONNECT_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

// Per-type adapter wiring. `credentials(settings)` returns what a new login needs or null when unset.
const ADAPTERS = {
  telegram: {
    label: 'Telegram',
    load: () => import('./telegram.js'),
    credentialMissing: { code: 'TELEGRAM_API_CREDENTIAL_MISSING', error: 'Add your Telegram API ID and hash under Settings > Credentials first.' },
    async credentials() {
      const [{ getSettings }, { parseTelegramApiCredential }] = await Promise.all([import('../settings.js'), import('./telegram.js')]);
      return parseTelegramApiCredential((await getSettings())?.secrets?.telegramUser?.apiKey);
    },
    async create(account, creds, onMessage) {
      const { createTelegramBridge } = await import('./telegram.js');
      return createTelegramBridge({ label: account.id.slice(0, 8), apiId: creds.apiId, apiHash: creds.apiHash, onMessage });
    },
    sessionFromLogin: async (bridge, creds) => ({ apiId: creds.apiId, apiHash: creds.apiHash, session: await bridge.exportSession() }),
    credsFromSession: (stored) => (Number.isSafeInteger(stored?.apiId) && typeof stored?.apiHash === 'string' ? { apiId: stored.apiId, apiHash: stored.apiHash } : null),
    pairingError: async (error) => (await import('./telegram.js')).telegramPairingError(error),
    connectionError: async (error) => (await import('./telegram.js')).telegramConnectionError(error),
  },
};

// accountId → { status, identity, error, bridge, pairing: { timer } | null, retry: { timer, attempt } | null }
const runtime = new Map();
let io = null;

const adapterFor = (type) => ADAPTERS[type] ?? null;

const publicStatus = (accountId) => {
  const entry = runtime.get(accountId);
  return entry ? { status: entry.status, ...(entry.error ? { error: entry.error } : {}) } : null;
};

function setStatus(accountId, patch) {
  const entry = runtime.get(accountId) ?? { status: 'disconnected', bridge: null, pairing: null, retry: null };
  Object.assign(entry, patch);
  if (!('error' in patch)) entry.error = undefined;
  runtime.set(accountId, entry);
  emitToOperatorsOn(io, 'messages:bridge:status', { accountId, status: entry.status, ...(entry.error ? { error: entry.error } : {}) });
  return entry;
}

async function dropBridge(accountId) {
  const entry = runtime.get(accountId);
  if (!entry) return;
  if (entry.pairing?.timer) clearTimeout(entry.pairing.timer);
  if (entry.retry?.timer) clearTimeout(entry.retry.timer);
  const { bridge } = entry;
  runtime.delete(accountId);
  if (bridge) await bridge.destroy().catch(err => console.log(`⚠️ Bridge teardown for ${accountId} reported: ${messageLogError(err)}`));
}

/** Runtime connection status merged onto an account row for the API (never session material). */
export function withBridgeStatus(account) {
  if (!account?.isBridge) return account;
  const live = publicStatus(account.id);
  const status = live?.status ?? (account.bridge?.paired ? (account.enabled === false ? 'disabled' : 'disconnected') : 'unpaired');
  return { ...account, bridgeStatus: { status, ...(live?.error ? { error: live.error } : {}) } };
}

const liveMessageHandler = (accountId) => (row, { sent }) => {
  import('../messageSync.js')
    .then(({ ingestLiveMessages }) => ingestLiveMessages(accountId, sent ? { sentMessages: [row] } : { messages: [row] }, io))
    .catch(err => console.error(`📧 Live bridge message for ${accountId} was not stored: ${messageLogError(err)}`));
};

async function requireBridgeAccount(accountId) {
  const account = await getAccount(accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (!isBridgeAccountType(account.type)) throw new ServerError('This account type does not pair', { status: 400, code: 'NOT_A_BRIDGE_ACCOUNT' });
  return account;
}

async function finishPairing(account, adapter, entry, creds, result) {
  const stored = await adapter.sessionFromLogin(entry.bridge, creds);
  await writeBridgeSession(account.id, { type: account.type, ...stored });
  await updateBridgeState(account.id, { paired: true, identity: result.identity });
  if (entry.pairing?.timer) clearTimeout(entry.pairing.timer);
  setStatus(account.id, { status: 'connecting', pairing: null });
  console.log(`🔗 ${adapter.label} bridge paired for account ${account.id}`);
  // The login client is already authorized: start live updates on it and backfill once.
  await entry.bridge.connect(null).then(
    () => {
      setStatus(account.id, { status: 'connected' });
      void backfill(account.id);
    },
    async (err) => setStatus(account.id, { status: 'error', error: await adapter.connectionError(err) }),
  );
  return { step: 'done', identity: result.identity };
}

function backfill(accountId) {
  return import('../messageSync.js')
    .then(({ syncAccount }) => syncAccount(accountId, io))
    .catch(err => console.error(`📧 Bridge backfill for ${accountId} failed: ${messageLogError(err)}`));
}

/**
 * Advance one pairing step: `start` (with `phone`), `code`, then `password` when the network asks for it.
 * Returns `{ step }` naming what the panel asks for next, or `{ step: 'done', identity }`.
 */
export async function pairBridgeAccount(accountId, body) {
  const account = await requireBridgeAccount(accountId);
  const adapter = adapterFor(account.type);
  let entry = runtime.get(accountId);

  if (body.step === 'start') {
    if (account.bridge?.paired) throw new ServerError('This account is already paired. Unpair it first.', { status: 409, code: 'BRIDGE_ALREADY_PAIRED' });
    const creds = await adapter.credentials();
    if (!creds) throw new ServerError(adapter.credentialMissing.error, { status: 400, code: adapter.credentialMissing.code });
    await dropBridge(accountId);
    const bridge = await adapter.create(account, creds, liveMessageHandler(accountId));
    const timer = setTimeout(() => {
      void dropBridge(accountId).then(() => setStatus(accountId, { status: 'unpaired', error: 'Pairing timed out. Start again.' }));
    }, PAIRING_TTL_MS);
    timer.unref?.();
    entry = setStatus(accountId, { status: 'pairing', bridge, pairing: { timer, creds } });
  } else if (entry?.status !== 'pairing' || !entry.pairing) {
    throw new ServerError('No pairing is in progress for this account. Start again.', { status: 409, code: 'BRIDGE_PAIRING_NOT_STARTED' });
  }

  const step = body.step === 'start'
    ? () => entry.bridge.beginPairing({ phone: body.phone })
    : body.step === 'code'
      ? () => entry.bridge.submitCode({ code: body.code })
      : () => entry.bridge.submitPassword({ password: body.password });
  let result;
  try {
    result = await step();
  } catch (error) {
    // Keep the login open so a mistyped code or password can be retried, except on start.
    if (body.step === 'start') await dropBridge(accountId);
    throw new ServerError(await adapter.pairingError(error), { status: 400, code: 'BRIDGE_PAIRING_FAILED' });
  }
  if (result.step === 'done') return finishPairing(account, adapter, entry, entry.pairing.creds, result);
  return { step: result.step };
}

/** Cancel an unfinished pairing. */
export async function cancelBridgePairing(accountId) {
  const entry = runtime.get(accountId);
  if (entry?.status !== 'pairing') return;
  await dropBridge(accountId);
  setStatus(accountId, { status: 'unpaired' });
}

/** Sign the linked login out (best effort), stop it and delete its stored session. */
export async function unpairBridgeAccount(accountId) {
  const account = await getAccount(accountId);
  const entry = runtime.get(accountId);
  if (entry?.bridge && entry.status === 'connected') {
    await entry.bridge.logOut().catch(err => console.log(`⚠️ Bridge sign-out for ${accountId} did not complete; the session file is still deleted: ${messageLogError(err)}`));
  }
  await dropBridge(accountId);
  await deleteBridgeSession(accountId);
  if (account) await updateBridgeState(accountId, { paired: false });
  setStatus(accountId, { status: 'unpaired' });
}

function scheduleReconnect(accountId, attempt) {
  const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
  const timer = setTimeout(() => {
    void connectBridgeAccount(accountId, { attempt: attempt + 1 }).catch(err => console.error(`📧 Bridge reconnect for ${accountId} failed: ${messageLogError(err)}`));
  }, delay);
  timer.unref?.();
  const entry = runtime.get(accountId);
  if (entry) entry.retry = { timer, attempt };
}

/** Connect a paired, enabled account from its stored session. Safe to call when already connected. */
export async function connectBridgeAccount(accountId, { attempt = 0 } = {}) {
  const account = await getAccount(accountId);
  if (!account?.isBridge || account.enabled === false || !account.bridge?.paired) return publicStatus(accountId);
  const existing = runtime.get(accountId);
  if (existing?.bridge && ['connected', 'connecting', 'pairing'].includes(existing.status)) return publicStatus(accountId);
  const adapter = adapterFor(account.type);
  await dropBridge(accountId);

  let stored;
  try {
    stored = await readBridgeSession(accountId);
  } catch (error) {
    setStatus(accountId, { status: 'error', error: `${error.message}. Unpair and pair again.` });
    return publicStatus(accountId);
  }
  const creds = adapter.credsFromSession(stored);
  if (!stored || !creds || typeof stored.session !== 'string') {
    setStatus(accountId, { status: 'error', error: 'The saved login is missing. Unpair and pair again.' });
    return publicStatus(accountId);
  }
  const bridge = await adapter.create(account, creds, liveMessageHandler(accountId));
  setStatus(accountId, { status: 'connecting', bridge });
  try {
    await bridge.connect(stored.session);
    setStatus(accountId, { status: 'connected', retry: null });
    console.log(`🔗 ${adapter.label} bridge connected for account ${accountId}`);
    return publicStatus(accountId);
  } catch (error) {
    await bridge.destroy().catch(() => {});
    const entry = setStatus(accountId, { status: 'error', bridge: null, error: await adapter.connectionError(error) });
    console.log(`⚠️ ${adapter.label} bridge for ${accountId} could not connect; retrying later: ${messageLogError(error)}`);
    if (entry) scheduleReconnect(accountId, attempt);
    return publicStatus(accountId);
  }
}

/** Stop a live connection without touching its session (account disabled). */
export async function disconnectBridgeAccount(accountId) {
  if (!runtime.has(accountId)) return;
  await dropBridge(accountId);
  setStatus(accountId, { status: 'disconnected' });
}

/** Bring a bridge account's connection in line with its enabled flag after an edit. */
export async function reconcileBridgeAccount(account) {
  if (!account?.isBridge) return;
  if (account.enabled === false) await disconnectBridgeAccount(account.id);
  else if (account.bridge?.paired) await connectBridgeAccount(account.id);
}

/** Delete-time cleanup: stop and forget the account's bridge and remove its session file. */
export async function removeBridgeAccount(accountId) {
  const account = await getAccount(accountId);
  if (account && !account.isBridge) return;
  // A missing account may still have left an orphaned session file behind.
  if (!account) {
    await dropBridge(accountId);
    await deleteBridgeSession(accountId);
    return;
  }
  await unpairBridgeAccount(accountId);
  runtime.delete(accountId);
}

async function connectedBridge(account) {
  let entry = runtime.get(account.id);
  if (entry?.status !== 'connected' || !entry.bridge) {
    await connectBridgeAccount(account.id);
    entry = runtime.get(account.id);
  }
  return entry?.status === 'connected' ? entry.bridge : null;
}

/** Provider sync for `messageSync.syncAccount`: recent chat messages, with the user's own as sent rows. */
export async function syncBridgeAccount(account) {
  if (!account.bridge?.paired) return { messages: [], status: 'error', error: 'Pair this account first.' };
  const bridge = await connectedBridge(account);
  if (!bridge) return { messages: [], status: 'error', error: publicStatus(account.id)?.error ?? 'The bridge is not connected.' };
  const { inbox, sent } = await bridge.fetchRecent();
  return { messages: inbox, sentMessages: sent, status: 'success' };
}

/**
 * Everything a bridge send can refuse before the draft's approval is consumed: the chat it goes to (the
 * reply target's chat, or the draft's thread) and whether that chat resolves on the live connection.
 */
export async function prepareBridgeDelivery(account, draft, replyTarget) {
  const chatId = replyTarget?.chatId ?? (typeof draft.threadId === 'string' && draft.threadId.startsWith(`${account.type}:`) ? draft.threadId.slice(account.type.length + 1) : null);
  if (!chatId) return { refusal: { success: false, status: 400, code: 'BRIDGE_CHAT_REQUIRED', error: 'Reply to a message so PortOS knows which chat to send to.' } };
  if (!String(draft.body ?? '').trim()) return { refusal: { success: false, status: 400, code: 'DRAFT_BODY_EMPTY', error: 'The draft is empty.' } };
  const bridge = await connectedBridge(account);
  if (!bridge) return { refusal: { success: false, status: 503, code: 'BRIDGE_NOT_CONNECTED', error: publicStatus(account.id)?.error ?? 'The bridge is not connected. Check the account under Messages > Config.' } };
  if (!(await bridge.resolveChat(chatId))) return { refusal: { success: false, status: 404, code: 'BRIDGE_CHAT_NOT_FOUND', error: 'That chat is not in this account any more.' } };
  return { delivery: { chatId, replyToId: replyTarget?.providerMessageId ?? null } };
}

/** Send an approved draft over the account's bridge. Throws only after dispatch began (delivery unknown). */
export async function sendBridgeDraft(account, draft, delivery) {
  const bridge = await connectedBridge(account);
  if (!bridge) return { success: false, status: 503, code: 'BRIDGE_NOT_CONNECTED', error: 'The bridge disconnected before sending. Nothing was sent.' };
  const result = await bridge.sendText({ chatId: delivery.chatId, text: String(draft.body), replyToId: delivery.replyToId });
  return { success: true, externalId: result.externalId };
}

/** Boot: remember the socket server and reconnect every enabled, paired bridge account, then backfill it. */
export async function startMessageBridges(socketServer) {
  io = socketServer;
  const accounts = (await listAccounts()).filter(account => account.isBridge && account.enabled !== false && account.bridge?.paired);
  for (const account of accounts) {
    const status = await connectBridgeAccount(account.id);
    if (status?.status === 'connected') void backfill(account.id);
  }
}

/** Shutdown: close every live connection. */
export async function stopMessageBridges() {
  await Promise.all([...runtime.keys()].map(dropBridge));
}

registerShutdownHook('messageBridges:stop', stopMessageBridges);

/** Test-only reset. */
export function __resetBridgeManager() {
  for (const entry of runtime.values()) {
    if (entry.pairing?.timer) clearTimeout(entry.pairing.timer);
    if (entry.retry?.timer) clearTimeout(entry.retry.timer);
  }
  runtime.clear();
  io = null;
}

export function __setBridgeIo(socketServer) {
  io = socketServer;
}
