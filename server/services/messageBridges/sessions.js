/**
 * Encrypted per-account session store for PortOS-owned messaging bridges (one file per Messages account).
 *
 * Storage: `file-primary` (`data/messages/sessions/<account-id>.enc`) — machine-local login material for a
 * chat network (for example an exported Telegram session string). AES-256-GCM through `vaultCrypto.js`,
 * file mode 0600 in a 0700 directory. Never federated, never returned by an API, never logged, and excluded
 * from backups (`/messages/sessions/` in `backup/excludes.js`): a backup copy would be a live login, so a
 * restored install re-pairs instead. Deleted with its account.
 */
import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, tryReadFileStrict, unlinkGuarded, UUID_RE } from '../../lib/fileUtils.js';
import { isPlainObject } from '../../lib/objects.js';

export const BRIDGE_SESSIONS_DIR = join(PATHS.messages, 'sessions');

// Loaded on first use so boot and the account routes do not pull the vault key module until a bridge runs.
const vault = () => import('../../lib/vaultCrypto.js');

const sessionFile = (accountId) => {
  if (!UUID_RE.test(accountId)) throw new Error('Invalid bridge account id');
  return join(BRIDGE_SESSIONS_DIR, `${accountId}.enc`);
};

/**
 * The stored session object, `null` when the account was never paired, or a thrown error when the file
 * exists but cannot be read or decrypted (an unreadable session is not "unpaired").
 */
export async function readBridgeSession(accountId) {
  const { ok, value } = await tryReadFileStrict(sessionFile(accountId));
  if (!ok) throw new Error('Bridge session could not be read');
  if (value == null) return null;
  const { decryptValue } = await vault();
  let parsed;
  try {
    parsed = JSON.parse(decryptValue(value.trim()));
  } catch {
    // Never echo the decrypt or parse error: either can quote session material.
    throw new Error('Bridge session could not be decrypted');
  }
  if (!isPlainObject(parsed)) throw new Error('Bridge session has an unsupported format');
  return parsed;
}

export async function writeBridgeSession(accountId, session) {
  if (!isPlainObject(session)) throw new Error('Bridge session must be an object');
  const file = sessionFile(accountId);
  const { encryptValue, ensureVaultKey } = await vault();
  await ensureVaultKey();
  await ensureDir(BRIDGE_SESSIONS_DIR, { mode: 0o700 });
  await atomicWrite(file, encryptValue(JSON.stringify(session)), { mode: 0o600, dirMode: 0o700 });
}

export async function deleteBridgeSession(accountId) {
  await unlinkGuarded(sessionFile(accountId)).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
}
