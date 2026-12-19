// Exchanges bounded newline-delimited JSON-RPC frames over a private socket or subprocess pipes.
import { createConnection } from 'node:net';

const CONNECTION_TIMEOUT_MS = 1_000;
const MAX_FRAME_LENGTH = 4 * 1024 * 1024;

export const SIGNAL_RPC_CLOSED_BEFORE_WRITE = 'SIGNAL_RPC_CLOSED_BEFORE_WRITE';

export function createSignalRpcTransport(readable, writable, destroy) {
  const pending = new Map();
  const clients = new Set();
  let buffer = '';
  let nextId = 0;
  let closed = false;
  const disconnectedError = () => new Error('The Signal sidecar disconnected.');

  const disconnect = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) request.reject(disconnectedError());
    for (const client of clients) client.onClose?.();
    clients.clear();
    destroy();
  };
  readable.setEncoding('utf8');
  readable.on('error', disconnect);
  writable.on('error', disconnect);
  readable.on('close', disconnect);
  readable.on('end', disconnect);
  readable.on('data', chunk => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1 && newline <= MAX_FRAME_LENGTH) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        const request = pending.get(message?.id);
        if (request) {
          // Remote error text may contain addresses or provisioning material.
          if (request.method === 'finishLink' && typeof message.error?.message === 'string'
            && /^The user [^\s]+ already exists\nDelete "/.test(message.error.message)) {
            request.reject(Object.assign(new Error('That Signal login already has a paired account.'), { code: 'SIGNAL_LOGIN_ALREADY_PAIRED' }));
          } else if (message.error || !Object.hasOwn(message, 'result')) request.reject(new Error('Signal refused the request.'));
          else request.resolve(message.result);
        } else if (message?.method === 'receive') {
          for (const client of clients) client.onReceive?.(message.params?.result ?? message.params);
        }
      } catch {
        console.error('❌ Signal sidecar returned an unreadable frame');
      }
      newline = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_FRAME_LENGTH) disconnect();
  });

  return {
    close: disconnect,
    open({ onReceive, onClose } = {}) {
      if (closed) throw disconnectedError();
      const client = { onReceive, onClose };
      clients.add(client);
      return {
        close() {
          if (!clients.delete(client)) return;
          for (const request of pending.values()) {
            if (request.client === client) request.reject(disconnectedError());
          }
          onClose?.();
        },
        call(method, params = {}, timeout = 10_000) {
          if (closed || !clients.has(client) || writable.destroyed || !writable.writable) {
            return Promise.reject(Object.assign(disconnectedError(), { code: SIGNAL_RPC_CLOSED_BEFORE_WRITE }));
          }
          const id = ++nextId;
          return new Promise((resolveRequest, rejectRequest) => {
            const settle = handler => value => {
              clearTimeout(timer);
              pending.delete(id);
              handler(value);
            };
            const request = { client, method, resolve: settle(resolveRequest), reject: settle(rejectRequest) };
            const timer = setTimeout(() => request.reject(new Error('Signal did not respond in time.')), timeout);
            timer.unref();
            pending.set(id, request);
            writable.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => {
              if (error) request.reject(disconnectedError());
            });
          });
        },
      };
    },
  };
}

export async function openSignalRpc(path, options) {
  const socket = createConnection({ path });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(), CONNECTION_TIMEOUT_MS);
    timer.unref();
    const refuse = () => {
      clearTimeout(timer);
      reject(new Error('The Signal sidecar disconnected.'));
    };
    socket.on('error', () => socket.destroy());
    socket.once('close', refuse);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('close', refuse);
      const transport = createSignalRpcTransport(socket, socket, () => socket.destroy());
      const client = transport.open(options);
      resolve({ ...client, close: transport.close });
    });
  });
}
