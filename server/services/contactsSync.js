/**
 * macOS Contacts ingestion (#2415) — read-only scan of AddressBook SQLite DBs
 * (AddressBook root + Sources/.../AddressBook-v22.abcddb) into a machine-local
 * cache used to resolve phone/email → display name for iMessage and to enrich
 * Tribe phones/emails.
 *
 * Design constraints:
 * - Zero new dependencies. node:sqlite readOnly (same as imessageSync).
 * - Never write Apple's Contacts databases.
 * - Machine-local cache in data/contacts-cache.json (not federated).
 * - LLM-free. Pure normalize + index; Tribe wins over Contacts on resolve.
 */
import { DatabaseSync } from 'node:sqlite';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { expandHome, dataPath, unlinkGuarded, tryReadFile, safeJSONParse, pathExists } from '../lib/fileUtils.js';
import { writeSecureJson } from '../lib/secureAuthStore.js';
import { scrubHomePath } from '../lib/homePath.js';
import { identityFromHandle, normalizeIdentifier, normalizePhone } from '../lib/tribeMatch.js';
import { fullDiskAccessDetails } from '../lib/fullDiskAccess.js';
import { createMutex } from '../lib/asyncMutex.js';

const DEFAULT_AB_ROOT = '~/Library/Application Support/AddressBook';
const CACHE_FILE = 'contacts-cache.json';
const STATE_FILE = 'contacts-sync-state.json';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Build a human display name from contact name parts + organization.
 * Prefers "First Last" / nickname; falls back to organization (companies).
 */
export function contactDisplayName({
  firstName, lastName, middleName, nickname, organization, name,
} = {}) {
  const nick = String(nickname || '').trim();
  const first = String(firstName || '').trim();
  const middle = String(middleName || '').trim();
  const last = String(lastName || '').trim();
  const org = String(organization || '').trim();
  const full = String(name || '').trim();

  const parts = [first, middle, last].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (parts) return parts;
  if (nick) return nick;
  if (full) return full;
  if (org) return org;
  return '';
}

/**
 * Normalize a raw AddressBook row-group into a contact record, or null when
 * there is nothing usable (no name and no phones/emails).
 */
export function normalizeContactRecord(raw) {
  if (!raw) return null;
  const phones = [...new Set(
    (raw.phones || []).map((p) => normalizePhone(p)).filter(Boolean),
  )];
  const emails = [...new Set(
    (raw.emails || []).map((e) => normalizeIdentifier(e)).filter(Boolean),
  )];
  const displayName = contactDisplayName(raw);
  if (!displayName && phones.length === 0 && emails.length === 0) return null;
  const id = String(raw.id || raw.uniqueId || `${displayName}|${phones[0] || ''}|${emails[0] || ''}`);
  return {
    id,
    uniqueId: raw.uniqueId || id,
    displayName: displayName || phones[0] || emails[0] || 'Contact',
    firstName: String(raw.firstName || '').trim() || null,
    lastName: String(raw.lastName || '').trim() || null,
    organization: String(raw.organization || '').trim() || null,
    nickname: String(raw.nickname || '').trim() || null,
    phones,
    emails,
  };
}

const nameKey = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
const nameSet = (c) => new Set([c.firstName, c.lastName].map(nameKey).filter(Boolean));
const hasOwnName = (c) => Boolean(c.firstName || c.lastName || c.nickname || c.organization);

/**
 * True when two records sharing a phone/email look like one person: either has
 * no name of its own, or one first/last-name set contains the other
 * ("Jane" vs "Jane Doe"). Cards with no first/last name on either side match
 * on an equal nickname or organization.
 */
function sameContactPerson(a, b) {
  if (!hasOwnName(a) || !hasOwnName(b)) return true;
  const sa = nameSet(a);
  const sb = nameSet(b);
  if (!sa.size && !sb.size) {
    return ['nickname', 'organization'].some((f) => nameKey(a[f]) && nameKey(a[f]) === nameKey(b[f]));
  }
  if (!sa.size || !sb.size) return false;
  const [small, big] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  return [...small].every((n) => big.has(n));
}

/**
 * Merge contacts from multiple AddressBook sources. The same uniqueId always
 * collapses. A shared phone/email collapses only when the names are compatible
 * (see sameContactPerson), because households and offices share numbers across
 * different people. Prefers the record with more fields.
 */
export function mergeContacts(lists = []) {
  const byKey = new Map();
  const score = (c) => (c.phones?.length || 0) + (c.emails?.length || 0) + (c.organization ? 1 : 0)
    + (c.firstName ? 1 : 0) + (c.lastName ? 1 : 0);

  for (const list of lists) {
    for (const raw of list || []) {
      const c = normalizeContactRecord(raw);
      if (!c) continue;
      // Prefer uniqueId; also index under each phone/email for dedupe across sources.
      const keys = new Set([`id:${c.uniqueId}`]);
      for (const p of c.phones) keys.add(`p:${p}`);
      for (const e of c.emails) keys.add(`e:${e}`);

      let existing = null;
      for (const k of keys) {
        const hit = byKey.get(k);
        if (hit && (k.startsWith('id:') || sameContactPerson(hit, c))) {
          existing = hit;
          break;
        }
      }
      if (!existing) {
        // First claim wins: a key shared with a different person stays with them.
        for (const k of keys) if (!byKey.has(k)) byKey.set(k, c);
        continue;
      }
      // Merge phones/emails into the richer record.
      const merged = {
        ...existing,
        phones: [...new Set([...(existing.phones || []), ...(c.phones || [])])],
        emails: [...new Set([...(existing.emails || []), ...(c.emails || [])])],
        organization: existing.organization || c.organization,
        firstName: existing.firstName || c.firstName,
        lastName: existing.lastName || c.lastName,
        nickname: existing.nickname || c.nickname,
        displayName: score(c) > score(existing) ? c.displayName : existing.displayName,
      };
      // Re-point all keys for both records at the merged one.
      const allKeys = new Set([...keys]);
      for (const p of merged.phones) allKeys.add(`p:${p}`);
      for (const e of merged.emails) allKeys.add(`e:${e}`);
      allKeys.add(`id:${merged.uniqueId}`);
      for (const k of allKeys) {
        const owner = byKey.get(k);
        if (!owner || owner === existing) byKey.set(k, merged);
      }
    }
  }

  // De-dupe by uniqueId for the returned array.
  const seen = new Set();
  const out = [];
  for (const c of byKey.values()) {
    if (seen.has(c.uniqueId)) continue;
    seen.add(c.uniqueId);
    out.push(c);
  }
  out.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return out;
}

/**
 * Build lookup maps from a contact list: byPhone, byEmail.
 * First claim wins (stable after sort).
 */
export function buildContactIndex(contacts = []) {
  const byPhone = new Map();
  const byEmail = new Map();
  for (const c of contacts) {
    for (const p of c.phones || []) {
      if (p && !byPhone.has(p)) byPhone.set(p, c);
    }
    for (const e of c.emails || []) {
      if (e && !byEmail.has(e)) byEmail.set(e, c);
    }
  }
  return { byPhone, byEmail };
}

/**
 * Resolve a raw handle (phone or email) against a contacts index.
 * Returns `{ displayName, organization, contactId, source: 'contacts' }` or null.
 */
export function resolveHandleAgainstContacts(handle, contactIndex) {
  if (!handle || !contactIndex) return null;
  const id = identityFromHandle(handle);
  if (id.phone && contactIndex.byPhone.has(id.phone)) {
    const c = contactIndex.byPhone.get(id.phone);
    return {
      displayName: c.displayName,
      organization: c.organization || null,
      contactId: c.id,
      source: 'contacts',
    };
  }
  if (id.email && contactIndex.byEmail.has(id.email)) {
    const c = contactIndex.byEmail.get(id.email);
    return {
      displayName: c.displayName,
      organization: c.organization || null,
      contactId: c.id,
      source: 'contacts',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Filesystem: discover AddressBook DBs
// ---------------------------------------------------------------------------

export function addressBookRoot() {
  return expandHome(process.env.CONTACTS_AB_ROOT || DEFAULT_AB_ROOT);
}

/**
 * List every AddressBook-v22.abcddb under the root (root + Sources/*).
 * Pure-ish: uses readdir/stat only.
 */
export async function discoverAddressBookPaths(root = addressBookRoot()) {
  const paths = [];
  const rootDb = join(root, 'AddressBook-v22.abcddb');
  if (await pathExists(rootDb)) paths.push(rootDb);
  const sourcesDir = join(root, 'Sources');
  let entries = [];
  try {
    entries = await readdir(sourcesDir, { withFileTypes: true });
  } catch {
    return paths;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const db = join(sourcesDir, ent.name, 'AddressBook-v22.abcddb');
    if (await pathExists(db)) paths.push(db);
  }
  return paths;
}

// ---------------------------------------------------------------------------
// SQLite read (try/catch sanctioned — outside Express request lifecycle)
// ---------------------------------------------------------------------------

function isPermissionError(err) {
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return true;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('unable to open')
    || msg.includes('not authorized')
    || msg.includes('operation not permitted');
}

/**
 * Read one AddressBook DB into raw contact groups (pre-normalize).
 * Groups phones/emails by owner Z_PK.
 */
export function readAddressBookDb(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    return { ok: false, path: dbPath, error: err?.message || String(err), permission: isPermissionError(err), contacts: [] };
  }
  try {
    // Presence check — older/empty DBs may lack phone tables.
    const tables = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ZABCDRECORD','ZABCDPHONENUMBER','ZABCDEMAILADDRESS')`,
    ).all().map((r) => r.name);
    if (!tables.includes('ZABCDRECORD')) {
      return { ok: true, path: dbPath, contacts: [], empty: true };
    }

    const records = db.prepare(
      `SELECT Z_PK AS pk, ZUNIQUEID AS unique_id,
              ZFIRSTNAME AS first_name, ZLASTNAME AS last_name,
              ZMIDDLENAME AS middle_name, ZNICKNAME AS nickname,
              ZORGANIZATION AS organization, ZNAME AS name
         FROM ZABCDRECORD`,
    ).all();

    const phonesByOwner = new Map();
    if (tables.includes('ZABCDPHONENUMBER')) {
      const phoneRows = db.prepare(
        `SELECT ZOWNER AS owner, ZFULLNUMBER AS full_number FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL AND ZFULLNUMBER <> ''`,
      ).all();
      for (const r of phoneRows) {
        const list = phonesByOwner.get(r.owner) || [];
        list.push(String(r.full_number));
        phonesByOwner.set(r.owner, list);
      }
    }

    const emailsByOwner = new Map();
    if (tables.includes('ZABCDEMAILADDRESS')) {
      const emailRows = db.prepare(
        `SELECT ZOWNER AS owner, ZADDRESS AS address FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL AND ZADDRESS <> ''`,
      ).all();
      for (const r of emailRows) {
        const list = emailsByOwner.get(r.owner) || [];
        list.push(String(r.address));
        emailsByOwner.set(r.owner, list);
      }
    }

    const contacts = [];
    for (const r of records) {
      const phones = phonesByOwner.get(r.pk) || [];
      const emails = emailsByOwner.get(r.pk) || [];
      // Skip group-ish rows with no contact data (many ZABCDRECORD rows are groups/meta).
      if (!r.first_name && !r.last_name && !r.organization && !r.nickname && !r.name
        && phones.length === 0 && emails.length === 0) {
        continue;
      }
      contacts.push({
        id: r.unique_id || `ab:${scrubHomePath(dbPath)}:${r.pk}`,
        uniqueId: r.unique_id || `ab:${r.pk}`,
        firstName: r.first_name,
        lastName: r.last_name,
        middleName: r.middle_name,
        nickname: r.nickname,
        organization: r.organization,
        name: r.name,
        phones,
        emails,
      });
    }
    return { ok: true, path: dbPath, contacts };
  } catch (err) {
    return { ok: false, path: dbPath, error: err?.message || String(err), permission: isPermissionError(err), contacts: [] };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// ---------------------------------------------------------------------------
// Cache + state
// ---------------------------------------------------------------------------

function cachePath() {
  return dataPath(CACHE_FILE);
}

function statePath() {
  return dataPath(STATE_FILE);
}

export async function readContactCache() {
  const raw = await tryReadFile(cachePath());
  const parsed = raw ? safeJSONParse(raw, null, { allowArray: false }) : null;
  const contacts = Array.isArray(parsed?.contacts) ? parsed.contacts : [];
  return {
    contacts,
    syncedAt: parsed?.syncedAt || null,
    sourceCount: parsed?.sourceCount || 0,
  };
}

async function writeContactCache(contacts, meta = {}) {
  const payload = {
    contacts,
    syncedAt: new Date().toISOString(),
    sourceCount: meta.sourceCount || 0,
    contactCount: contacts.length,
  };
  await writeSecureJson(cachePath(), JSON.stringify(payload));
  return payload;
}

async function removeIfExists(filePath) {
  try {
    await unlinkGuarded(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

// A clear that lands mid-sync must not be undone by the sync's later cache write
// (or wipe what it just wrote), so the two take turns; the clear applies after.
const withCacheLock = createMutex();

/**
 * Remove cached contacts and reset sync state idempotently.
 */
export function clearContactCache() {
  return withCacheLock(doClearContactCache);
}

async function doClearContactCache() {
  const [cacheRemoved, stateRemoved] = await Promise.all([
    removeIfExists(cachePath()),
    removeIfExists(statePath()),
  ]);
  if (cacheRemoved || stateRemoved) {
    console.log('🧹 Cleared macOS Contacts cache and sync state');
  }
  return { ok: true, cleared: true, cacheRemoved, stateRemoved };
}

export async function readSyncState() {
  const raw = await tryReadFile(statePath());
  const parsed = raw ? safeJSONParse(raw, null, { allowArray: false }) : null;
  return {
    lastRunAt: parsed?.lastRunAt ? scrubHomePath(parsed.lastRunAt) : null,
    lastResult: parsed?.lastResult ? scrubSyncValue(parsed.lastResult) : null,
  };
}

function scrubSyncValue(value) {
  if (typeof value === 'string') return scrubHomePath(value);
  if (Array.isArray(value)) return value.map(scrubSyncValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubSyncValue(entry)]));
  }
  return value;
}

async function writeSyncState(state) {
  await writeSecureJson(statePath(), JSON.stringify(scrubSyncValue(state), null, 2));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Discover and read every AddressBook SQLite database once, probing the largest
 * source first for a clear Full Disk Access signal. Shared by `checkSetup` and
 * `doRunSync` so a full sync never opens and parses the same SQLite files twice
 * (or three times for the largest source) synchronously on the event loop.
 */
async function scanAddressBookSources() {
  const root = addressBookRoot();
  let paths = [];
  try {
    paths = await discoverAddressBookPaths(root);
  } catch (err) {
    const fullDiskAccessRequired = isPermissionError(err);
    return scrubSyncValue({
      ok: false,
      root,
      error: err?.message || 'Failed to scan AddressBook directory',
      fullDiskAccessRequired,
      ...(fullDiskAccessRequired
        ? await fullDiskAccessDetails()
        : { remediation: `Could not scan ${root}: ${err?.message || 'unknown error'}` }),
    });
  }
  if (paths.length === 0) {
    return scrubSyncValue({
      ok: false,
      root,
      paths: [],
      error: 'No AddressBook-v22.abcddb found',
      remediation: `No Contacts databases under ${root}. Open the macOS Contacts app at least once, or check CONTACTS_AB_ROOT.`,
    });
  }
  // Probe the largest source for a real permission signal.
  let best = { path: paths[0], n: 0 };
  for (const p of paths) {
    try {
      const n = (await stat(p)).size || 0;
      if (n > best.n) best = { path: p, n };
    } catch { /* skip */ }
  }
  const probe = readAddressBookDb(best.path);
  if (!probe.ok) {
    return scrubSyncValue({
      ok: false,
      root,
      paths,
      error: probe.error,
      fullDiskAccessRequired: probe.permission,
      ...(probe.permission ? await fullDiskAccessDetails() : { remediation: probe.error }),
    });
  }
  const lists = [];
  const errors = [];
  let totalRaw = 0;
  for (const p of paths) {
    const r = p === best.path ? probe : readAddressBookDb(p);
    if (r.ok) {
      lists.push(r.contacts);
      totalRaw += r.contacts.length;
    } else {
      errors.push({ path: p, error: r.error });
    }
  }
  return {
    ok: true,
    root,
    paths,
    sourceCount: lists.length,
    rawContactRows: totalRaw,
    lists,
    errors,
  };
}

/**
 * Setup check — discover DBs and attempt a read of the first one. Never throws.
 */
export async function checkSetup() {
  const scan = await scanAddressBookSources();
  if (!scan.ok) return scrubSyncValue(scan);
  return scrubSyncValue({
    ok: true,
    root: scan.root,
    paths: scan.paths,
    sourceCount: scan.sourceCount,
    rawContactRows: scan.rawContactRows,
  });
}

/**
 * Full sync: read all AddressBook sources, merge, write cache.
 */
let syncInFlight = null;
export async function runSync() {
  if (syncInFlight) return syncInFlight;
  syncInFlight = withCacheLock(doRunSync).then(scrubSyncValue).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

async function doRunSync() {
  const scan = await scanAddressBookSources();
  if (!scan.ok) {
    const result = {
      ok: false,
      error: scan.error,
      fullDiskAccessRequired: scan.fullDiskAccessRequired,
      remediation: scan.remediation,
    };
    await writeSyncState({ lastRunAt: new Date().toISOString(), lastResult: result });
    return result;
  }

  const { lists, errors } = scan;
  const contacts = mergeContacts(lists);
  const cache = await writeContactCache(contacts, { sourceCount: lists.length });
  const result = {
    ok: true,
    contactCount: contacts.length,
    sourceCount: lists.length,
    phoneKeys: contacts.reduce((n, c) => n + (c.phones?.length || 0), 0),
    emailKeys: contacts.reduce((n, c) => n + (c.emails?.length || 0), 0),
    errors: errors.length ? errors : undefined,
    syncedAt: cache.syncedAt,
  };
  await writeSyncState({ lastRunAt: new Date().toISOString(), lastResult: result });
  console.log(`📇 Contacts sync: ${result.contactCount} contact(s) from ${result.sourceCount} source(s)`);
  return result;
}

// Reads only machine-local cache and state files. Never calls checkSetup(): that
// opens every AddressBook database and can spawn `ps` probes (#18279).
export async function getStatus() {
  const [cache, state] = await Promise.all([readContactCache(), readSyncState()]);
  return {
    cache: {
      contactCount: cache.contacts.length,
      syncedAt: cache.syncedAt,
      sourceCount: cache.sourceCount,
    },
    state,
  };
}

/**
 * Load contacts + build index. Cached in-process for the duration of a request
 * batch via the returned object (caller holds it).
 */
export async function loadContactIndex() {
  const { contacts, syncedAt } = await readContactCache();
  return {
    contacts,
    syncedAt,
    index: buildContactIndex(contacts),
  };
}
