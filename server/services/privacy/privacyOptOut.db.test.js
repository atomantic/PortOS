/**
 * Postgres-backed round-trip for the opt-out automation engine (issue #2145).
 * Exercises the REAL case-ledger state machine (privacyBrokers.transitionCase)
 * through the lanes + verification pass, so the transitions the pure test mocks
 * are proven against the actual DB constraints. Skips cleanly when no test DB is
 * reachable. Runs via `npm run test:db` (→ portos_test) ONLY.
 *
 * The draft recovery tests use the real draft store under a temporary data
 * root. No mail provider is contacted.
 */

import { describe, it, expect, vi, afterAll, beforeAll, afterEach, beforeEach } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { optOutMessageId } from '../../lib/emailMessageId.js';

const account = { id: 'acct-test', type: 'gmail', canSend: true };
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'privacy-optout-' });
vi.mock('../../lib/fileUtils.js', async importOriginal => makeProxy(await importOriginal()));
vi.mock('../messageAccounts.js', () => ({ listAccounts: async () => [account] }));
afterAll(cleanup);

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
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'privacy_broker_cases') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'privacy_broker_cases table not present';
  }
}

const runDb = requireDbOrSkip('services/privacyOptOut.db.test', dbReady, skipReason);

describe.skipIf(!runDb)('privacy opt-out engine DB round-trip', () => {
  let svc; // privacyOptOut
  let brokers; // privacyBrokers
  let vault;
  let subjects;
  let draftStore;
  let scanSources;
  let buildSearchVectors;
  const brokerId = 'test-optout-broker';
  const emailBrokerId = 'test-optout-email';
  const createdVaultIds = [];
  let optOutGrantId = null;

  const injectedAccounts = async () => [account];
  const drafts = [];
  const injectedDraftCreator = async (d) => { const draft = { id: `draft-${drafts.length + 1}`, status: 'draft', ...d }; drafts.push(draft); return draft; };
  const injectedApprover = async (id) => ({ id, status: 'approved' });

  beforeAll(async () => {
    // Set only while the suite runs, before any service import, so a skipped suite never leaks it.
    process.env.PRIVACY_VAULT_KEY = 'e'.repeat(64);
    svc = await import('./privacyOptOut.js');
    brokers = await import('./privacyBrokers.js');
    vault = await import('./privacyVault.js');
    // The removal workflow needs an explicit broker_optout grant (#8332) — the
    // seeded `self` row holds only local-vault consent. Removed in afterAll.
    subjects = await import('./privacySubjects.js');
    draftStore = await import('../messageDrafts.js');
    optOutGrantId = (await subjects.recordConsent({ scope: 'broker_optout', method: 'self', note: 'privacyOptOut.db.test' })).id;
    // Clean slate for cases so cross-suite ordering can't leak state in.
    await query(`DELETE FROM privacy_broker_cases`).catch(() => {});
    // Exercise trusted web-form and email automation with dedicated curated IDs.
    for (const [id, name, optout, _antibot] of [
      [brokerId, 'Test OptOut Broker', { method: 'web_form', url: 'https://test-optout.example/optout', playbook: ['step 1'] }, false],
      [emailBrokerId, 'Test OptOut Email', { method: 'email', email: 'privacy@test-optout.example', url: 'https://test-optout.example' }, false],
    ]) {
      await query(
        `INSERT INTO privacy_brokers (id, name, urls, optout, tier, disclosure_fields, source, confidence, enabled, created_at, updated_at)
         VALUES ($1,$2,$3,$4,2,$5,'curated','documented',TRUE,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [id, name, JSON.stringify({ home: 'https://test-optout.example' }), JSON.stringify(optout), ['full_name', 'email', 'city', 'state', 'listing_url']],
      );
    }
    // A scan-eligible name so the disclosure payload has an identity.
    const rec = await vault.createVaultRecord({ type: 'legal_name', label: 'Legal', value: 'Jane Q Testcase', useForScans: true });
    createdVaultIds.push(rec.id);
    const addr = await vault.createVaultRecord({ type: 'address', label: 'Home', value: 'Portland, OR', useForScans: true });
    createdVaultIds.push(addr.id);
    ({ buildSearchVectors } = await import('./privacyScan.js'));
    scanSources = buildSearchVectors(await vault.listScanEligibleValues()).sources;
  });

  afterAll(async () => {
    try {
      for (const id of createdVaultIds) await query(`DELETE FROM privacy_vault_records WHERE id = $1`, [id]).catch(() => {});
      if (optOutGrantId) await query(`DELETE FROM privacy_consents WHERE id = $1`, [optOutGrantId]).catch(() => {});
      await query(`DELETE FROM privacy_broker_cases WHERE broker_id = ANY($1)`, [[brokerId, emailBrokerId]]).catch(() => {});
      await query(`DELETE FROM privacy_brokers WHERE id = ANY($1)`, [[brokerId, emailBrokerId]]).catch(() => {});
      await close();
    } finally {
      if (originalKey === undefined) delete process.env.PRIVACY_VAULT_KEY;
      else process.env.PRIVACY_VAULT_KEY = originalKey;
    }
  });

  it('keeps a found case unchanged in the ledger when auto-approve has no send-capable account', async () => {
    const kase = await brokers.recordScanVerdict(emailBrokerId, 'found', { scanSources, evidence: {}, found: true });
    const broker = await brokers.getBroker(emailBrokerId);
    const draftCount = drafts.length;
    const res = await svc.emailLane(broker, kase, {
      disclosedFields: ['full_name', 'email'], payload: { full_name: 'Example Person', email: 'example@example.com' },
      autoApprove: true,
      accountsProvider: async () => [{ id: 'outlook-test', type: 'outlook', canSend: false }],
      draftCreator: injectedDraftCreator,
      draftApprover: async () => { throw new Error('Unsupported account must not approve'); },
      sender: async () => { throw new Error('Unsupported account must not send'); },
    });
    expect(res).toMatchObject({ outcome: 'account_required', nextAction: 'Connect a Gmail or Outlook account to send opt-out emails' });
    expect(drafts).toHaveLength(draftCount);
    expect((await brokers.getCaseForBroker(emailBrokerId)).state).toBe('found');
  });

  it('emailLane keeps a prepared request in progress until it is delivered', async () => {
    const kase = await brokers.recordScanVerdict(emailBrokerId, 'found', { scanSources, evidence: { listing_urls: ['https://test-optout.example/p/jane'] }, found: true });
    const broker = await brokers.getBroker(emailBrokerId);
    const payload = { full_name: 'Jane Q Testcase', email: 'jane@example.com', city: 'Portland', state: 'OR' };
    const disclosed = svc.computeDisclosedFields(broker, payload, { listingUrls: ['https://test-optout.example/p/jane'] });
    const res = await svc.emailLane(broker, kase, {
      disclosedFields: disclosed, payload, listingUrls: ['https://test-optout.example/p/jane'],
      autoApprove: false, accountsProvider: injectedAccounts, draftCreator: injectedDraftCreator, draftApprover: injectedApprover,
    });
    expect(res.outcome).toBe('optout_in_progress');
    const persisted = await brokers.getCaseForBroker(emailBrokerId);
    expect(persisted.state).toBe('optout_in_progress');
    expect(persisted.channel).toBe('email');
    expect(persisted.disclosedFields).toContain('full_name');
  });

  it('webFormLane default (auto-submit off) queues a human task in the ledger', async () => {
    const kase = await brokers.recordScanVerdict(brokerId, 'found', { scanSources, evidence: {}, found: true });
    const broker = await brokers.getBroker(brokerId);
    const res = await svc.webFormLane(broker, kase, {
      disclosedFields: ['full_name'], payload: { full_name: 'Jane Q Testcase' }, listingUrls: [], autoSubmit: false,
    });
    expect(res.outcome).toBe('human_task_queued');
    const persisted = await brokers.getCaseForBroker(brokerId);
    expect(persisted.state).toBe('human_task_queued');
  });

  it('getOptOutDigest surfaces the queued human task with its playbook', async () => {
    const digest = await svc.getOptOutDigest();
    const item = digest.items.find((i) => i.brokerId === brokerId);
    expect(item).toBeTruthy();
    expect(item.playbook).toEqual(['step 1']);
    expect(item.optoutUrl).toBe('https://test-optout.example/optout');
  });

  it('checks a web-form request marked done once the submission recheck is due', async () => {
    const kase = await brokers.getCaseForBroker(brokerId);
    const submitted = await brokers.transitionCase(kase.id, 'submitted', { now: new Date('2026-01-02T00:00:00Z') });
    const probed = [];
    const removalProbe = async (broker) => {
      probed.push(broker.id);
      return { verdict: 'not_found' };
    };
    const options = { draftsProvider: async () => drafts, removalProbe };

    await svc.runVerificationPass({ ...options, now: new Date('2026-01-04T23:59:59Z') });
    expect(probed).toEqual([]);
    expect(await brokers.getCaseForBroker(brokerId)).toMatchObject(submitted);

    const result = await svc.runVerificationPass({ ...options, now: new Date('2026-01-05T00:00:00Z') });
    expect(probed).toEqual([brokerId]);
    expect(result.confirmed).toEqual([{ caseId: kase.id, brokerId }]);
    expect((await brokers.getCaseForBroker(brokerId)).state).toBe('confirmed_removed');
  });

  it('verification advances submitted → verification_pending → confirmed_removed', async () => {
    const kase = await brokers.getCaseForBroker(emailBrokerId);
    const draft = drafts.find(d => d.id === kase.evidence.draftId);
    const url = 'https://test-optout.example/confirm?t=1';
    const messagesProvider = async () => ({ messages: [{ id: 'm1', accountId: account.id, labels: ['INBOX'],
      inReplyTo: '<portos-optout-example-attempt@requests.invalid>', date: '2026-01-02T00:01:00Z',
      subject: 'Confirm your opt-out request', bodyText: `Click ${url} to complete your removal.` }] });
    const options = { draftsProvider: async () => drafts, messagesProvider, removalProbe: async () => ({ skipped: true }) };
    expect((await svc.runVerificationPass(options)).advanced).toEqual([]);
    expect((await brokers.getCaseForBroker(emailBrokerId)).state).toBe('optout_in_progress');

    Object.assign(draft, { status: 'sent', sendAttemptId: 'example-attempt',
      sendAttempts: [{ id: 'example-attempt', outcome: 'sent', finishedAt: '2026-01-02T00:00:00Z' }] });
    // A verification read that captured an earlier request cannot apply to this case.
    expect(await brokers.transitionCase(kase.id, 'submitted', {
      expectedState: 'optout_in_progress', expectedDraftId: 'previous-draft',
    })).toMatchObject({ skipped: true });
    const advance = await svc.runVerificationPass(options);
    expect(advance.advanced.some((a) => a.brokerId === emailBrokerId)).toBe(true);
    const persisted = await brokers.getCaseForBroker(emailBrokerId);
    expect(persisted.state).toBe('verification_pending');
    expect(JSON.stringify(persisted.evidence)).not.toContain(url);
    expect(await brokers.revealCaseEvidence(kase.id)).toMatchObject({ sealed: true, evidence: { verification_url: url } });

    // A verifying re-scan that finds nothing → confirmed_removed (only path).
    const confirm = await svc.runVerificationPass({
      messagesProvider: async () => ({ messages: [] }),
      removalProbe: async (broker) => (broker.id === emailBrokerId ? { verdict: 'not_found' } : { skipped: true }),
    });
    expect(confirm.confirmed.some((c) => c.brokerId === emailBrokerId)).toBe(true);
    expect((await brokers.getCaseForBroker(emailBrokerId)).state).toBe('confirmed_removed');
  });

  describe('revoking scan use for the address behind a listing URL', () => {
    let subjectId;
    let nameId;
    let oldAddressId;
    const listingUrl = 'https://test-optout.example/p/Alex-Example/Salem';
    const runOptOut = () => svc.runOptOutPass({ subjectId, runVerification: false, settingsProvider: async () => ({}) });
    const getCase = () => brokers.getCaseForBroker(emailBrokerId, { subjectId });

    beforeEach(async () => {
      subjectId = (await subjects.createSubject({ displayName: 'Example', consentMethod: 'verbal' })).id;
      await subjects.recordConsent({ subjectId, scope: 'broker_optout', method: 'verbal' });
      nameId = (await vault.createVaultRecord({ subjectId, type: 'legal_name', label: 'Legal name', value: 'Alex Example', useForScans: true })).id;
      oldAddressId = (await vault.createVaultRecord({
        subjectId, type: 'address', label: 'Old home', value: 'Salem, OR', status: 'previous', useForScans: true,
      })).id;
      await vault.createVaultRecord({ subjectId, type: 'address', label: 'Home', value: 'Portland, OR', status: 'current', useForScans: true });
    });

    afterEach(async () => {
      if (subjectId) await subjects.deleteSubject(subjectId);
      subjectId = null;
    });

    // `recorded` simulates a case scanned before listing provenance existed.
    it.each([[true], [false]])('withdraws the queued request, clears the sealed evidence and recovers the case (provenance recorded: %s)', async (recorded) => {
      const sources = buildSearchVectors(await vault.listScanEligibleValues({ subjectId })).sources;
      await brokers.recordScanVerdict(emailBrokerId, 'found', {
        subjectId, found: true, scanSources: sources,
        evidence: { listing_urls: [listingUrl], ...(recorded ? { source_record_ids: [nameId, oldAddressId] } : {}) },
      });
      const { submitted: [prepared] } = await runOptOut();
      const queued = await draftStore.getDraft(prepared.draftId);
      expect(queued.body).toContain(listingUrl);
      expect(queued.privacyMeta.vaultRecordIds.includes(oldAddressId)).toBe(recorded);

      await vault.updateVaultRecord(oldAddressId, { useForScans: false });

      expect(await draftStore.getDraft(prepared.draftId)).toBeNull();
      const kase = await getCase();
      expect(kase).toMatchObject({ state: 'found', reason: 'optout_draft_removed' });
      expect(await brokers.revealCaseEvidence(kase.id)).toMatchObject({ sealed: false, evidence: {} });
      const { submitted: [replacement] } = await runOptOut();
      expect((await draftStore.getDraft(replacement.draftId)).body).not.toContain(listingUrl);
    });
  });

  describe('draft recovery through opt-out and verification passes', () => {
    let subjectId;
    let nameId;
    let initialDraftId;
    const originalName = 'Alex Example';
    const correctedName = 'Taylor Example';
    const brokerEmail = 'privacy@test-optout.example';
    const runOptOut = () => svc.runOptOutPass({ subjectId, runVerification: false, settingsProvider: async () => ({}) });
    const getCase = () => brokers.getCaseForBroker(emailBrokerId, { subjectId });

    beforeEach(async () => {
      subjectId = (await subjects.createSubject({ displayName: 'Example', consentMethod: 'verbal' })).id;
      await subjects.recordConsent({ subjectId, scope: 'broker_optout', method: 'verbal' });
      nameId = (await vault.createVaultRecord({
        subjectId, type: 'legal_name', label: 'Legal name', value: originalName, useForScans: true,
      })).id;
      const subjectSources = buildSearchVectors(await vault.listScanEligibleValues({ subjectId })).sources;
      await brokers.recordScanVerdict(emailBrokerId, 'found', { subjectId, found: true, scanSources: subjectSources });
      const { submitted: [prepared] } = await runOptOut();
      initialDraftId = prepared.draftId;
    });

    afterEach(async () => {
      if (subjectId) await subjects.deleteSubject(subjectId);
      subjectId = null;
    });

    it('replaces an erased request with the corrected vault value in the same pass', async () => {
      await vault.updateVaultRecord(nameId, { value: correctedName });
      expect(await draftStore.getDraft(initialDraftId)).toBeNull();
      const { submitted: [replacement] } = await runOptOut();
      expect(replacement.draftId).not.toBe(initialDraftId);
      expect((await draftStore.getDraft(replacement.draftId)).body).toContain(correctedName);
      expect((await draftStore.getDraft(replacement.draftId)).body).not.toContain(originalName);
      expect(await getCase()).toMatchObject({ state: 'optout_in_progress', evidence: { draftId: replacement.draftId } });
    });

    it('keeps an existing unsent request and replaces it after deletion in Comms', async () => {
      expect((await runOptOut()).submitted).toEqual([]);
      expect(await getCase()).toMatchObject({ state: 'optout_in_progress', evidence: { draftId: initialDraftId } });
      expect(await draftStore.deleteDraft(initialDraftId)).toBe(true);
      const { submitted: [replacement] } = await runOptOut();
      expect(replacement.draftId).not.toBe(initialDraftId);
      expect(await getCase()).toMatchObject({ state: 'optout_in_progress', evidence: { draftId: replacement.draftId } });
    });

    it('returns the case to found on withdrawal and waits for renewed consent', async () => {
      await subjects.revokeConsent({ subjectId, scope: 'broker_optout' });
      const reset = await getCase();
      expect(reset).toMatchObject({ state: 'found', reason: 'optout_draft_removed' });
      expect(reset.evidence).not.toHaveProperty('draftId');
      expect(await draftStore.getDraft(initialDraftId)).toBeNull();
      await expect(runOptOut()).rejects.toMatchObject({ code: 'SUBJECT_CONSENT_REQUIRED' });
      expect((await draftStore.listDrafts()).filter(d => d.privacyMeta?.subjectId === subjectId)).toEqual([]);
      await subjects.recordConsent({ subjectId, scope: 'broker_optout', method: 'verbal' });
      const { submitted: [replacement] } = await runOptOut();
      expect(replacement.draftId).not.toBe(initialDraftId);
      expect(await getCase()).toMatchObject({ state: 'optout_in_progress', evidence: { draftId: replacement.draftId } });
    });

    it.each([
      ['the broker alone', {}, true],
      ['an edited recipient', { to: ['other@example.com'] }, false],
      ['an added CC recipient', { cc: ['other@example.com'] }, false],
    ])('retains delivery evidence after erasure only for a send to %s', async (_label, addressing, verified) => {
      await draftStore.updateDraft(initialDraftId, { ...addressing, status: 'approved' });
      const claimed = await draftStore.claimDraftForSend(initialDraftId);
      try {
        await draftStore.finishDraftSend(initialDraftId, claimed.sendAttemptId, true);
      } finally {
        draftStore.releaseDraftSend(initialDraftId, claimed.sendAttemptId);
      }
      await vault.updateVaultRecord(nameId, { value: correctedName });
      const redacted = await draftStore.getDraft(initialDraftId);
      expect(redacted).toMatchObject({
        privacyErased: true, status: 'sent', to: verified ? [brokerEmail] : [], cc: [],
        subject: draftStore.PRIVACY_DRAFT_SUBJECT_REDACTION_NOTICE, body: draftStore.PRIVACY_DRAFT_REDACTION_NOTICE,
      });
      if (verified) {
        expect(redacted.privacyMeta).toEqual({ caseId: (await getCase()).id, subjectId });
        expect(redacted.sendVia).toBe('api');
      } else {
        expect(redacted).not.toHaveProperty('privacyMeta');
      }
      const verification = { subjectId, removalProbe: async () => ({ skipped: true }) };
      await svc.runVerificationPass({ ...verification, messagesProvider: async () => ({ messages: [] }) });
      expect((await getCase()).state).toBe(verified ? 'submitted' : 'optout_in_progress');
      const reply = {
        id: 'example-reply', accountId: account.id, labels: ['INBOX'],
        inReplyTo: optOutMessageId(claimed.sendAttemptId), date: new Date().toISOString(),
        subject: 'Confirm your opt-out request', bodyText: 'Click https://test-optout.example/confirm to complete your removal.',
      };
      await svc.runVerificationPass({ ...verification, messagesProvider: async () => ({ messages: [reply] }) });
      expect((await getCase()).state).toBe(verified ? 'verification_pending' : 'optout_in_progress');
    });
  });
});
