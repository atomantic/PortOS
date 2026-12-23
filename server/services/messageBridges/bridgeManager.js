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
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';

const PAIRING_TTL_MS = 10 * 60 * 1000;
const RECONNECT_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

async function slackAppCredentials() {
  const [{ getSettings }, { parseSlackApps }] = await Promise.all([import('../settings.js'), import('../../lib/messagesValidation.js')]);
  return parseSlackApps((await getSettings())?.secrets?.slack?.apps);
}

// Per-type adapter wiring. `credentials(settings)` returns what a new login needs or null when unset.
const ADAPTERS = {
  telegram: {
    label: 'Telegram',
    runtime: 'telegram',
    pairingSteps: ['start', 'code', 'password'],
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
    connectionError: async (error) => error instanceof ServerError ? error.message : (await import('./telegram.js')).telegramConnectionError(error),
  },
  slack: {
    label: 'Slack',
    pairingSteps: ['slack-start', 'slack-callback'],
    channelSelection: true,
    replyChatId: target => target?.providerMessageId ? target.chatId : null,
    replyToken: target => target?.inReplyToProviderId ?? target?.providerMessageId,
    pinConnection: true,
    credentialMissing: { code: 'SLACK_APP_CREDENTIAL_MISSING', error: 'Add a Slack app profile under Settings > Credentials first.' },
    async credentials({ profile, appToken }) {
      const app = (await slackAppCredentials()).find(item => item.name === profile);
      return app ? { ...app, appToken } : null;
    },
    async create(_account, creds, onMessage, live) {
      const { createSlackBridge } = await import('./slack.js');
      return createSlackBridge({ ...creds, onMessage, ...live });
    },
    sessionFromLogin: async (bridge) => ({ session: await bridge.exportSession() }),
    credsFromSession: (stored) => stored ? {} : null,
    pairingError: (error) => error.message,
    connectionError: (error) => error.message,
  },
  whatsapp: {
    label: 'WhatsApp',
    runtime: 'whatsapp',
    pairingSteps: ['qr', 'finish'],
    unlink: {
      reuseConnection: true,
      refusal: 'WhatsApp could not unlink this device. Reconnect and retry.',
      code: 'WHATSAPP_UNPAIR_FAILED',
    },
    rollbackLogin: () => true,
    async credentials() { return {}; },
    async create(account, _creds, _onMessage, live) {
      const { createWhatsappBridge } = await import('./whatsapp.js');
      return createWhatsappBridge({ accountId: account.id, ...live });
    },
    persistLogin: bridge => bridge.persistLogin(),
    credsFromSession: () => ({}),
    pairingError: () => 'WhatsApp linking failed. Start again and scan the new code.',
    connectionError: error => error instanceof ServerError ? error.message : 'WhatsApp could not connect to its linked device.',
  },
  signal: {
    label: 'Signal',
    pairingSteps: ['qr', 'finish'],
    unlink: {
      refusal: 'Signal could not unlink and remove the local device. Retry when the sidecar is available.',
      code: 'SIGNAL_UNPAIR_FAILED',
    },
    rollbackLogin: error => error.status !== 409,
    pairingConflict: 'SIGNAL_LOGIN_ALREADY_PAIRED',
    pinConnection: true,
    async credentials() { return {}; },
    async create(_account, _creds, onMessage, live) {
      const { createSignalBridge } = await import('./signal.js');
      return createSignalBridge({ onMessage, ...live });
    },
    sessionFromLogin: async (bridge) => ({ session: await bridge.exportSession() }),
    credsFromSession: (stored) => (stored?.type === 'signal' ? {} : null),
    pairingError: (error) => error.code === 'SIGNAL_RUNTIME_UNAVAILABLE' ? error.message : 'Signal pairing failed. Start again and scan the new code.',
    connectionError: (error) => (error instanceof ServerError || error.code === 'SIGNAL_RUNTIME_UNAVAILABLE') ? error.message : 'Signal could not connect to its linked device.',
  },
  imessage: {
    label: 'iMessage',
    appLabel: 'Messages',
    sync: async account => (await import('./imessage.js')).syncImessageBridge(account),
    replyChatId: async target => (await import('./imessage.js')).imessageReplyChatId(target),
    prepare: async (draft, chatId, replyToId) => (await import('./imessage.js')).prepareImessageDelivery(draft, chatId, replyToId),
    send: async (account, draft, delivery) => (await import('./imessage.js')).sendImessageDraft(account, draft, delivery),
  },
};

// accountId → { status, identity, error, bridge, pairing: { timer } | null, retry: { timer, attempt } | null }
const runtime = new Map();
const queueLifecycle = createRecordWriteQueue();
let io = null;

const adapterFor = type => Object.hasOwn(ADAPTERS, type) ? ADAPTERS[type] : null;

const publicStatus = (accountId) => {
  const entry = runtime.get(accountId);
  return entry ? { status: entry.status, ...(entry.error ? { error: entry.error } : {}) } : null;
};

/** `installing` while the adapter's SDK runtime is still being fetched, else `fallback`. */
async function sdkStatus(adapter, fallback) {
  if (!adapter.runtime) return fallback;
  const { isOptionalNpmRuntimeReady } = await import('../optionalRuntimes/npmRuntime.js');
  return await isOptionalNpmRuntimeReady(adapter.runtime) ? fallback : 'installing';
}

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
  if (!account?.isBridge || !adapterFor(account.type)?.create) return account;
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
  if (!adapterFor(account.type)?.pairingSteps) throw new ServerError('This account type does not pair', { status: 400, code: 'NOT_A_BRIDGE_ACCOUNT' });
  return account;
}

async function createBridge(account, adapter, creds) {
  let bridge;
  const isCurrent = () => runtime.get(account.id)?.bridge === bridge;
  bridge = await adapter.create(account, creds, liveMessageHandler(account.id), {
    onBatch(batch) {
      if (!isCurrent()) return;
      import('../messageSync.js').then(({ ingestLiveMessages }) => ingestLiveMessages(account.id, batch, io))
        .catch(() => console.error('📧 WhatsApp message batch could not be stored'));
    },
    onStatus(error) {
      if (isCurrent() && runtime.get(account.id)?.status === 'connected') setStatus(account.id, { status: 'connected', error });
    },
    onReconnect() {
      if (isCurrent() && runtime.get(account.id)?.status === 'connected') void backfill(account.id);
    },
    onDisconnect() {
      if (isCurrent() && runtime.get(account.id)?.status === 'connected') {
        setStatus(account.id, { status: 'disconnected', bridge: null });
        scheduleReconnect(account.id, 0);
      }
    },
  });
  return bridge;
}

async function finishPairing(account, adapter, entry, creds, result) {
  try {
    if (adapter.persistLogin) await adapter.persistLogin(entry.bridge);
    else {
      const stored = await adapter.sessionFromLogin(entry.bridge, creds);
      await writeBridgeSession(account.id, { type: account.type, ...stored });
    }
    if (!(await updateBridgeState(account.id, { paired: true, identity: result.identity, loginKey: result.loginKey }))) {
      throw new ServerError('Account not found', { status: 404 });
    }
  } catch (error) {
    // A refused Signal binding may refer to a device already owned by another account.
    if (adapter.rollbackLogin?.(error)) {
      await entry.bridge.logOut().catch(() => console.error('❌ Could not remove an unfinished linked device'));
    }
    await dropBridge(account.id);
    await deleteBridgeSession(account.id);
    throw error;
  }
  if (entry.pairing?.timer) clearTimeout(entry.pairing.timer);
  setStatus(account.id, { status: 'connecting', pairing: null });
  console.log(`🔗 ${adapter.label} bridge paired for account ${account.id}`);
  // The login client is already authorized: start live updates on it and backfill once.
  await entry.bridge.connect(null).then(
    () => {
      setStatus(account.id, { status: 'connected' });
      void backfill(account.id);
    },
    async (err) => {
      setStatus(account.id, { status: 'error', error: await adapter.connectionError(err) });
      scheduleReconnect(account.id, 0);
    },
  );
  return { step: 'done', identity: result.identity };
}

function backfill(accountId) {
  return import('../messageSync.js')
    .then(({ syncAccount }) => syncAccount(accountId, io))
    .catch(err => console.error(`📧 Bridge backfill for ${accountId} failed: ${messageLogError(err)}`));
}

const pairingSteps = {
  start: (bridge, body) => bridge.beginPairing({ phone: body.phone }),
  code: (bridge, body) => bridge.submitCode({ code: body.code }),
  password: (bridge, body) => bridge.submitPassword({ password: body.password }),
  qr: (bridge) => bridge.beginPairing(),
  finish: (bridge) => bridge.finishPairing(),
  'slack-start': (bridge, body) => bridge.beginPairing(body),
  'slack-callback': (bridge, body) => bridge.completePairing(body),
};

/** Advance the pairing protocol for this account's transport. */
export function pairBridgeAccount(accountId, body) {
  return queueLifecycle(accountId, async () => {
    const account = await requireBridgeAccount(accountId);
    const adapter = adapterFor(account.type);
    if (!adapter.pairingSteps.includes(body.step)) throw new ServerError('This pairing step is for a different account type.', { status: 400 });
    if (account.enabled === false) throw new ServerError('Enable the account before pairing.', { status: 400 });
    let entry = runtime.get(accountId);
    const starting = ['start', 'qr', 'slack-start'].includes(body.step);

    if (starting) {
      if (account.bridge?.paired) throw new ServerError('This account is already paired. Unpair it first.', { status: 409, code: 'BRIDGE_ALREADY_PAIRED' });
      const creds = await adapter.credentials(body);
      if (!creds) throw new ServerError(adapter.credentialMissing.error, { status: 400, code: adapter.credentialMissing.code });
      await dropBridge(accountId);
      const installing = await sdkStatus(adapter, 'connecting') === 'installing';
      if (installing) setStatus(accountId, { status: 'installing' });
      let bridge;
      try {
        bridge = await createBridge(account, adapter, creds);
      } catch (error) {
        if (installing) setStatus(accountId, { status: 'unpaired' });
        throw error;
      }
      const timer = setTimeout(() => {
        void queueLifecycle(accountId, async () => {
          if (runtime.get(accountId)?.pairing?.timer !== timer) return;
          await dropBridge(accountId);
          setStatus(accountId, { status: 'unpaired', error: 'Pairing timed out. Start again.' });
        }).catch(() => console.error('❌ Bridge pairing timeout cleanup failed'));
      }, PAIRING_TTL_MS);
      timer.unref?.();
      entry = setStatus(accountId, { status: 'pairing', bridge, pairing: { timer, creds } });
    } else if (entry?.status !== 'pairing' || !entry.pairing) {
      throw new ServerError('No pairing is in progress for this account. Start again.', { status: 409, code: 'BRIDGE_PAIRING_NOT_STARTED' });
    }

    let result;
    try {
      result = await pairingSteps[body.step](entry.bridge, body);
    } catch (error) {
      // Telegram codes and passwords can be retried with the same login.
      if (starting || body.step === 'finish') await dropBridge(accountId);
      if (adapter.pairingConflict && error.code === adapter.pairingConflict) {
        throw new ServerError(error.message, { status: 409, code: error.code });
      }
      throw new ServerError(await adapter.pairingError(error), { status: 400, code: 'BRIDGE_PAIRING_FAILED' });
    }
    if (result.step === 'done') return finishPairing(account, adapter, entry, entry.pairing.creds, result);
    return { step: result.step, ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      ...(result.step === 'qr' ? { uri: result.uri } : {}),
    };
  });
}

/** Cancel an unfinished pairing. */
export function cancelBridgePairing(accountId) {
  return queueLifecycle(accountId, async () => {
    if (runtime.get(accountId)?.status !== 'pairing') return;
    await dropBridge(accountId);
    setStatus(accountId, { status: 'unpaired' });
  });
}

async function unpair(accountId, account) {
  const entry = runtime.get(accountId);
  const adapter = adapterFor(account?.type);
  const unlink = adapter?.unlink;
  if (unlink && account.bridge?.paired) {
    const connected = unlink.reuseConnection && entry?.status === 'connected' && entry.bridge;
    if (unlink.reuseConnection && !connected) await dropBridge(accountId);
    const stored = connected ? null : await readBridgeSession(accountId);
    const bridge = connected || await adapter.create(account, {}, () => {});
    try {
      await bridge.logOut(stored?.session);
    } catch {
      throw new ServerError(unlink.refusal, { status: 503, code: unlink.code });
    } finally {
      if (!connected) await bridge.destroy();
    }
  } else if (entry?.bridge && entry.status === 'connected') {
    await entry.bridge.logOut().catch(err => console.log(`⚠️ Bridge sign-out for ${accountId} did not complete; the session file is still deleted: ${messageLogError(err)}`));
  }
  await dropBridge(accountId);
  await deleteBridgeSession(accountId);
  if (account) await updateBridgeState(accountId, { paired: false });
  setStatus(accountId, { status: 'unpaired' });
}

/** Sign the linked login out (best effort), stop it and delete its stored session. */
export function unpairBridgeAccount(accountId) {
  return queueLifecycle(accountId, async () => unpair(accountId, await requireBridgeAccount(accountId)));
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
export function connectBridgeAccount(accountId, { attempt = 0 } = {}) {
  return queueLifecycle(accountId, () => connectBridge(accountId, attempt));
}

async function connectBridge(accountId, attempt) {
  const account = await getAccount(accountId);
  if (!account?.isBridge || !adapterFor(account.type)?.create || account.enabled === false || !account.bridge?.paired) return publicStatus(accountId);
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
  const creds = stored?.type === account.type ? await adapter.credsFromSession(stored) : null;
  if (!creds || typeof stored.session !== 'string') {
    setStatus(accountId, { status: 'error', error: 'The saved login is missing. Unpair and pair again.' });
    return publicStatus(accountId);
  }
  let bridge;
  setStatus(accountId, { status: await sdkStatus(adapter, 'connecting'), bridge: null });
  try {
    bridge = await createBridge(account, adapter, creds);
    setStatus(accountId, { status: 'connecting', bridge });
    const bindLogin = (loginKey) => updateBridgeState(accountId, {
      paired: true, loginKey, reconnect: true,
    });
    await bridge.connect(stored.session, bindLogin);
    setStatus(accountId, { status: 'connected', retry: null });
    console.log(`🔗 ${adapter.label} bridge connected for account ${accountId}`);
    return publicStatus(accountId);
  } catch (error) {
    await bridge?.destroy().catch(() => {});
    const entry = setStatus(accountId, { status: 'error', bridge: null, error: await adapter.connectionError(error) });
    console.log(`⚠️ ${adapter.label} bridge for ${accountId} could not connect; retrying later: ${messageLogError(error)}`);
    if (entry) scheduleReconnect(accountId, attempt);
    return publicStatus(accountId);
  }
}

/** Stop a live connection without touching its session (account disabled). */
export function disconnectBridgeAccount(accountId) {
  return queueLifecycle(accountId, async () => {
    if (!runtime.has(accountId)) return;
    await dropBridge(accountId);
    setStatus(accountId, { status: 'disconnected' });
  });
}

/** Bring a bridge account's connection in line with its enabled flag after an edit. */
export async function reconcileBridgeAccount(account) {
  if (!account?.isBridge) return;
  if (account.enabled === false) await disconnectBridgeAccount(account.id);
  else if (account.bridge?.paired) await connectBridgeAccount(account.id);
}

/** Delete-time cleanup: stop and forget the account's bridge and remove its session file. */
export function removeBridgeAccount(accountId) {
  return queueLifecycle(accountId, async () => {
    const account = await getAccount(accountId);
    if (!account) {
      await dropBridge(accountId);
      await deleteBridgeSession(accountId);
      return;
    }
    if (!account.isBridge || !adapterFor(account.type)?.create) return;
    await unpair(accountId, account);
    runtime.delete(accountId);
  });
}

async function connectedBridge(account) {
  if (account.enabled === false) return null;
  let entry = runtime.get(account.id);
  if (entry?.status !== 'connected' || !entry.bridge) {
    await connectBridgeAccount(account.id);
    entry = runtime.get(account.id);
  }
  return entry?.status === 'connected' ? entry.bridge : null;
}

/** Only safe channel labels and IDs leave the adapter. */
export async function listSlackBridgeChannels(accountId) {
  const account = await requireBridgeAccount(accountId);
  if (!adapterFor(account.type)?.channelSelection) throw new ServerError('This account is not a Slack workspace.', { status: 400 });
  const bridge = await connectedBridge(account);
  if (!bridge) throw new ServerError('Connect the Slack account first.', { status: 409 });
  return bridge.listChannels();
}

/** Provider sync for `messageSync.syncAccount`: recent chat messages, with the user's own as sent rows. */
export async function syncBridgeAccount(account) {
  const adapter = adapterFor(account.type);
  if (adapter?.sync) return adapter.sync(account);
  if (!account.bridge?.paired) return { messages: [], status: 'error', error: 'Pair this account first.' };
  const bridge = await connectedBridge(account);
  if (!bridge) return { messages: [], status: 'error', error: publicStatus(account.id)?.error ?? 'The bridge is not connected.' };
  const { inbox, sent, expiredExternalIds } = await bridge.fetchRecent(account);
  return { messages: inbox, sentMessages: sent, expiredExternalIds, status: 'success' };
}

export function bridgeChatApp(type) {
  const adapter = adapterFor(type);
  return adapter?.appLabel ?? adapter?.label;
}

/** Resolve the actual target from this account's cache without connecting or sending. */
export async function resolveBridgeDraftTarget(account, draft) {
  if (!isBridgeAccountType(account.type)) return null;
  const { getMessage, getThread } = await import('../messageSync.js');
  const replyTarget = draft.replyToMessageId ? await getMessage(account.id, draft.replyToMessageId) : null;
  if (draft.replyToMessageId && !replyTarget) return null;

  const adapter = adapterFor(account.type);
  let chatId = replyTarget?.chatId;
  if (adapter.replyChatId) {
    chatId = await adapter.replyChatId(replyTarget);
  } else if (chatId == null && typeof draft.threadId === 'string' && draft.threadId.startsWith(`${account.type}:`)) {
    chatId = draft.threadId.slice(account.type.length + 1);
  }
  if (typeof chatId !== 'string' || !chatId) return null;

  const cachedChat = replyTarget?.chatId === chatId
    ? replyTarget
    : (await getThread(account.id, draft.threadId)).findLast(row => row.chatId === chatId);
  if (!cachedChat) return null;
  return {
    destination: {
      accountLabel: account.name,
      transport: adapter.label,
      chatId,
      chatName: (typeof cachedChat.subject === 'string' && cachedChat.subject.trim()) || chatId,
      chatType: cachedChat.chatType ?? null,
    },
    replyTarget,
  };
}

/** Validate live delivery for the same cached target shown to the approver. */
export async function prepareBridgeDelivery(account, draft, { destination: { chatId }, replyTarget }) {
  const adapter = adapterFor(account.type);
  if (adapter?.prepare) return adapter.prepare(draft, chatId, replyTarget.providerMessageId);
  if (!String(draft.body ?? '').trim()) return { refusal: { success: false, status: 400, code: 'DRAFT_BODY_EMPTY', error: 'The draft is empty.' } };
  const bridge = await connectedBridge(account);
  if (!bridge) return { refusal: { success: false, status: 503, code: 'BRIDGE_NOT_CONNECTED', error: publicStatus(account.id)?.error ?? 'The bridge is not connected. Check the account under Messages > Config.' } };
  const textLimitRefusal = ({ body }) => {
    if (!bridge.maxTextLength) return null;
    const count = Array.from(String(body ?? '')).length;
    if (count <= bridge.maxTextLength) return null;
    return {
      success: false, status: 400, code: 'BRIDGE_TEXT_TOO_LONG',
      error: `${bridgeChatApp(account.type)} allows up to ${bridge.maxTextLength.toLocaleString('en-US')} characters. This draft has ${count.toLocaleString('en-US')}.`,
    };
  };
  const refusal = textLimitRefusal(draft);
  if (refusal) return { refusal };
  if (!(await bridge.resolveChat(chatId, account))) return { refusal: { success: false, status: 404, code: 'BRIDGE_CHAT_NOT_FOUND', error: 'That chat is not in this account any more.' } };
  const replyToId = adapter.replyToken?.(replyTarget) ?? replyTarget?.providerMessageId ?? null;
  return {
    delivery: { chatId, replyToId, ...(adapter.pinConnection ? { bridge } : {}) },
    // The draft can be edited and re-approved while the chat resolves.
    validateClaim: claimed => {
      const invalid = textLimitRefusal(claimed);
      if (invalid) throw new ServerError(invalid.error, { status: invalid.status, code: invalid.code });
    },
  };
}

/** Send an approved draft over the account's bridge. Throws only after dispatch began (delivery unknown). */
export async function sendBridgeDraft(account, draft, delivery) {
  const adapter = adapterFor(account.type);
  if (adapter?.send) return adapter.send(account, draft, delivery);
  const current = delivery.bridge ? await getAccount(account.id) : account;
  const bridge = current && await connectedBridge(current);
  if (!bridge || (delivery.bridge && bridge !== delivery.bridge)) {
    return { success: false, status: 503, code: 'BRIDGE_NOT_CONNECTED', error: 'The bridge disconnected before sending. Nothing was sent.' };
  }
  const result = await bridge.sendText({ chatId: delivery.chatId, text: String(draft.body), replyToId: delivery.replyToId });
  if (result.success === false) return result;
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
  const { stopSignalDaemon } = await import('./signalDaemon.js');
  await stopSignalDaemon();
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
