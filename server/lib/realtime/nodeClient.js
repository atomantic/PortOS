// Node build of the owned Socket.IO client: the client.js API over `ws` and node:http(s) long-polling.
//
// Matches socket.io-client 4.8.4's Node transports for the options PortOS
// passes: `extraHeaders` go on every polling request and on the WebSocket
// handshake; `agent`, `rejectUnauthorized`, `ca`/`cert`/`key`/`pfx`/
// `passphrase`/`ciphers` reach both transports; binary arrives as Buffer.
// Polling errors use engine.io-client's XHR wording ('xhr poll error',
// 'xhr post error') so logs and tests read the same.

import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import { createRealtimeClient } from './client.js';
import { createPollingTransport, createWebSocketTransport } from './engineClient.js';

const TLS_KEYS = ['agent', 'pfx', 'key', 'passphrase', 'cert', 'ca', 'ciphers', 'rejectUnauthorized'];
const WS_KEYS = [...TLS_KEYS, 'perMessageDeflate', 'localAddress', 'protocolVersion', 'origin', 'maxPayload', 'family', 'checkServerIdentity'];

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));

const nodeRequest = ({ method, uri, data, opts }) => new Promise((resolve, reject) => {
  const url = new URL(uri);
  const headers = { Accept: '*/*', ...opts.extraHeaders };
  if (method === 'POST') {
    headers['Content-type'] = 'text/plain;charset=UTF-8';
    headers['Content-Length'] = Buffer.byteLength(data);
  }
  const options = { ...pick(opts, TLS_KEYS), method, headers };
  if (!options.agent) delete options.agent;
  const request = (url.protocol === 'https:' ? https : http).request(url, options, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      if (res.statusCode === 200) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
    });
    res.on('error', reject);
  });
  request.on('error', reject);
  if (opts.requestTimeout) request.setTimeout(opts.requestTimeout, () => request.destroy(new Error('request timeout')));
  request.end(method === 'POST' ? data : undefined);
});

const nodeTransports = Object.freeze({
  polling: (opts) => createPollingTransport(opts, { request: nodeRequest }),
  websocket: (opts) => createWebSocketTransport(opts, {
    createSocket: (uri, protocols, transportOpts) => {
      const wsOptions = pick(transportOpts, WS_KEYS);
      if (transportOpts.extraHeaders) wsOptions.headers = transportOpts.extraHeaders;
      return new WebSocket(uri, protocols, wsOptions);
    },
    send: (ws, packet, data) => {
      const deflate = opts.perMessageDeflate;
      const length = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      const compress = deflate && length >= deflate.threshold ? packet.options?.compress !== false : false;
      ws.send(data, { compress });
    },
  }),
});

const nodeClient = createRealtimeClient({ transportFactories: nodeTransports, binaryType: 'nodebuffer' });

export const io = nodeClient.io;
export const connect = nodeClient.connect;
export const Manager = nodeClient.Manager;
export const Socket = nodeClient.Socket;
export default io;
