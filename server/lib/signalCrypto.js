/**
 * Signal Desktop key handling (#2154) — pure, dependency-free helpers built on
 * `node:crypto`. Buffers in, Buffers/objects out, so they are unit-tested with
 * no real Signal install.
 *
 * The database itself is read by the SQLCipher driver in
 * `services/signalSnapshot.js`; what lives here is the key in front of it.
 *
 * Signal ≥6.2 no longer stores the DB key in plaintext; `config.json` carries an
 * `encryptedKey` wrapped by Electron `safeStorage`, which on macOS is Chromium's
 * `OSCrypt` scheme: AES-128-CBC with a key =
 * PBKDF2-SHA1(keychainPassword, "saltysalt", 1003) and a fixed 16-space IV. The
 * keychain read is a side effect (see services/signalSync.js); the pure
 * AES/PBKDF2 math lives here.
 */
import crypto from 'node:crypto';

/**
 * Return true when `key` is a 64-character hex string — the "raw key" form Signal
 * stores (SQLCipher uses those 32 bytes directly as the AES key, skipping PBKDF2).
 */
export function isRawHexKey(key) {
  return typeof key === 'string' && /^[0-9a-fA-F]{64}$/.test(key.trim());
}

// ---------------------------------------------------------------------------
// Chromium safeStorage (macOS OSCrypt) — decrypt Signal's wrapped `encryptedKey`
// ---------------------------------------------------------------------------

const SAFE_STORAGE_SALT = 'saltysalt';
const SAFE_STORAGE_ITER_MACOS = 1003; // Chromium's macOS PBKDF2 rounds
const SAFE_STORAGE_KEY_BYTES = 16; // AES-128
export const SAFE_STORAGE_IV = Buffer.alloc(16, ' '.charCodeAt(0)); // 16 spaces

/**
 * Derive the AES-128 key Chromium/Electron `safeStorage` uses on macOS from the
 * "Signal Safe Storage" keychain password: PBKDF2-SHA1(password, "saltysalt",
 * 1003, 16).
 */
export function deriveSafeStorageKey(password) {
  const pass = Buffer.isBuffer(password) ? password : Buffer.from(String(password), 'utf8');
  return crypto.pbkdf2Sync(pass, SAFE_STORAGE_SALT, SAFE_STORAGE_ITER_MACOS, SAFE_STORAGE_KEY_BYTES, 'sha1');
}

/**
 * Decrypt an Electron `safeStorage` value (Signal's `config.json.encryptedKey`,
 * stored as hex) given the keychain password. The blob is a 3-byte version tag
 * (`v10`/`v11`) followed by AES-128-CBC ciphertext with a fixed 16-space IV.
 *
 * Returns `{ ok: true, plaintext: Buffer }` (the plaintext is Signal's 64-hex-char
 * DB key) or `{ ok: false, error, reason }` — never throws. `reason`:
 *   - `empty`          — no ciphertext
 *   - `bad-prefix`     — missing the `v1x` version tag
 *   - `decrypt`        — wrong password / bad padding
 */
export function decryptSafeStorageValue(encrypted, password) {
  if (!encrypted || encrypted.length === 0) return { ok: false, error: 'Empty encryptedKey', reason: 'empty' };
  const buf = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
  const prefix = buf.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return { ok: false, error: `Unrecognized safeStorage version prefix "${prefix}"`, reason: 'bad-prefix' };
  }
  const ciphertext = buf.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    return { ok: false, error: 'safeStorage ciphertext is empty or not block-aligned', reason: 'decrypt' };
  }
  const key = deriveSafeStorageKey(password);
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, SAFE_STORAGE_IV);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { ok: true, plaintext };
  } catch (err) {
    return { ok: false, error: `safeStorage decrypt failed (wrong keychain password?): ${err?.message || err}`, reason: 'decrypt' };
  }
}
