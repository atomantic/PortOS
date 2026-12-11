/**
 * Node runtime pieces mtcute's core client needs (crypto, TCP transport, platform), built on Node built-ins.
 *
 * `@mtcute/node` would supply these, but it also pulls a native SQLite driver for session storage. PortOS
 * keeps the Telegram session as an exported string in its own encrypted store (`./sessions.js`), so only
 * `@mtcute/core` (MTProto) and `@fuman/node` (TCP) are dependencies. AES-IGE is built from AES-ECB here
 * instead of loading mtcute's WebAssembly module: chat traffic is small, and it removes a binary artifact.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2, randomFillSync } from 'node:crypto';
import { deflateSync, gunzipSync, inflateSync } from 'node:zlib';
import { connectTcp } from '@fuman/node';
import { IntermediatePacketCodec } from '@mtcute/core';
import { factorizePQSync } from '@mtcute/core/utils.js';

const BLOCK = 16;

const xorInto = (target, a, b) => {
  for (let i = 0; i < BLOCK; i++) target[i] = a[i] ^ b[i];
  return target;
};

/**
 * AES in Infinite Garble Extension mode (MTProto 2.0's message cipher).
 * `iv` is 32 bytes: the first half seeds the previous ciphertext, the second the previous plaintext.
 * Data must be a whole number of 16-byte blocks; MTProto pads before encrypting.
 */
export function aesIge(key, iv, data, encrypt) {
  if (data.length % BLOCK !== 0) throw new Error('AES-IGE input must be a multiple of 16 bytes');
  const algorithm = `aes-${key.length * 8}-ecb`;
  const cipher = encrypt ? createCipheriv(algorithm, key, null) : createDecipheriv(algorithm, key, null);
  cipher.setAutoPadding(false);
  const out = Buffer.alloc(data.length);
  // Encrypt chains on (prev ciphertext, prev plaintext); decrypt on the mirror pair.
  let chainIn = Buffer.from(iv.subarray(encrypt ? 0 : BLOCK, encrypt ? BLOCK : 2 * BLOCK));
  let chainOut = Buffer.from(iv.subarray(encrypt ? BLOCK : 0, encrypt ? 2 * BLOCK : BLOCK));
  const scratch = Buffer.alloc(BLOCK);
  for (let offset = 0; offset < data.length; offset += BLOCK) {
    const block = Buffer.from(data.subarray(offset, offset + BLOCK));
    const transformed = cipher.update(xorInto(scratch, block, chainIn));
    const result = xorInto(out.subarray(offset, offset + BLOCK), transformed, chainOut);
    chainIn = Buffer.from(result);
    chainOut = block;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

const toU8 = (buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length);

/** An mtcute `ICryptoProvider` on `node:crypto` and `node:zlib`. */
export function createNodeCryptoProvider() {
  const provider = {
    sha1: data => toU8(createHash('sha1').update(data).digest()),
    sha256: data => toU8(createHash('sha256').update(data).digest()),
    hmacSha256: (data, key) => toU8(createHmac('sha256', key).update(data).digest()),
    pbkdf2: (password, salt, iterations, keylen = 64, algo = 'sha512') => new Promise((resolve, reject) => {
      pbkdf2(password, salt, iterations, keylen, algo, (error, derived) => (error ? reject(error) : resolve(toU8(derived))));
    }),
    createAesCtr: (key, iv) => {
      const cipher = createCipheriv(`aes-${key.length * 8}-ctr`, key, iv);
      return { process: data => toU8(cipher.update(data)) };
    },
    createAesIge: (key, iv) => ({
      encrypt: data => aesIge(key, iv, data, true),
      decrypt: data => aesIge(key, iv, data, false),
    }),
    gzip: (data, maxSize) => {
      try {
        return toU8(deflateSync(data, { maxOutputLength: maxSize }));
      } catch (error) {
        // mtcute sends the payload uncompressed when compression would not help.
        if (error.code === 'ERR_BUFFER_TOO_LARGE') return null;
        throw error;
      }
    },
    gunzip: data => toU8(gunzipSync(data)),
    inflate: (data, maxSize) => toU8(inflateSync(data, { maxOutputLength: maxSize })),
    randomFill: buf => { randomFillSync(buf); },
    randomBytes: size => {
      const buf = new Uint8Array(size);
      randomFillSync(buf);
      return buf;
    },
  };
  provider.factorizePQ = pq => factorizePQSync(provider, pq);
  return provider;
}

/** Plain TCP to Telegram's data centres with the intermediate packet framing. */
export function createTcpTransport() {
  return {
    connect: async (dc, abortSignal) => {
      const conn = await connectTcp({ address: dc.ipAddress, port: dc.port }, abortSignal);
      conn.setNoDelay(true);
      conn.setKeepAlive(true);
      return conn;
    },
    packetCodec: () => new IntermediatePacketCodec(),
  };
}

// mtcute log levels: 1 error, 2 warn. Only errors surface, as one line without arguments, because
// arguments can carry message payloads or peer data.
const MTCUTE_ERROR_LEVEL = 1;

// mtcute retries a lost connection on its own and logs each attempt; one line per tag a minute is enough.
const LOG_REPEAT_MS = 60_000;

/** The mtcute platform: device name, exit hook and a rate-limited one-line error logger tagged with the account label. */
export function createNodePlatform(label, now = Date.now) {
  const lastLogged = new Map();
  return {
    getDeviceModel: () => 'PortOS',
    getDefaultLogLevel: () => MTCUTE_ERROR_LEVEL,
    log: (_color, level, tag, fmt) => {
      if (level > MTCUTE_ERROR_LEVEL) return;
      const at = now();
      if (at - (lastLogged.get(tag) ?? -Infinity) < LOG_REPEAT_MS) return;
      lastLogged.set(tag, at);
      console.log(`⚠️ Telegram bridge ${label} [${tag}]: ${String(fmt).split('\n')[0].slice(0, 200)}`);
    },
    beforeExit: () => () => {},
  };
}
