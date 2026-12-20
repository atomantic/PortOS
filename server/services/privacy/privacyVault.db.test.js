/**
 * Postgres-backed round-trip for the privacy vault (issue #2140).
 *
 * Like moodBoard/db.test.js, this needs a live PostgreSQL with the schema
 * applied. If no DB is reachable (CI, fresh checkout) it SKIPS cleanly rather
 * than failing red. When a DB IS reachable it exercises the full CRUD +
 * reveal + status surface and asserts the encryption-at-rest acceptance
 * criterion: a raw dump of the created rows contains no plaintext. Cleans up
 * only rows it created — no global table mutation. Runs via `npm run test:db`
 * (→ portos_test) ONLY; the db.js guards refuse writes to a non-test DB.
 */

import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { checkHealth, ensureSchema, query, withTransaction, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'privacy-vault-drafts-' });
vi.mock('../../lib/fileUtils.js', async importOriginal => makeProxy(await importOriginal()));
vi.mock('./privacyPromptScrub.js', () => ({ scrubRevokedPrivacyFacts: vi.fn() }));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));
afterAll(cleanup);

// A valid key BEFORE the service is imported/called so ensureVaultKey never
// touches the repo's real .env during the run.
const HEX_KEY = 'c'.repeat(64);
const originalKey = process.env.PRIVACY_VAULT_KEY;

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const probe = await query(
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'privacy_vault_records') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'privacy_vault_records table not present';
  }
}

const runDb = requireDbOrSkip('services/privacyVault.db.test', dbReady, skipReason);

describe.skipIf(!runDb)('privacy vault DB round-trip', () => {
  let vault;
  let subjects;
  const created = [];
  const createdSubjects = [];
  let selfSubjectId = '';
  const grantIds = [];
  // The send claim needs an active broker_optout grant (#24489); tracked for cleanup.
  const grantOptOut = async () => {
    const grant = await subjects.recordConsent({ subjectId: selfSubjectId, scope: 'broker_optout', method: 'self', note: 'privacyVault.db.test' });
    grantIds.push(grant.id);
  };

  beforeAll(async () => {
    // Set only while the suite runs, before any service import, so a skipped suite never leaks it.
    process.env.PRIVACY_VAULT_KEY = HEX_KEY;
    vault = await import('./privacyVault.js');
    subjects = await import('./privacySubjects.js');
    selfSubjectId = (await import('../../lib/privacyValidation.js')).PRIVACY_SELF_SUBJECT_ID;
  });

  afterAll(async () => {
    try {
      for (const id of grantIds) {
        await query(`DELETE FROM privacy_consents WHERE id = $1`, [id]).catch(() => {});
      }
      for (const id of created) {
        await query(`DELETE FROM privacy_vault_records WHERE id = $1`, [id]).catch(() => {});
      }
      // Household subjects created here cascade their own records + consent rows.
      for (const id of createdSubjects) {
        await query(`DELETE FROM privacy_subjects WHERE id = $1`, [id]).catch(() => {});
      }
      await close();
    } finally {
      if (originalKey === undefined) delete process.env.PRIVACY_VAULT_KEY;
      else process.env.PRIVACY_VAULT_KEY = originalKey;
    }
  });

  it('creates a record with ciphertext + mask — raw row has NO plaintext', async () => {
    const record = await vault.createVaultRecord({
      type: 'ssn', label: 'My SSN', value: '123-45-6789',
    });
    created.push(record.id);
    expect(record.maskedValue).toBe('••••6789');
    expect(record.useForScans).toBe(false); // sensitive hard-false
    expect(record).not.toHaveProperty('value_enc');

    // Acceptance criterion: raw table dump carries no plaintext PII.
    const { rows } = await query(`SELECT * FROM privacy_vault_records WHERE id = $1`, [record.id]);
    const rawDump = JSON.stringify(rows[0]);
    expect(rawDump).not.toContain('123-45-6789');
    expect(rows[0].value_enc).toMatch(/^v1:/);
  });

  it('the seeded self subject always has consent, so a record adds no duplicate (#3658)', async () => {
    // The boot DDL seeds a local-vault (`pii_vault`) consent row for `self`, so
    // an ordinary create appends nothing. Broker purposes are never seeded (#8332).
    await expect(subjects.assertSubjectConsent(selfSubjectId, { scope: 'pii_vault' })).resolves.toMatchObject({ id: selfSubjectId });
    const before = await query(
      `SELECT COUNT(*)::int AS n FROM privacy_consents WHERE subject_id = $1`, [selfSubjectId],
    );
    const record = await vault.createVaultRecord({
      type: 'email', label: 'Consent probe', value: 'consent-probe@example.com',
    });
    created.push(record.id);
    const after = await query(
      `SELECT COUNT(*)::int AS n FROM privacy_consents WHERE subject_id = $1`, [selfSubjectId],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('writes a household member first-record consent and scopes their records away from self (#3658)', async () => {
    const subject = await subjects.createSubject({
      displayName: 'Example Household Member', relationship: 'partner', consentMethod: 'signed_form',
    });
    createdSubjects.push(subject.id);

    const consents = await subjects.listSubjectConsents(subject.id);
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({ scope: 'pii_vault', method: 'signed_form' });

    const record = await vault.createVaultRecord({
      type: 'email', label: 'Member email', value: 'member@example.com', subjectId: subject.id,
    });
    expect(record.subjectId).toBe(subject.id);

    // Their record is invisible to a `self`-scoped list, and vice versa.
    const theirs = await vault.listVaultRecords({ subjectId: subject.id });
    expect(theirs.map((r) => r.id)).toContain(record.id);
    const mine = await vault.listVaultRecords();
    expect(mine.map((r) => r.id)).not.toContain(record.id);

    // Deleting the subject hard-deletes their records by CASCADE (no tombstone).
    await subjects.deleteSubject(subject.id);
    createdSubjects.pop();
    const { rows } = await query(`SELECT id FROM privacy_vault_records WHERE id = $1`, [record.id]);
    expect(rows).toHaveLength(0);
  });

  it('lists masked records and filters by type', async () => {
    const record = await vault.createVaultRecord({
      type: 'email', label: 'Main email', value: 'vault-test@example.com',
    });
    created.push(record.id);
    expect(record.useForScans).toBe(true); // scan-default type

    const all = await vault.listVaultRecords();
    const mine = all.find((r) => r.id === record.id);
    expect(mine.maskedValue).toBe('v•••@example.com');
    expect(JSON.stringify(all)).not.toContain('vault-test@example.com');

    const emails = await vault.listVaultRecords({ type: 'email' });
    expect(emails.every((r) => r.type === 'email')).toBe(true);
    expect(emails.some((r) => r.id === record.id)).toBe(true);
  });

  it('reveals the decrypted plaintext through the ONE reveal path', async () => {
    const record = await vault.createVaultRecord({
      type: 'phone', label: 'Cell', value: '+1 503 555 0142',
    });
    created.push(record.id);
    const revealed = await vault.revealValue(record.id);
    expect(revealed).toEqual({ id: record.id, type: 'phone', value: '+1 503 555 0142' });
  });

  it('round-trips valid_from/valid_to as plain YYYY-MM-DD strings (no TZ shift)', async () => {
    const record = await vault.createVaultRecord({
      type: 'address', label: 'Old place', value: '1 Old Rd, Portland, OR', status: 'previous',
      validFrom: '2019-02-01', validTo: '2026-07-04',
    });
    created.push(record.id);
    expect(record.validFrom).toBe('2019-02-01');
    expect(record.validTo).toBe('2026-07-04');
    const fetched = await vault.getVaultRecord(record.id);
    expect(fetched.validFrom).toBe('2019-02-01');
    expect(fetched.validTo).toBe('2026-07-04');
    const cleared = await vault.updateVaultRecord(record.id, { validTo: null });
    expect(cleared.validTo).toBe(null);
  });

  it('updates value (re-encrypt + re-mask) and metadata', async () => {
    const record = await vault.createVaultRecord({
      type: 'address', label: 'Home', value: '123 Main St, Portland, OR 97201',
    });
    created.push(record.id);
    const updated = await vault.updateVaultRecord(record.id, {
      value: '9 Oak Ave, Salem, OR 97301', label: 'New home', status: 'current',
    });
    expect(updated.label).toBe('New home');
    expect(updated.maskedValue).toBe('•••, Salem, OR 97301');
    expect((await vault.revealValue(record.id)).value).toBe('9 Oak Ave, Salem, OR 97301');
  });

  it('withdraws only the queued opt-out drafts citing a record when scan use is disabled', async () => {
    const drafts = await import('../messageDrafts.js');
    const { emitToOperators } = await import('../socketIo.js');
    const value = 'scan-toggle@example.com';
    await grantOptOut();
    const record = await vault.createVaultRecord({ type: 'email', label: 'Scan email', value });
    created.push(record.id);
    const createDraft = (vaultRecordIds, generatedBy = 'privacy-optout', text = value) => drafts.createDraft({
      accountId: 'account-example', to: ['broker@example.com'], generatedBy,
      subject: `Removal request for ${text}`, body: `Please remove ${text}`,
      privacyMeta: { vaultRecordIds, subjectId: selfSubjectId },
    });
    const queued = await createDraft([record.id]);
    const approved = await createDraft(['another-record', record.id]);
    await drafts.approveDraft(approved.id);
    const sent = await createDraft([record.id]);
    await drafts.approveDraft(sent.id);
    const { sendAttemptId } = await drafts.claimDraftForSend(sent.id);
    try {
      await drafts.finishDraftSend(sent.id, sendAttemptId, true);
    } finally {
      await drafts.releaseDraftSend(sent.id, sendAttemptId);
    }
    const sentSnapshot = await drafts.getDraft(sent.id);
    expect(sentSnapshot.status).toBe('sent');
    const otherRecord = await createDraft(['another-record'], 'privacy-optout', 'unrelated@example.com');
    // Provenance names another record, but the revoked value is in the text.
    const textMatch = await createDraft(['another-record']);
    const otherGenerator = await createDraft([record.id], 'privacy-change');
    emitToOperators.mockClear();

    await vault.updateVaultRecord(record.id, { useForScans: true });
    expect(await drafts.getDraft(queued.id)).toEqual(queued);
    expect(emitToOperators).not.toHaveBeenCalled();

    await expect(vault.updateVaultRecord(record.id, { useForScans: false })).resolves.toMatchObject({ useForScans: false });
    expect(await drafts.listDrafts()).toEqual(expect.arrayContaining([sentSnapshot, otherRecord, otherGenerator]));
    expect(await drafts.getDraft(queued.id)).toBeNull();
    expect(await drafts.getDraft(approved.id)).toBeNull();
    expect(await drafts.getDraft(textMatch.id)).toBeNull();
    expect(emitToOperators).toHaveBeenCalledWith('messages:changed', {});

    const afterWithdrawal = await createDraft([record.id]);
    emitToOperators.mockClear();
    await vault.updateVaultRecord(record.id, { useForScans: false });
    expect(await drafts.getDraft(afterWithdrawal.id)).toEqual(afterWithdrawal);
    expect(emitToOperators).not.toHaveBeenCalled();
  });

  it('waits for a concurrent scan withdrawal outside the draft queue and refuses stale or deleted sources', async () => {
    const drafts = await import('../messageDrafts.js');
    await grantOptOut();
    const record = await vault.createVaultRecord({ type: 'email', label: 'Scan email', value: 'claim@example.com', useForScans: true });
    created.push(record.id);
    const prepare = async () => {
      const draft = await drafts.createDraft({
        accountId: 'account-example', generatedBy: 'privacy-optout', to: ['broker@example.com'],
        privacyMeta: { subjectId: selfSubjectId, vaultRecordIds: [record.id] },
      });
      return drafts.approveDraft(draft.id);
    };
    const approved = await prepare();
    const refusal = { status: 409, code: 'OPT_OUT_REGENERATION_REQUIRED' };
    let claim;
    await withTransaction(async client => {
      // Pause revocation after its row write, before it would enter the draft
      // queue. Leave the stale draft in place to exercise the send guard alone.
      const { rows: [writer] } = await client.query(
        'UPDATE privacy_vault_records SET use_for_scans = FALSE WHERE id = $1 RETURNING pg_backend_pid() AS pid',
        [record.id],
      );
      claim = drafts.claimDraftForSend(approved.id).catch(error => error);
      await vi.waitFor(async () => {
        const waiting = await query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [writer.pid],
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 3000 });
      expect(await drafts.getDraft(approved.id)).toEqual(approved);
    });
    await expect(claim).resolves.toMatchObject(refusal);
    expect(await drafts.getDraft(approved.id)).toEqual(approved);

    await vault.deleteVaultRecord(record.id);
    const late = await prepare();
    await expect(drafts.claimDraftForSend(late.id)).rejects.toMatchObject(refusal);
    expect(await drafts.getDraft(late.id)).toEqual(late);
  });

  it('refuses to claim an opt-out draft without active broker_optout consent, serialized with revocation (#24489)', async () => {
    const drafts = await import('../messageDrafts.js');
    const subject = await subjects.createSubject({ displayName: 'Consent Race Example', relationship: 'other', consentMethod: 'verbal' });
    createdSubjects.push(subject.id);
    const prepare = async (vaultRecordIds = []) => {
      const draft = await drafts.createDraft({
        accountId: 'account-example', generatedBy: 'privacy-optout', to: ['broker@example.com'],
        privacyMeta: { subjectId: subject.id, vaultRecordIds },
      });
      return drafts.approveDraft(draft.id);
    };
    const consentRefusal = { status: 403, code: 'SUBJECT_CONSENT_REQUIRED' };

    // Never granted: an empty vaultRecordIds list must not bypass the gate.
    const ungranted = await prepare();
    await expect(drafts.claimDraftForSend(ungranted.id)).rejects.toMatchObject(consentRefusal);
    expect(await drafts.getDraft(ungranted.id)).toEqual(ungranted);

    // Missing or malformed sources fail closed.
    const noMeta = await drafts.createDraft({ accountId: 'account-example', generatedBy: 'privacy-optout', to: ['broker@example.com'] });
    await drafts.approveDraft(noMeta.id);
    await expect(drafts.claimDraftForSend(noMeta.id)).rejects.toMatchObject({ status: 409, code: 'OPT_OUT_REGENERATION_REQUIRED' });

    // Revocation that already committed but whose draft sweep never ran.
    await subjects.recordConsent({ subjectId: subject.id, scope: 'broker_optout', method: 'verbal' });
    const revoked = await prepare();
    await query(`UPDATE privacy_consents SET revoked_at = NOW() WHERE subject_id = $1 AND scope = 'broker_optout'`, [subject.id]);
    await expect(drafts.claimDraftForSend(revoked.id)).rejects.toMatchObject(consentRefusal);
    expect(await drafts.getDraft(revoked.id)).toEqual(revoked);

    // A claim arriving while revocation holds the subject queue must wait for it.
    await subjects.recordConsent({ subjectId: subject.id, scope: 'broker_optout', method: 'verbal' });
    const racing = await prepare();
    await expect(drafts.claimDraftForSend(racing.id)).resolves.toMatchObject({ status: 'sending' });
    drafts.releaseDraftSend(racing.id, (await drafts.getDraft(racing.id)).sendAttemptId);
    const second = await prepare();
    let claim;
    let revocation;
    await withTransaction(async client => {
      await client.query(`SELECT 1 FROM privacy_consents WHERE subject_id = $1 AND scope = 'broker_optout' AND revoked_at IS NULL FOR UPDATE`, [subject.id]);
      revocation = subjects.revokeConsent({ subjectId: subject.id, scope: 'broker_optout' });
      await vi.waitFor(async () => {
        const waiting = await query(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'UPDATE privacy_consents%'`,
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 3000 });
      claim = drafts.claimDraftForSend(second.id).catch(error => error);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(await drafts.getDraft(second.id)).toEqual(second);
    });
    await revocation;
    await expect(claim).resolves.toMatchObject(consentRefusal);
    expect(await drafts.getDraft(second.id)).toBeNull();
  });

  it('hard-rejects useForScans=true on a stored sensitive type', async () => {
    const record = await vault.createVaultRecord({
      type: 'passport', label: 'Passport', value: 'P123456789',
    });
    created.push(record.id);
    expect(record.useForScans).toBe(false);
    await expect(vault.updateVaultRecord(record.id, { useForScans: true }))
      .rejects.toMatchObject({ status: 400, code: 'SENSITIVE_TYPE_SCAN_FORBIDDEN' });
  });

  it('deletes a record and 404s subsequent access', async () => {
    const record = await vault.createVaultRecord({
      type: 'custom', label: 'Temp', value: 'to-delete',
    });
    expect(await vault.deleteVaultRecord(record.id)).toEqual({ ok: true });
    expect(await vault.getVaultRecord(record.id)).toBe(null);
    await expect(vault.revealValue(record.id)).rejects.toMatchObject({ status: 404 });
    await expect(vault.deleteVaultRecord(record.id)).rejects.toMatchObject({ status: 404 });
  });

  it('reports vault status with per-type counts', async () => {
    const status = await vault.getVaultStatus();
    expect(status.keyConfigured).toBe(true);
    expect(typeof status.recordCounts).toBe('object');
  });
});
