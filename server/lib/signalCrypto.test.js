import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  isRawHexKey,
  deriveSafeStorageKey,
  decryptSafeStorageValue,
  SAFE_STORAGE_IV,
} from './signalCrypto.js';

// ---------------------------------------------------------------------------
// Known-answer vector (KAT)
//
// Chromium's macOS OSCrypt/safeStorage is a format PortOS does NOT own, so
// "correct" means "matches what Signal Desktop actually wrote", not "round-trips
// against itself". The value was produced by an INDEPENDENT tool (command quoted
// below) and cross-checked against `openssl kdf ... PBKDF2`. Never regenerate it
// with deriveSafeStorageKey: a wrong constant would then pass anyway.
// ---------------------------------------------------------------------------

const KAT_KEYCHAIN_PASSWORD = 'a-random-keychain-password';

// python3 -c "import hashlib; print(hashlib.pbkdf2_hmac('sha1', b'a-random-keychain-password', b'saltysalt', 1003, 16).hex())"
const KAT_SAFE_STORAGE_KEY = '5f7c922c2a8d144bfd90534c281820ee';

describe('signalCrypto — raw key check', () => {
  it('detects a 64-hex-char raw key', () => {
    expect(isRawHexKey('a'.repeat(64))).toBe(true);
    expect(isRawHexKey('A0'.repeat(32))).toBe(true);
    expect(isRawHexKey('xyz')).toBe(false);
    expect(isRawHexKey('a'.repeat(63))).toBe(false);
    expect(isRawHexKey(null)).toBe(false);
  });
});

describe('signalCrypto — Chromium safeStorage decryption', () => {
  const password = KAT_KEYCHAIN_PASSWORD;

  function encryptSafeStorage(plaintextStr, prefix = 'v10') {
    const key = deriveSafeStorageKey(password);
    const cipher = crypto.createCipheriv('aes-128-cbc', key, SAFE_STORAGE_IV);
    const body = Buffer.concat([cipher.update(Buffer.from(plaintextStr, 'utf8')), cipher.final()]);
    return Buffer.concat([Buffer.from(prefix, 'latin1'), body]);
  }

  it('recovers the wrapped DB key string (v10)', () => {
    const dbKey = crypto.randomBytes(32).toString('hex');
    const blob = encryptSafeStorage(dbKey);
    const result = decryptSafeStorageValue(blob, password);
    expect(result.ok).toBe(true);
    expect(result.plaintext.toString('utf8')).toBe(dbKey);
  });

  it('recovers a v11-prefixed value too', () => {
    const blob = encryptSafeStorage('hello-signal', 'v11');
    const result = decryptSafeStorageValue(blob, password);
    expect(result.ok).toBe(true);
    expect(result.plaintext.toString('utf8')).toBe('hello-signal');
  });

  it('fails cleanly on a missing version prefix', () => {
    const result = decryptSafeStorageValue(Buffer.from('nope-not-versioned-aaaa'), password);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('bad-prefix');
  });

  it('fails cleanly (reason=decrypt) on the wrong password — never throws', () => {
    const blob = encryptSafeStorage('secret');
    const result = decryptSafeStorageValue(blob, 'wrong-password');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('decrypt');
  });

  it('reports an empty value', () => {
    expect(decryptSafeStorageValue(Buffer.alloc(0), password).reason).toBe('empty');
  });

  it('derives the Chromium safeStorage key (known-answer vector)', () => {
    // Pins the salt, the 1003 iterations, the SHA-1 digest and the 16-byte
    // AES-128 key length — all invisible to a round-trip test.
    expect(deriveSafeStorageKey(KAT_KEYCHAIN_PASSWORD).toString('hex')).toBe(KAT_SAFE_STORAGE_KEY);
  });
});
