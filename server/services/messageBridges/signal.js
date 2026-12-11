// Adapts a linked Signal account to the Messages bridge contract over the local signal-cli daemon.
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { SIGNAL_RPC_CLOSED_BEFORE_WRITE } from './signalRpc.js';
import { connectSignalRpc } from './signalDaemon.js';

const PHONE = /^\+[1-9]\d{6,14}$/;
const ACI = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const GROUP = /^[\da-z+/]{43}=$/i;
const isAddress = value => typeof value === 'string' && (PHONE.test(value) || ACI.test(value));
const rpcAccount = account => [account?.number, account?.aci].find(isAddress);

function destination(chatId) {
  if (isAddress(chatId)) return { recipient: [chatId] };
  if (chatId?.startsWith('group:') && GROUP.test(chatId.slice(6))) return { groupId: chatId.slice(6) };
  return null;
}

export function signalMessageRow(envelope, now = new Date()) {
  const sent = envelope?.syncMessage?.sentMessage;
  const message = sent ?? envelope?.dataMessage;
  if (!message || message.viewOnce || message.expiresInSeconds > 0 || message.isExpirationUpdate) return null;
  const author = [envelope.sourceUuid, envelope.sourceNumber].find(isAddress);
  const peer = sent ? [sent.destinationUuid, sent.destinationNumber].find(isAddress) : author;
  const groupId = message.groupInfo?.groupId;
  if (message.groupInfo && (typeof groupId !== 'string' || !GROUP.test(groupId))) return null;
  const chatId = groupId ? `group:${groupId}` : peer;
  if (!chatId || !author || !Number.isSafeInteger(message.timestamp)) return null;
  const date = new Date(message.timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const handle = sent ? sent.destinationNumber : envelope.sourceNumber;
  const name = (!sent && envelope.sourceName) || (PHONE.test(handle) ? handle : 'Signal contact');
  const bodyText = message.message || (message.attachments?.length ? '[Attachment]' : '');
  if (typeof bodyText !== 'string' || !bodyText) return null;
  const counterpart = { name, email: '', ...(PHONE.test(handle) ? { phone: handle, handle } : {}) };
  return {
    id: uuidv4(),
    externalId: `signal:${chatId}:${author}:${message.timestamp}`,
    providerMessageId: String(message.timestamp),
    threadId: `signal:${chatId}`,
    chatId,
    chatType: groupId ? 'group' : 'direct',
    from: sent ? { name: 'You', email: '' } : counterpart,
    to: sent ? [counterpart] : [],
    cc: [],
    subject: groupId ? 'Signal group' : name,
    bodyText,
    bodyFull: true,
    date: date.toISOString(),
    labels: sent ? ['SENT'] : [],
    source: 'signal',
    syncMethod: 'bridge',
    syncedAt: now.toISOString(),
  };
}

export const isSignalSession = isAddress;

export function createSignalBridge({ onMessage, onDisconnect }) {
  let rpc = null;
  let account = null;
  let linkUri = null;
  let closed = false;

  const onReceive = (event) => {
    if (!account || event?.account !== account || closed) return;
    const row = signalMessageRow(event.envelope);
    if (row) onMessage(row, { sent: row.labels.includes('SENT') });
  };

  const open = async (install = false) => {
    if (rpc) return rpc;
    const channel = await connectSignalRpc({
      install, onReceive,
      onClose: () => {
        if (rpc !== channel) return;
        rpc = null;
        if (!closed) onDisconnect();
      },
    });
    if (closed) {
      channel.close();
      throw new Error('The Signal connection was closed.');
    }
    rpc = channel;
    return rpc;
  };

  return {
    async beginPairing() {
      const connection = await open(true);
      const result = await connection.call('startLink');
      if (typeof result?.deviceLinkUri !== 'string' || !result.deviceLinkUri.startsWith('sgnl://linkdevice?') || result.deviceLinkUri.length > 512) {
        throw new Error('Signal returned an invalid pairing code.');
      }
      linkUri = result.deviceLinkUri;
      return { step: 'qr', uri: linkUri };
    },
    async finishPairing() {
      if (!linkUri || !rpc) throw new Error('Start Signal pairing again.');
      const uri = linkUri;
      linkUri = null;
      const result = await rpc.call('finishLink', { deviceLinkUri: uri, deviceName: 'PortOS' }, 90_000);
      account = rpcAccount(result);
      if (!account) throw new Error('Signal returned an invalid account.');
      return { step: 'done', identity: { name: 'Signal', handle: account }, loginKey: account };
    },
    async exportSession() {
      return account;
    },
    async connect(session, bindLogin) {
      account = session ?? account;
      if (!isAddress(account)) throw new Error('The saved Signal login is invalid.');
      const connection = await open();
      const accounts = await connection.call('listAccounts');
      if (!Array.isArray(accounts) || !accounts.some(item => rpcAccount(item) === account)) {
        throw new Error('The Signal device is no longer linked. Unpair it and link it again.');
      }
      if (bindLogin) await bindLogin(account);
      await connection.call('subscribeReceive', { account });
    },
    // Signal queues new deliveries for linked devices. It exposes no history-query RPC.
    async fetchRecent() {
      if (!rpc) throw new Error('The Signal connection was closed.');
      await rpc.call('listAccounts');
      return { inbox: [], sent: [] };
    },
    async resolveChat(chatId) {
      return Boolean(rpc && account && destination(chatId));
    },
    async sendText({ chatId, text }) {
      const target = destination(chatId);
      const refusal = { success: false, status: 503, code: 'SIGNAL_SEND_UNAVAILABLE', error: 'The Signal connection or destination was unavailable before sending. Nothing was sent.' };
      if (!rpc || !account || !target) return refusal;
      try {
        const result = await rpc.call('send', { account, ...target, message: text }, 30_000);
        if (!Number.isSafeInteger(result?.timestamp)) throw new Error('Signal did not confirm the send timestamp.');
        return { externalId: `signal:${chatId}:${result.timestamp}` };
      } catch (error) {
        if (error?.code === SIGNAL_RPC_CLOSED_BEFORE_WRITE) return refusal;
        throw error;
      }
    },
    async logOut(session) {
      account = session ?? account;
      if (!isAddress(account)) throw new Error('The saved Signal login is missing.');
      const connection = await open();
      const accounts = await connection.call('listAccounts');
      if (!Array.isArray(accounts)) throw new Error('Signal returned an invalid account list.');
      // removeDevice is primary-device-only. Unregister this linked device, never the primary account.
      if (accounts.some(item => rpcAccount(item) === account)) await connection.call('unregister', { account });
      await connection.call('deleteLocalAccountData', { account });
    },
    async destroy() {
      closed = true;
      rpc?.close();
      rpc = null;
      linkUri = null;
    },
  };
}
