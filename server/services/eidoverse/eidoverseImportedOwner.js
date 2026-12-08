/** Find imported, account-less identities named like the human that PortOS's first typed-name join would shadow. */
// The managed runtime's identity directory (`<worlds root>/.directory.json`,
// 0600, owned by this OS user) is read once, read-only, and only for the facts
// below: whether the human's typed-name account already wears an identity, and
// which imported identities (a name from a translated v1 log, no account yet)
// fold to the human's name. PortOS never writes it; binding one of those
// identities is the runtime's own operator repair. Account strings stay in
// memory and are never logged or returned.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Current name first: the runtime renames the old one on its next boot
// (eidoverse-worlds/server/keyfiles.ts keyFileIn).
const DIRECTORY_FILES = ['.directory.json', '.v4-directory.json'];
// eidoverse-worlds/server/limits.ts ID_LEN, the cap applied to a typed account.
const ID_LEN = 64;
const MARKUP = { '<': '\u2039', '>': '\u203A', '"': '\u2033' };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Eidoverse's display-name fold (eidoverse-worlds/server/directory.ts foldName): one claim per folded name. */
export const foldEidoverseName = (name) => String(name).normalize('NFKD')
  .replace(/(?<=\p{Script=Latin}\p{M}*)\p{M}/gu, '').normalize('NFKC').toLowerCase()
  .replace(/[\p{Cf}\p{Z}\p{P}\p{S}_]/gu, '');

/** The account a TRUST_NAMES join sending `account: name` wears (eidoverse-worlds/server/server.ts). */
export const typedNameAccount = (name) => `local:${String(name).trim().slice(0, ID_LEN)
  .replace(/[<>"]/g, (ch) => MARKUP[ch]).toLowerCase()}`;

async function readDirectory(root) {
  for (const file of DIRECTORY_FILES) {
    const content = await readFile(join(root, file), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (content === null) continue;
    let parsed;
    // A SyntaxError quotes the input, and this file holds account strings.
    try { parsed = JSON.parse(content); } catch { parsed = null; }
    if (!record(parsed?.ids)) throw new Error('The Eidoverse identity directory has an unknown shape');
    return parsed.ids;
  }
  return {};
}

/**
 * `worn` and `wornId` when the human's typed-name account already has an
 * unscoped identity. `candidates` are still the imported identities with no
 * account whose folded name matches the human's, for `world` or server-wide,
 * including when one is already worn: that is the shadowed install reclaim
 * has to see. No directory yet means nobody was imported. The account string
 * is not returned.
 */
export async function findImportedNamesake(root, world, name) {
  const ids = await readDirectory(root);
  const account = typedNameAccount(name);
  const entries = Object.entries(ids).filter(([, entry]) => record(entry) && Array.isArray(entry.subs));
  // A world-scoped entry is indexed under `<account>|<world>`, which a join's
  // server-wide lookup never finds, so only an unscoped one is worn.
  const wornId = entries.find(([, entry]) => !entry.world && entry.subs.includes(account))?.[0] ?? null;
  const folded = foldEidoverseName(name);
  const candidates = entries
    .filter(([, entry]) => entry.kind === 'imported' && entry.subs.length === 0 && typeof entry.name === 'string'
      && (!entry.world || entry.world === world) && foldEidoverseName(entry.name) === folded)
    .map(([id, entry]) => ({ id, name: entry.name }));
  return { worn: wornId !== null, wornId, candidates };
}
