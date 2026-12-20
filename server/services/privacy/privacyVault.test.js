/**
 * Privacy vault service unit tests (issue #2140) — DB mocked; the live-DB
 * round trip lives in privacyVault.db.test.js (test:db → portos_test only).
 * Pins the encryption-at-write contract (params carry ciphertext + mask,
 * never plaintext), the first-record consent write, and the sensitive-type
 * use_for_scans hard-false rules.
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

const { queryMock, withTransactionMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  withTransactionMock: vi.fn(),
}));

vi.mock('../../lib/db.js', () => ({
  query: queryMock,
  withTransaction: withTransactionMock,
}));

// #3658: the subject scope + consent trail live in privacySubjects; stubbed so
// these DB-mocked tests keep asserting on the privacy_vault_records SQL.
const SELF = '00000000-0000-4000-8000-000000000001';
const { recordConsentMock, promptScrubMock, clearEvidenceMock } = vi.hoisted(() => ({
  recordConsentMock: vi.fn(async () => ({ id: 'consent-1' })),
  promptScrubMock: vi.fn(async () => {}),
  clearEvidenceMock: vi.fn(async () => ({ cleared: 1 })),
}));
vi.mock('./privacySubjects.js', () => ({
  resolveSubjectId: (id) => id || SELF,
  assertSubject: vi.fn(async (id) => ({ id: id || SELF })),
  recordConsent: recordConsentMock,
}));
vi.mock('./privacyPromptScrub.js', () => ({ scrubRevokedPrivacyFacts: promptScrubMock }));
vi.mock('./privacyBrokers.js', () => ({ clearSubjectIdentityEvidence: clearEvidenceMock, listOptOutDraftCases: async () => [] }));

// Separate binding from promptScrubMock: one module scope cannot declare the same name twice.
const { eraseMock, draftScrubMock } = vi.hoisted(() => ({ eraseMock: vi.fn(async () => ({})), draftScrubMock: vi.fn(async () => 0) }));
vi.mock('../messageDrafts.js', () => ({ erasePrivacyDrafts: eraseMock, scrubLegacyPrivacyDraftValues: draftScrubMock }));

const {
  deleteVaultRecord, createVaultRecord, listVaultRecords, updateVaultRecord, revealValue, getVaultStatus, resolveUseForScans,
} = await import('./privacyVault.js');
const { encryptValue } = await import('../../lib/vaultCrypto.js');

const HEX_KEY = 'b'.repeat(64);
const originalKey = process.env.PRIVACY_VAULT_KEY;

beforeAll(() => { process.env.PRIVACY_VAULT_KEY = HEX_KEY; });
afterAll(() => {
  if (originalKey === undefined) delete process.env.PRIVACY_VAULT_KEY;
  else process.env.PRIVACY_VAULT_KEY = originalKey;
});

beforeEach(() => {
  queryMock.mockReset();
  withTransactionMock.mockReset();
});

const insertedRow = (params) => ({
  id: params[0], subject_id: params[1], type: params[2], label: params[3], masked_value: params[5],
  status: params[6], valid_from: params[7], valid_to: params[8],
  share_with_twin: params[9], use_for_scans: params[10], notes: params[11],
  created_at: 'now', updated_at: 'now',
});

// queryMock playbook for createVaultRecord: consent COUNT probe → INSERT.
// `existingCount` is the subject's EXISTING CONSENT-row count (#3658): 0 means
// this create also writes the subject's first consent row.
function mockCreateFlow({ existingCount = 1 } = {}) {
  queryMock.mockImplementation(async (sql, params) => {
    if (/COUNT\(\*\)/.test(sql)) return { rows: [{ n: existingCount }] };
    if (/INSERT INTO privacy_vault_records/.test(sql)) return { rows: [insertedRow(params)] };
    if (/INSERT INTO privacy_consents/.test(sql)) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  });
}

describe('resolveUseForScans', () => {
  it('hard-forces false for sensitive types even when requested true', () => {
    for (const type of ['ssn', 'passport', 'drivers_license', 'financial_account']) {
      expect(resolveUseForScans(type, true)).toBe(false);
      expect(resolveUseForScans(type, undefined)).toBe(false);
    }
  });

  it('defaults true for scan-default types and false otherwise', () => {
    for (const type of ['legal_name', 'email', 'phone', 'address']) {
      expect(resolveUseForScans(type, undefined)).toBe(true);
    }
    expect(resolveUseForScans('dob', undefined)).toBe(false);
    expect(resolveUseForScans('custom', undefined)).toBe(false);
  });

  it('lets an explicit choice win for non-sensitive types', () => {
    expect(resolveUseForScans('email', false)).toBe(false);
    expect(resolveUseForScans('dob', true)).toBe(true);
  });
});

describe('createVaultRecord', () => {
  it('stores ciphertext + mask — never the plaintext', async () => {
    mockCreateFlow();
    const record = await createVaultRecord({ type: 'ssn', label: 'My SSN', value: '123-45-6789' });
    const insert = queryMock.mock.calls.find(([sql]) => /INSERT INTO privacy_vault_records/.test(sql));
    const params = insert[1];
    expect(params[1]).toBe(SELF); // subject scope defaults to `self` (#3658)
    expect(params[4]).toMatch(/^v1:/); // value_enc
    expect(params[5]).toBe('••••6789'); // masked_value
    expect(params).not.toContain('123-45-6789');
    expect(record.maskedValue).toBe('••••6789');
    expect(record.useForScans).toBe(false); // ssn is hard-false
    expect(record).not.toHaveProperty('valueEnc');
    expect(record).not.toHaveProperty('value_enc');
  });

  it('applies the per-type use_for_scans default', async () => {
    mockCreateFlow();
    const record = await createVaultRecord({ type: 'email', label: 'Main', value: 'a@b.com' });
    expect(record.useForScans).toBe(true);
  });

  it("writes a consent row on the subject's FIRST record only", async () => {
    recordConsentMock.mockClear();
    mockCreateFlow({ existingCount: 0 });
    await createVaultRecord({ type: 'email', label: 'Main', value: 'a@b.com' });
    expect(recordConsentMock).toHaveBeenCalledWith({ subjectId: SELF, scope: 'pii_vault', method: 'vault-record-create' });

    recordConsentMock.mockClear();
    mockCreateFlow({ existingCount: 3 });
    await createVaultRecord({ type: 'email', label: 'Alt', value: 'c@d.com' });
    expect(recordConsentMock).not.toHaveBeenCalled();
  });

  it('scopes the record to an explicit household subject when one is given (#3658)', async () => {
    mockCreateFlow();
    const record = await createVaultRecord({ type: 'email', label: 'Main', value: 'a@b.com', subjectId: 'subject-2' });
    const insert = queryMock.mock.calls.find(([sql]) => /INSERT INTO privacy_vault_records/.test(sql));
    expect(insert[1][1]).toBe('subject-2');
    expect(record.subjectId).toBe('subject-2');
  });
});

describe('listVaultRecords', () => {
  it('scopes to the subject, hides website logins and binds the type filter (not a literal)', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    await listVaultRecords({ type: 'email' });
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toMatch(/WHERE subject_id = \$1 AND type <> \$2 AND type = \$3/);
    expect(params).toEqual([SELF, 'website_login', 'email']);
  });

  it('omits the type clause when no type is given but still hides website logins', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    await listVaultRecords({ subjectId: 'subject-2' });
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toMatch(/WHERE subject_id = \$1 AND type <> \$2 ORDER BY/);
    expect(params).toEqual(['subject-2', 'website_login']);
  });
});

let OLD_ENC;
beforeAll(() => { OLD_ENC = encryptValue('old value'); });

describe('updateVaultRecord', () => {
  function mockLockedRow(row) {
    const client = {
      query: vi.fn(async (sql, params) => {
        if (/FOR UPDATE/.test(sql)) return { rows: row ? [row] : [] };
        if (/UPDATE privacy_vault_records/.test(sql)) {
          return { rows: [{ ...insertedRow(['id', row.type, '', 'enc', 'mask', 'current', null, null, false, false, '']), id: row.id }] };
        }
        throw new Error(`unexpected client query: ${sql}`);
      }),
    };
    withTransactionMock.mockImplementation(async (fn) => fn(client));
    return client;
  }

  it('rejects useForScans=true against a stored sensitive type', async () => {
    mockLockedRow({ id: 'r1', type: 'passport' });
    await expect(updateVaultRecord('r1', { useForScans: true }))
      .rejects.toMatchObject({ status: 400, code: 'SENSITIVE_TYPE_SCAN_FORBIDDEN' });
  });

  it('404s an unknown record', async () => {
    mockLockedRow(null);
    await expect(updateVaultRecord('missing', { label: 'x' }))
      .rejects.toMatchObject({ status: 404 });
  });

  beforeEach(() => {
    promptScrubMock.mockClear();
    clearEvidenceMock.mockClear();
  });

  it('scrubs the prior value and clears broker evidence when value is overwritten on an evidence-source type', async () => {
    mockLockedRow({ id: 'r1', type: 'legal_name', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { value: 'New Name' });
    expect(promptScrubMock).toHaveBeenCalledTimes(1);
    expect(promptScrubMock).toHaveBeenCalledWith([OLD_ENC]);
    expect(clearEvidenceMock).toHaveBeenCalledTimes(1);
    expect(clearEvidenceMock.mock.calls[0][0]).toBe(SELF);
    expect(clearEvidenceMock.mock.calls[0][1]).toHaveProperty('client');
  });

  it('scrubs the prior value but does not clear broker evidence for non-evidence-source types', async () => {
    mockLockedRow({ id: 'r1', type: 'phone', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { value: '503-555-0142' });
    expect(promptScrubMock).toHaveBeenCalledTimes(1);
    expect(clearEvidenceMock).not.toHaveBeenCalled();
  });

  it('clears broker evidence for an address record value overwrite', async () => {
    mockLockedRow({ id: 'r1', type: 'address', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { value: '9 Oak Ave' });
    expect(promptScrubMock).toHaveBeenCalledTimes(1);
    expect(clearEvidenceMock).toHaveBeenCalledTimes(1);
  });

  it('scrubs exactly once when value and shareWithTwin:false are both passed', async () => {
    mockLockedRow({ id: 'r1', type: 'phone', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { value: '503-555-0142', shareWithTwin: false });
    expect(promptScrubMock).toHaveBeenCalledTimes(1);
  });

  it('scrubs on shareWithTwin:false alone without clearing broker evidence', async () => {
    mockLockedRow({ id: 'r1', type: 'legal_name', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { shareWithTwin: false });
    expect(promptScrubMock).toHaveBeenCalledTimes(1);
    expect(clearEvidenceMock).not.toHaveBeenCalled();
  });

  it('does not scrub or clear broker evidence for a label-only update', async () => {
    mockLockedRow({ id: 'r1', type: 'legal_name', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { label: 'New label' });
    expect(promptScrubMock).not.toHaveBeenCalled();
    expect(clearEvidenceMock).not.toHaveBeenCalled();
  });

  it('erases drafts citing the record and scrubs the replaced value when the value changes', async () => {
    eraseMock.mockClear(); draftScrubMock.mockClear();
    mockLockedRow({ id: 'r1', type: 'phone', subject_id: SELF, value_enc: encryptValue('555-0100') });
    await updateVaultRecord('r1', { value: '555-0199' });
    const [predicate] = eraseMock.mock.calls[0];
    expect(predicate({ privacyMeta: { vaultRecordIds: ['r1'] } })).toBe(true);
    expect(predicate({ privacyMeta: { vaultRecordIds: ['x'] } })).toBe(false);
    expect(draftScrubMock).toHaveBeenCalledWith(['555-0100'], { optOutRecipient: expect.any(Function) });
  });

  it.each(['legal_name', 'address'])('clears sealed broker evidence in the transaction when scan use is disabled on %s', async (type) => {
    clearEvidenceMock.mockClear();
    const client = mockLockedRow({ id: 'r1', type, subject_id: SELF, value_enc: OLD_ENC, use_for_scans: true });
    await updateVaultRecord('r1', { useForScans: false });
    expect(clearEvidenceMock).toHaveBeenCalledExactlyOnceWith(SELF, { client });
  });

  it('does not clear broker evidence when scan use is disabled on a type that is not an evidence source', async () => {
    clearEvidenceMock.mockClear();
    mockLockedRow({ id: 'r2', type: 'email', subject_id: SELF, value_enc: OLD_ENC, use_for_scans: true });
    await updateVaultRecord('r2', { useForScans: false });
    expect(clearEvidenceMock).not.toHaveBeenCalled();
  });

  it('withdraws queued opt-outs by provenance and by value needle when scan use is disabled', async () => {
    eraseMock.mockClear(); draftScrubMock.mockClear();
    mockLockedRow({ id: 'r1', type: 'address', subject_id: SELF, value_enc: encryptValue('1 Elm St, Salem, OR 97301'), use_for_scans: true });
    await updateVaultRecord('r1', { useForScans: false });
    const [predicate, options] = eraseMock.mock.calls[0];
    expect(predicate({ privacyMeta: { vaultRecordIds: ['r1'] } })).toBe(true);
    expect(options).toMatchObject({ onlyUnsent: true, generatedBy: ['privacy-optout'] });
    expect(draftScrubMock).toHaveBeenCalledWith(
      ['1 Elm St, Salem, OR 97301', 'Salem', 'Salem, OR'],
      expect.objectContaining({ onlyUnsent: true, generatedBy: ['privacy-optout'] }),
    );
  });

  it('adds parsed city and city+state scrub needles when an address is overwritten', async () => {
    draftScrubMock.mockClear();
    mockLockedRow({ id: 'r1', type: 'address', subject_id: SELF, value_enc: encryptValue('1 Main St, Portland, OR 97201') });
    await updateVaultRecord('r1', { value: '9 Oak Ave, Salem, OR 97301' });
    expect(draftScrubMock).toHaveBeenCalledWith(['1 Main St, Portland, OR 97201', 'Portland', 'Portland, OR'], { optOutRecipient: expect.any(Function) });
  });

  it('does not touch drafts for a label-only update or decrypt a sensitive value', async () => {
    eraseMock.mockClear(); draftScrubMock.mockClear();
    mockLockedRow({ id: 'r1', type: 'legal_name', subject_id: SELF, value_enc: OLD_ENC });
    await updateVaultRecord('r1', { label: 'x' });
    expect(eraseMock).not.toHaveBeenCalled();
    mockLockedRow({ id: 'r2', type: 'ssn', subject_id: SELF, value_enc: 'v1:not-decryptable' });
    await updateVaultRecord('r2', { value: '000-00-0001' });
    expect(draftScrubMock).toHaveBeenCalledWith([], { optOutRecipient: expect.any(Function) });
  });

  it('re-encrypts and re-masks when value changes', async () => {
    const client = mockLockedRow({ id: 'r1', type: 'phone', value_enc: OLD_ENC });
    await updateVaultRecord('r1', { value: '503-555-0142' });
    const update = client.query.mock.calls.find(([sql]) => /UPDATE privacy_vault_records/.test(sql));
    expect(update[1][0]).toMatch(/^v1:/);
    expect(update[1][1]).toBe('••••0142');
    expect(update[1]).not.toContain('503-555-0142');
  });
});

describe('revealValue', () => {
  it('decrypts the stored ciphertext', async () => {
    const enc = encryptValue('my secret value');
    queryMock.mockResolvedValue({ rows: [{ id: 'r1', type: 'custom', value_enc: enc }] });
    expect(await revealValue('r1')).toEqual({ id: 'r1', type: 'custom', value: 'my secret value' });
  });

  it('404s an unknown record', async () => {
    queryMock.mockResolvedValue({ rows: [] });
    await expect(revealValue('missing')).rejects.toMatchObject({ status: 404 });
  });
});

describe('getVaultStatus', () => {
  it('reports key state and per-type counts', async () => {
    queryMock.mockResolvedValue({ rows: [{ type: 'email', n: 2 }, { type: 'ssn', n: 1 }] });
    expect(await getVaultStatus()).toEqual({
      keyConfigured: true,
      subjectId: SELF,
      recordCounts: { email: 2, ssn: 1 },
    });
  });
});

describe('deleteVaultRecord — privacy draft erasure (#17233)', () => {
  it('erases drafts that cite the record and scrubs its decrypted value from legacy drafts', async () => {
    eraseMock.mockClear(); draftScrubMock.mockClear();
    const client = { query: vi.fn(async () => ({ rows: [{
      id: 'r1', type: 'phone', subject_id: 'subject-2', value_enc: encryptValue('555-0100'),
    }] })) };
    withTransactionMock.mockImplementation(async (fn) => fn(client));
    await deleteVaultRecord('r1');
    const [predicate] = eraseMock.mock.calls[0];
    expect(predicate({ privacyMeta: { vaultRecordIds: ['x', 'r1'] } })).toBe(true);
    expect(predicate({ privacyMeta: { vaultRecordIds: ['x'] } })).toBe(false);
    expect(predicate({})).toBe(false);
    expect(draftScrubMock).toHaveBeenCalledWith(['555-0100'], { optOutRecipient: expect.any(Function) });
  });

  it('adds parsed city and city+state scrub needles for a deleted address', async () => {
    draftScrubMock.mockClear();
    const client = { query: vi.fn(async () => ({ rows: [{
      id: 'r3', type: 'address', subject_id: 'subject-2', value_enc: encryptValue('1 Main St, Portland, OR 97201'),
    }] })) };
    withTransactionMock.mockImplementation(async (fn) => fn(client));
    await deleteVaultRecord('r3');
    expect(draftScrubMock).toHaveBeenCalledWith(['1 Main St, Portland, OR 97201', 'Portland', 'Portland, OR'], { optOutRecipient: expect.any(Function) });
  });

  it('never decrypts a sensitive-type value for the legacy scrub', async () => {
    draftScrubMock.mockClear();
    const client = { query: vi.fn(async () => ({ rows: [{
      id: 'r2', type: 'ssn', subject_id: 'subject-2', value_enc: encryptValue('000-00-0000'),
    }] })) };
    withTransactionMock.mockImplementation(async (fn) => fn(client));
    await deleteVaultRecord('r2');
    expect(draftScrubMock).toHaveBeenCalledWith([], { optOutRecipient: expect.any(Function) });
  });
});
