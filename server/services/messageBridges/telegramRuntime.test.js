import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { aesIge, createNodeCryptoProvider } from './telegramRuntime.js';

const hex = value => Buffer.from(value, 'hex');

describe('telegramRuntime', () => {
  it('matches the published AES-IGE test vector and round-trips', () => {
    // OpenSSL igetest vector 1 (AES-128): key 00..0f, IV 00..1f, 32 zero bytes.
    const key = hex('000102030405060708090a0b0c0d0e0f');
    const iv = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    const encrypted = aesIge(key, iv, new Uint8Array(32), true);
    expect(Buffer.from(encrypted).toString('hex')).toBe('1a8519a6557be652e9da8e43da4ef4453cf456b4ca488aa383c79c98b34797cb');
    expect(Buffer.from(aesIge(key, iv, encrypted, false)).equals(Buffer.alloc(32))).toBe(true);

    const key256 = randomBytes(32);
    const iv256 = randomBytes(32);
    const data = randomBytes(160);
    const provider = createNodeCryptoProvider().createAesIge(key256, iv256);
    expect(Buffer.from(provider.decrypt(provider.encrypt(data))).equals(data)).toBe(true);
    expect(() => aesIge(key256, iv256, new Uint8Array(15), true)).toThrow(/multiple of 16/);
  });

  it('uses gzip framing and round-trips within the output limit', () => {
    const provider = createNodeCryptoProvider();
    const payload = new TextEncoder().encode('Telegram payload '.repeat(64));
    const compressed = provider.gzip(payload, 2048);

    expect(compressed).not.toBeNull();
    expect(Array.from(compressed.slice(0, 2))).toEqual([0x1f, 0x8b]);
    expect(Buffer.from(provider.gunzip(compressed)).equals(Buffer.from(payload))).toBe(true);
    expect(provider.gzip(payload, 10)).toBeNull();
  });

  it('delegates the SDK challenge operation with the active crypto provider', async () => {
    const challenge = hex('01020304');
    const result = [hex('01'), hex('02')];
    let input;
    const provider = createNodeCryptoProvider((...args) => {
      input = args;
      return result;
    });
    expect(await provider.factorizePQ(challenge)).toBe(result);
    expect(input).toEqual([provider, challenge]);
  });
});
