/**
 * Privacy Vault — encrypted-at-rest PII records (issue #2140, epic #2138).
 *
 * Storage: `db-primary` — machine-local, never federated: the pull path carries no peer
 * identity, plaintext `masked_value` would leak a fingerprint, and a shared key widens the
 * blast radius to every peer.
 *
 * One row per identity fact in
 * `privacy_vault_records` (dedicated columns — the records are relational and
 * queried by type), consent audit rows in `privacy_consents`. Machine-local:
 * NO federation, NO tombstones. This is a product GUARANTEE, not a deferred
 * feature — the vault's contents have never traversed a network from PortOS.
 * See ADR docs/decisions/2026-08-08-privacy-records-machine-local.md (#2148);
 * a second machine gets the vault via backup restore + a manual key copy.
 *
 * Encryption contract:
 * - plaintext is NEVER stored — every write computes `value_enc` (AES-256-GCM
 *   via lib/vaultCrypto.js) + a per-type `masked_value` for list/read display.
 * - plaintext is NEVER logged — log ids/types only, single-line emoji style.
 * - ordinary reads return masked values; `revealValue(id)` explicitly returns plaintext.
 *
 * The first vault record creation writes an explicit consent row (scope
 * `pii_vault`) — the audit trail the later broker opt-out engine builds on.
 *
 * Website logins (`website_login`, #17397) share this table but are managed by
 * services/privacy/privacyWebsiteLogins.js: their payload is an encrypted JSON
 * credential, so the generic list hides them and the generic update and reveal
 * refuse them. No endpoint ever returns a login's decrypted password or seed.
 */

import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  encryptValue, decryptValue, ensureVaultKey, isVaultKeyConfigured, maskValue,
} from '../../lib/vaultCrypto.js';
import {
  PRIVACY_SENSITIVE_TYPES, PRIVACY_SCAN_DEFAULT_TYPES, PRIVACY_SELF_SUBJECT_ID, PRIVACY_WEBSITE_LOGIN_TYPE,
} from '../../lib/privacyConstants.js';
import { resolveSubjectId, assertSubject, recordConsent } from './privacySubjects.js';

// Re-exported so the pre-#3658 deep import `privacyVault.recordConsent` keeps
// working; the consent trail itself now lives with the subjects that own it.
export { recordConsent };

// Everything EXCEPT value_enc — list/read responses never carry ciphertext.
// DATE columns come back via to_char as plain 'YYYY-MM-DD' strings: node-postgres
// otherwise parses DATE into a local-midnight JS Date, and re-serializing that
// through toISOString() shifts the date back a day in UTC+N timezones.
const RECORD_COLUMNS = `id, subject_id, type, label, masked_value, status,
  to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
  to_char(valid_to, 'YYYY-MM-DD') AS valid_to,
  share_with_twin, use_for_scans, notes, created_at, updated_at`;

function rowToRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    subjectId: row.subject_id,
    type: row.type,
    label: row.label,
    maskedValue: row.masked_value,
    status: row.status,
    validFrom: row.valid_from ?? null,
    validTo: row.valid_to ?? null,
    shareWithTwin: row.share_with_twin,
    useForScans: row.use_for_scans,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Effective use_for_scans for a record: sensitive types are HARD false (the
 * schema already rejects an explicit true; this re-enforces it), otherwise the
 * caller's explicit choice wins, otherwise the per-type default (true for
 * legal_name/email/phone/address).
 */
export function resolveUseForScans(type, requested) {
  if (PRIVACY_SENSITIVE_TYPES.includes(type)) return false;
  if (typeof requested === 'boolean') return requested;
  return PRIVACY_SCAN_DEFAULT_TYPES.includes(type);
}

/**
 * True when the subject has no local-vault consent row yet, so the caller's
 * first vault write must record one. This grant is LOCAL-ONLY — it never unlocks
 * broker scans or opt-outs, which need their own explicit grants (#8332) — so
 * keying the check on the scope (not "any row") keeps a broker grant from
 * standing in for the vault's own audit fact.
 */
export async function needsPiiVaultConsent(subjectId) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM privacy_consents WHERE subject_id = $1 AND scope = 'pii_vault'`, [subjectId],
  );
  return rows[0].n === 0;
}

const refuseWebsiteLogin = (type, action) => {
  if (type !== PRIVACY_WEBSITE_LOGIN_TYPE) return;
  throw action === 'reveal'
    ? new ServerError('Website logins are fill-only; their secrets are never revealed', { status: 403, code: 'WEBSITE_LOGIN_NOT_REVEALABLE' })
    : new ServerError('Website logins are managed through /api/privacy/logins', { status: 400, code: 'WEBSITE_LOGIN_MANAGED_SEPARATELY' });
};

export async function createVaultRecord(input) {
  await ensureVaultKey(); // self-heal a missing key on first write
  // A bogus subjectId must 404 up front rather than trip a raw FK violation.
  const subjectId = (await assertSubject(input.subjectId)).id;
  const id = randomUUID();
  const useForScans = resolveUseForScans(input.type, input.useForScans);
  // First record FOR THIS SUBJECT without local-vault consent ⇒ write the
  // `pii_vault` consent row. Scoped per subject so a household member added
  // directly through the vault still gets a consent row of their own rather than
  // riding on `self`'s. Recorded before the value it covers is stored, so a
  // failed consent write never leaves a record without its audit fact.
  if (await needsPiiVaultConsent(subjectId)) {
    await recordConsent({ subjectId, scope: 'pii_vault', method: 'vault-record-create' });
  }
  const { rows } = await query(
    `INSERT INTO privacy_vault_records
       (id, subject_id, type, label, value_enc, masked_value, status, valid_from, valid_to,
        share_with_twin, use_for_scans, notes, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
     RETURNING ${RECORD_COLUMNS}`,
    [
      id, subjectId, input.type, input.label,
      encryptValue(input.value), maskValue(input.type, input.value),
      input.status ?? 'current',
      input.validFrom ?? null, input.validTo ?? null,
      input.shareWithTwin === true, useForScans,
      input.notes ?? '',
    ],
  );
  console.log(`🔐 Created vault record ${id} (subject=${subjectId}, type=${input.type})`);
  return rowToRecord(rows[0]);
}

export async function listVaultRecords({ type, subjectId } = {}) {
  // Always scoped to ONE subject — an unscoped list would mix two household
  // members' identity facts into one table, which is exactly what this scoping
  // exists to prevent. Omitting subjectId means `self`, so every pre-#3658
  // caller is unchanged.
  // Website logins are listed by privacyWebsiteLogins.js, never as generic facts.
  const params = [resolveSubjectId(subjectId), PRIVACY_WEBSITE_LOGIN_TYPE];
  const clauses = ['subject_id = $1', 'type <> $2'];
  if (type) { params.push(type); clauses.push(`type = $${params.length}`); }
  const { rows } = await query(
    `SELECT ${RECORD_COLUMNS} FROM privacy_vault_records
     WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
    params,
  );
  return rows.map(rowToRecord);
}

export async function getVaultRecord(id) {
  const { rows } = await query(`SELECT ${RECORD_COLUMNS} FROM privacy_vault_records WHERE id = $1`, [id]);
  return rowToRecord(rows[0]);
}

async function scrubVaultRecord(row) {
  if (!row.value_enc || row.subject_id !== PRIVACY_SELF_SUBJECT_ID || PRIVACY_SENSITIVE_TYPES.includes(row.type)) return;
  const { scrubRevokedPrivacyFacts } = await import('./privacyPromptScrub.js');
  await scrubRevokedPrivacyFacts([row.value_enc]);
}

// Plaintext needles a legacy (untagged) draft scrub must match for one vault
// row. Address values are disclosed to brokers as separate City/State lines, so
// the full address alone matches nothing there: add the parsed city and
// "city, state" forms. Sensitive types are never rendered into drafts.
async function draftScrubNeedles(row) {
  const { draftScrubNeedlesForRows } = await import('./privacyDraftErasure.js');
  return draftScrubNeedlesForRows([row]);
}

export async function updateVaultRecord(id, patch) {
  let revokedOptOutSubjectId = null;
  const updated = await withTransaction(async (client) => {
    // Row lock: label PATCH + value PATCH from different UI affordances can
    // race a read-modify-write; FOR UPDATE serializes writes to one record.
    const sel = await client.query(
      `SELECT id, type, subject_id, value_enc, use_for_scans FROM privacy_vault_records WHERE id = $1 FOR UPDATE`, [id],
    );
    const existing = sel.rows[0];
    if (!existing) throw new ServerError('Vault record not found', { status: 404, code: 'NOT_FOUND' });
    refuseWebsiteLogin(existing.type, 'update');
    if (patch.useForScans === true && PRIVACY_SENSITIVE_TYPES.includes(existing.type)) {
      throw new ServerError(
        `useForScans cannot be true for sensitive type "${existing.type}"`,
        { status: 400, code: 'SENSITIVE_TYPE_SCAN_FORBIDDEN' },
      );
    }
    const sets = [];
    const params = [];
    const add = (column, value) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.value !== undefined) {
      await ensureVaultKey();
      add('value_enc', encryptValue(patch.value));
      add('masked_value', maskValue(existing.type, patch.value));
    }
    if (patch.label !== undefined) add('label', patch.label);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.validFrom !== undefined) add('valid_from', patch.validFrom);
    if (patch.validTo !== undefined) add('valid_to', patch.validTo);
    if (patch.shareWithTwin !== undefined) add('share_with_twin', patch.shareWithTwin);
    if (patch.useForScans !== undefined) add('use_for_scans', resolveUseForScans(existing.type, patch.useForScans));
    if (patch.notes !== undefined) add('notes', patch.notes);
    params.push(id);
    const { rows } = await client.query(
      `UPDATE privacy_vault_records SET ${[...sets, 'updated_at = NOW()'].join(', ')}
       WHERE id = $${params.length} RETURNING ${RECORD_COLUMNS}`,
      params,
    );
    if (patch.value !== undefined || patch.shareWithTwin === false) await scrubVaultRecord(existing);
    const revokedScanUse = existing.use_for_scans && !rows[0].use_for_scans;
    // A value edit or a scan revocation both leave the old value in the sealed
    // case evidence (matched name/location, listing URLs built from them).
    if ((patch.value !== undefined || revokedScanUse) && EVIDENCE_SOURCE_TYPES.has(existing.type)) {
      const { clearSubjectIdentityEvidence } = await import('./privacyBrokers.js');
      await clearSubjectIdentityEvidence(existing.subject_id, { client });
    }
    if (patch.value !== undefined) {
      const { eraseVaultRecordDrafts } = await import('./privacyDraftErasure.js');
      await eraseVaultRecordDrafts(id, await draftScrubNeedles(existing), { subjectId: existing.subject_id, client });
    } else if (revokedScanUse) {
      const { eraseVaultRecordOptOutDrafts } = await import('./privacyDraftErasure.js');
      await eraseVaultRecordOptOutDrafts(id, await draftScrubNeedles(existing), { subjectId: existing.subject_id, client });
      revokedOptOutSubjectId = existing.subject_id;
    }
    console.log(`🔐 Updated vault record ${id} (type=${existing.type})`);
    return rowToRecord(rows[0]);
  });
  // After commit: recovery transitions cases on its own connection, which would
  // block on the case rows this transaction just rewrote.
  if (revokedOptOutSubjectId) {
    const { recoverSubjectOptOutDrafts } = await import('./privacyDraftErasure.js');
    await recoverSubjectOptOutDrafts(revokedOptOutSubjectId);
  }
  return updated;
}

// Vault types whose values a scan copies into broker-case evidence (the
// matched name, the matched city/state, and the search/listing URLs built from
// both) — deleting one of these must not leave that copy behind (#8333).
const EVIDENCE_SOURCE_TYPES = new Set(['legal_name', 'address']);

export async function deleteVaultRecord(id) {
  // Lazy: privacyBrokers is only needed on this path, and most suites that
  // reach the vault never delete a record.
  const { clearSubjectIdentityEvidence } = await import('./privacyBrokers.js');
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM privacy_vault_records WHERE id = $1 RETURNING id, type, subject_id, value_enc`, [id],
    );
    const deleted = rows[0];
    if (!deleted) throw new ServerError('Vault record not found', { status: 404, code: 'NOT_FOUND' });
    // Same transaction: the vault row and every case-evidence copy derived from
    // it go together, or neither does. Not gated on the CURRENT use_for_scans:
    // a record toggled out of scans after a scan used it still left a copy.
    if (EVIDENCE_SOURCE_TYPES.has(deleted.type)) {
      await clearSubjectIdentityEvidence(deleted.subject_id, { client });
    }
    // An earlier unshare may predate artifact scrubbing. Do not gate deletion
    // cleanup on the record's current share flag.
    await scrubVaultRecord(deleted);
    const { eraseVaultRecordDrafts } = await import('./privacyDraftErasure.js');
    await eraseVaultRecordDrafts(id, await draftScrubNeedles(deleted), { subjectId: deleted.subject_id, client });
    console.log(`🗑️ Deleted vault record ${id} (type=${deleted.type})`);
    return { ok: true };
  });
}

/** Explicit reveal. Returns plaintext; logs id/type only. */
export async function revealValue(id) {
  const { rows } = await query(`SELECT id, type, value_enc FROM privacy_vault_records WHERE id = $1`, [id]);
  if (!rows[0]) throw new ServerError('Vault record not found', { status: 404, code: 'NOT_FOUND' });
  refuseWebsiteLogin(rows[0].type, 'reveal');
  const value = decryptValue(rows[0].value_enc);
  console.log(`🔓 Revealed vault record ${id} (type=${rows[0].type})`);
  return { id: rows[0].id, type: rows[0].type, value };
}

/**
 * Decrypted values for every scan-eligible record — the ONLY bulk-decrypt path,
 * used solely to build broker-scan search vectors (privacyScan.js) inside a
 * USER-TRIGGERED scan pass. Excludes sensitive types by construction:
 * `use_for_scans` is hard-false for ssn/passport/drivers_license/financial_account
 * (enforced on write + re-enforced here via the WHERE clause), so a plaintext
 * SSN can never reach a broker form. Includes `previous` addresses (a broker may
 * still list an old address). Plaintext is returned to the caller but never
 * logged — the count is.
 */
export async function listScanEligibleValues({ subjectId } = {}) {
  const resolvedSubjectId = resolveSubjectId(subjectId);
  const { rows } = await query(
    `SELECT id, xmin::text AS version, type, value_enc, status,
       to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
       to_char(valid_to, 'YYYY-MM-DD') AS valid_to
     FROM privacy_vault_records
     WHERE use_for_scans = TRUE AND subject_id = $1
     ORDER BY type, created_at`,
    [resolvedSubjectId],
  );
  const values = rows.map((row) => ({
    id: row.id,
    type: row.type,
    version: row.version,
    value: decryptValue(row.value_enc),
    status: row.status,
    validFrom: row.valid_from ?? null,
    validTo: row.valid_to ?? null,
  }));
  console.log(`🔎 Assembled ${values.length} scan-eligible vault values (subject=${resolvedSubjectId})`);
  return values;
}

/** Doctor-style readout: { keyConfigured, recordCounts: { <type>: n } }. */
export async function getVaultStatus({ subjectId } = {}) {
  const resolvedSubjectId = resolveSubjectId(subjectId);
  const { rows } = await query(
    `SELECT type, COUNT(*)::int AS n FROM privacy_vault_records
     WHERE subject_id = $1 GROUP BY type ORDER BY type`,
    [resolvedSubjectId],
  );
  const recordCounts = {};
  for (const row of rows) recordCounts[row.type] = row.n;
  return { keyConfigured: isVaultKeyConfigured(), subjectId: resolvedSubjectId, recordCounts };
}
