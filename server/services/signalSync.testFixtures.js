/**
 * Encrypted Signal database fixtures: the SQLCipher-4 page layout with a raw
 * 32-byte key. Test-only. Production reads Signal through the SQLCipher driver
 * (`signalSnapshot.js`), which also opens what `encryptFixtureDatabase` writes.
 */
import crypto from 'node:crypto';

export const SQLCIPHER_PAGE_SIZE = 4096;
export const SQLCIPHER_SALT_BYTES = 16; // leading file salt, replaces the SQLite magic on page 1
const IV_BYTES = 16;
const HMAC_BYTES = 64; // HMAC-SHA512
export const SQLCIPHER_RESERVE_BYTES = IV_BYTES + HMAC_BYTES;
const HMAC_SALT_MASK = 0x3a;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/** The HMAC key is 2-round PBKDF2-SHA512 of the raw key over the salt XOR 0x3a. */
export function deriveSqlcipherKeys(rawKeyHex, salt) {
  const encKey = Buffer.from(rawKeyHex, 'hex');
  const hmacSalt = Buffer.from(salt.map((b) => b ^ HMAC_SALT_MASK));
  const hmacKey = crypto.pbkdf2Sync(encKey, hmacSalt, 2, 32, 'sha512');
  return { encKey, hmacKey };
}

/** HMAC-SHA512(hmacKey, ciphertext || IV || 1-based page number as LE uint32). */
function sqlcipherPageHmac(hmacKey, cipherAndIv, pageNo) {
  const pgno = Buffer.alloc(4);
  pgno.writeUInt32LE(pageNo, 0);
  return crypto.createHmac('sha512', hmacKey).update(cipherAndIv).update(pgno).digest();
}

function pageBounds(page) {
  const start = (page - 1) * SQLCIPHER_PAGE_SIZE;
  return {
    start,
    bodyStart: start + (page === 1 ? SQLCIPHER_SALT_BYTES : 0),
    end: start + SQLCIPHER_PAGE_SIZE - SQLCIPHER_RESERVE_BYTES,
  };
}

/** Encrypt a plaintext SQLite buffer that already reserves 80 bytes per page. */
export function encryptFixtureDatabase(plain, rawKeyHex) {
  const salt = Buffer.alloc(SQLCIPHER_SALT_BYTES, 7);
  const { encKey, hmacKey } = deriveSqlcipherKeys(rawKeyHex, salt);
  const out = Buffer.alloc(plain.length);
  for (let page = 1; page <= plain.length / SQLCIPHER_PAGE_SIZE; page += 1) {
    const { start, bodyStart, end } = pageBounds(page);
    const iv = Buffer.alloc(IV_BYTES, page);
    const cipher = crypto.createCipheriv('aes-256-cbc', encKey, iv);
    cipher.setAutoPadding(false);
    const ciphertext = Buffer.concat([cipher.update(plain.subarray(bodyStart, end)), cipher.final()]);
    if (page === 1) salt.copy(out, start);
    ciphertext.copy(out, bodyStart);
    iv.copy(out, end);
    sqlcipherPageHmac(hmacKey, Buffer.concat([ciphertext, iv]), page).copy(out, end + IV_BYTES);
  }
  return out;
}

/**
 * Decrypt a fixture WITHOUT checking any page HMAC, so a test can show that a
 * damaged file is still readable SQLite and only authentication rejects it.
 */
export function decryptFixtureUnverified(encrypted, rawKeyHex) {
  const { encKey } = deriveSqlcipherKeys(rawKeyHex, encrypted.subarray(0, SQLCIPHER_SALT_BYTES));
  const out = Buffer.alloc(encrypted.length);
  for (let page = 1; page <= encrypted.length / SQLCIPHER_PAGE_SIZE; page += 1) {
    const { start, bodyStart, end } = pageBounds(page);
    const decipher = crypto.createDecipheriv('aes-256-cbc', encKey, encrypted.subarray(end, end + IV_BYTES));
    decipher.setAutoPadding(false);
    Buffer.concat([decipher.update(encrypted.subarray(bodyStart, end)), decipher.final()]).copy(out, bodyStart);
    if (page === 1) SQLITE_HEADER.copy(out, start);
  }
  return out;
}
