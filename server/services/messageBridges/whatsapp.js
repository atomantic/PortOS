// Links an operator's WhatsApp device and ingests history and live chat messages via a receive-only Baileys socket.
import { awaitWithAbort } from '../../lib/abortTimeout.js';
import { loadBridgeSdk } from './bridgeSdk.js';
import { createWhatsappAuth } from './whatsappAuth.js';
import { whatsappMessageBatch } from './whatsappMessages.js';

const waitForDevice = promise => awaitWithAbort(promise, AbortSignal.timeout(90_000));

export async function createWhatsappBridge({ accountId, onBatch, onDisconnect }) {
  const api = await loadBridgeSdk('whatsapp');
  let socket;
  let auth;
  let connected;
  let firstQr;
  let online = false;
  let active = false;
  let closed = false;
  let loggedOut = false;
  const pending = [];

  async function close() {
    closed = true;
    try {
      await socket?.end();
    } finally {
      await auth?.close();
    }
  }

  async function open(session) {
    auth = createWhatsappAuth(accountId, api, session);
    firstQr = Promise.withResolvers();
    const restart = api.DisconnectReason.restartRequired;
    socket = api.makeWASocket({
      auth: auth.state,
      logger: api.DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' }),
      autoConnect: false,
      // The provider restarts the transport after scanning a QR. PortOS owns subsequent retries.
      reconnect: ({ statusCode, attempt }) => statusCode === restart && attempt === 1 ? 0 : false,
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      enableRecentMessageCache: false,
      getMessage: async () => undefined,
    });
    socket.ev.on('creds.update', update => {
      if (!closed) auth.update(update).catch(() => console.error('🔒 WhatsApp credential update could not be stored'));
    });
    socket.ev.on('connection.update', ({ qr, connection, lastDisconnect }) => {
      if (closed) return;
      if (qr) firstQr.resolve(qr);
      if (connection === 'open') online = true;
      if (connection === 'close') {
        online = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        loggedOut = code === api.DisconnectReason.loggedOut;
        if (active) {
          active = false;
          close().finally(() => onDisconnect?.()).catch(() => console.error('📧 WhatsApp connection cleanup failed'));
        }
      }
    });
    const receive = ({ messages }) => {
      if (closed || !onBatch) return;
      const batch = whatsappMessageBatch(messages);
      if (!batch.messages.length && !batch.sentMessages.length) return;
      if (active) onBatch(batch);
      else pending.push(batch);
    };
    socket.ev.on('messaging-history.set', receive);
    socket.ev.on('messages.upsert', receive);
    // A failed connection can arrive between the QR response and the operator's Finish click.
    connected = socket.connect().then(() => true, () => { firstQr.resolve(null); return false; });
  }

  async function ready() {
    if (!(await waitForDevice(connected)) || !online || closed || loggedOut) throw new Error('WhatsApp device is unavailable');
  }

  return {
    async beginPairing() {
      await open(null);
      const uri = await waitForDevice(firstQr.promise);
      if (!uri) throw new Error('WhatsApp did not provide a pairing code');
      return { step: 'qr', uri };
    },
    async finishPairing() {
      await ready();
      const jid = auth.state.creds.me?.id ?? '';
      const handle = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid)?.[1];
      if (!handle) throw new Error('The linked WhatsApp account has no phone number');
      return { step: 'done', loginKey: handle, identity: { name: 'WhatsApp', handle: `+${handle}` } };
    },
    persistLogin: () => auth.persist(),
    async connect(session) {
      if (session) await open(session);
      await ready();
      active = true;
      for (const batch of pending.splice(0)) onBatch(batch);
    },
    async fetchRecent() {
      // Baileys pushes both initial and incremental history through its event stream.
      return { inbox: [], sent: [] };
    },
    async logOut(session) {
      if (!socket) {
        if (!session) throw new Error('The saved WhatsApp login is missing');
        await open(session);
      }
      if (!loggedOut) {
        await waitForDevice(connected);
        if (!loggedOut) {
          await ready();
          await socket.logout();
        }
      }
    },
    destroy: close,
  };
}
