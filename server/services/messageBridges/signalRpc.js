// Exchanges bounded newline-delimited JSON-RPC frames over signal-cli's local Unix socket.
import { createConnection } from 'node:net';

const CONNECTION_TIMEOUT_MS = 1_000;
const MAX_FRAME_LENGTH = 4 * 1024 * 1024;

export const SIGNAL_RPC_CLOSED_BEFORE_WRITE = 'SIGNAL_RPC_CLOSED_BEFORE_WRITE';

export function openSignalRpc(path, { onReceive, onClose } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    const pending = new Map();
    let buffer = '';
    let nextId = 0;
    let connected = false;
    const disconnectedError = () => new Error('The Signal sidecar disconnected.');
    const startupTimer = setTimeout(() => socket.destroy(), CONNECTION_TIMEOUT_MS);
    startupTimer.unref();
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(startupTimer);
      for (const request of pending.values()) request.reject(disconnectedError());
      if (connected) onClose?.();
      else reject(disconnectedError());
    });
    socket.on('data', chunk => {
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
              // signal-cli refuses before replacing an existing registered device.
              request.reject(Object.assign(new Error('That Signal login already has a paired account.'), { code: 'SIGNAL_LOGIN_ALREADY_PAIRED' }));
            } else if (message.error || !Object.hasOwn(message, 'result')) request.reject(new Error('Signal refused the request.'));
            else request.resolve(message.result);
          } else if (message?.method === 'receive') {
            onReceive?.(message.params?.result ?? message.params);
          }
        } catch {
          console.error('❌ Signal sidecar returned an unreadable frame');
        }
        newline = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_FRAME_LENGTH) socket.destroy();
    });
    socket.once('connect', () => {
      connected = true;
      clearTimeout(startupTimer);
      resolve({
        close: () => socket.destroy(),
        call(method, params = {}, timeout = 10_000) {
          if (socket.destroyed || !socket.writable) {
            return Promise.reject(Object.assign(disconnectedError(), { code: SIGNAL_RPC_CLOSED_BEFORE_WRITE }));
          }
          const id = ++nextId;
          return new Promise((resolveRequest, rejectRequest) => {
            const settle = (handler) => (value) => {
              clearTimeout(timer);
              pending.delete(id);
              handler(value);
            };
            const request = { method, resolve: settle(resolveRequest), reject: settle(rejectRequest) };
            const timer = setTimeout(() => request.reject(new Error('Signal did not respond in time.')), timeout);
            timer.unref();
            pending.set(id, request);
            socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => {
              if (error) request.reject(disconnectedError());
            });
          });
        },
      });
    });
  });
}
