/**
 * Pure-logic + injectable-dep tests for the opt-out automation engine
 * (issue #2145): disclosure guardrail, lane selection, template rendering,
 * anti-phishing verification scoring, planner ordering, and the lane/run-loop
 * wiring. No network / DB — privacyBrokers transitions + the message/vault/scan
 * services are mocked so the orchestration is exercised without Postgres.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const transitionCase = vi.fn(async (id, to, patch) => ({ id, state: to, ...patch }));
const listBrokers = vi.fn(async () => []);
const listBrokerCases = vi.fn(async () => []);
const getBroker = vi.fn(async () => null);

vi.mock('./privacyBrokers.js', () => ({
  transitionCase,
  listBrokers,
  listBrokerCases,
  listOptOutDraftCases: async () => [],
  getBroker,
  getCaseForBroker: vi.fn(async () => null),
}));
vi.mock('./privacyVault.js', () => ({ listScanEligibleValues: vi.fn(async () => []) }));
// Exercise the real purpose checks, revocation and subject queue against synthetic grants.
const withdrawn = new Set();
const query = vi.fn(async (sql, [id, scope]) => {
  if (sql.includes('FROM privacy_subjects')) return { rows: [{ id }] };
  const key = `${id}/${scope}`;
  if (sql.includes('UPDATE privacy_consents')) {
    withdrawn.add(key);
    return { rows: [{ revoked_at: 'now' }] };
  }
  if (sql.includes('SELECT 1 FROM privacy_consents')) return { rows: withdrawn.has(key) ? [] : [{}] };
  throw new Error('Unexpected privacy test query');
});
vi.mock('../../lib/db.js', async importOriginal => ({ ...await importOriginal(), query }));
const createDraft = vi.fn(async (d) => ({ id: 'draft-1', status: 'draft', ...d }));
const approveDraft = vi.fn(async () => ({ id: 'draft-1', status: 'approved' }));
vi.mock('../messageDrafts.js', () => ({ createDraft, approveDraft, listDrafts: vi.fn(async () => []), erasePrivacyDrafts: vi.fn(async () => ({})) }));
vi.mock('../messageAccounts.js', () => ({ listAccounts: vi.fn(async () => [{ id: 'acct-1', type: 'gmail', canSend: true }]) }));
vi.mock('../messageSync.js', () => ({ getMessages: vi.fn(async () => ({ messages: [] })) }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({ privacy: { recheck: {} } })) }));

const {
  DISCLOSURE_ALLOWLIST, buildDisclosureSelection, vaultRecordIdsForDisclosure, computeDisclosedFields,
  chooseLane, chooseEmailTemplate, fillTemplate, renderOptOutEmail,
  brokerDomains, scoreVerificationEmail, planOptOutActions,
  emailLane, webFormLane, runOptOutPass, runVerificationPass, getOptOutDigest,
} = await import('./privacyOptOut.js');
const { probeBroker, scanBroker, buildSearchVectors } = await import('./privacyScan.js');
const { revokeConsent } = await import('./privacySubjects.js');
const settings = await import('../settings.js');

beforeEach(() => {
  vi.clearAllMocks();
  withdrawn.clear();
  transitionCase.mockImplementation(async (id, to, patch) => ({ id, state: to, ...patch }));
  listBrokers.mockResolvedValue([]);
  listBrokerCases.mockResolvedValue([]);
  getBroker.mockResolvedValue(null);
  createDraft.mockImplementation(async (d) => ({ id: 'draft-1', status: 'draft', ...d }));
  settings.getSettings.mockResolvedValue({ privacy: { recheck: {} } });
});

const SCAN_VALUES = [
  { type: 'legal_name', value: 'Jane Q Doe' },
  { type: 'email', value: 'jane@example.com' },
  { type: 'phone', value: '+1 503 555 0100' },
  { type: 'address', value: '1 Oak Ave, Portland, OR 97201', status: 'current' },
];

describe('buildDisclosureSelection — payload allowlist', () => {
  it('populates only allowlisted keys from vault scan values', () => {
    const { payload: p } = buildDisclosureSelection(SCAN_VALUES);
    expect(p).toEqual({ full_name: 'Jane Q Doe', email: 'jane@example.com', phone: '+1 503 555 0100', city: 'Portland', state: 'OR' });
    for (const k of Object.keys(p)) expect(DISCLOSURE_ALLOWLIST).toContain(k);
  });
  it('prefers a current address for city/state', () => {
    const { payload: p } = buildDisclosureSelection([
      { type: 'legal_name', value: 'A B' },
      { type: 'address', value: 'Salem, OR', status: 'previous' },
      { type: 'address', value: 'Austin, TX', status: 'current' },
    ]);
    expect(p.city).toBe('Austin');
    expect(p.state).toBe('TX');
  });
  it('includes dob only when present as a scan value', () => {
    const { payload: p } = buildDisclosureSelection([...SCAN_VALUES, { type: 'dob', value: '1990-01-01' }]);
    expect(p.dob).toBe('1990-01-01');
  });
});

describe('computeDisclosedFields — allowlist ∩ broker ∩ available', () => {
  const payload = { full_name: 'Jane Q Doe', email: 'jane@example.com', phone: '1', city: 'Portland', state: 'OR' };
  it('intersects the fixed allowlist with the broker declared fields we hold', () => {
    const broker = { disclosureFields: ['full_name', 'city', 'state', 'email', 'listing_url'] };
    expect(computeDisclosedFields(broker, payload)).toEqual(['full_name', 'email', 'city', 'state']);
  });
  it('adds listing_url only when the case has one', () => {
    const broker = { disclosureFields: ['full_name', 'listing_url'] };
    expect(computeDisclosedFields(broker, payload)).toEqual(['full_name']);
    expect(computeDisclosedFields(broker, payload, { listingUrls: ['https://x/1'] })).toEqual(['full_name', 'listing_url']);
  });
  it('never emits a field outside the allowlist even if the broker asks', () => {
    const broker = { disclosureFields: ['full_name', 'ssn', 'passport', 'mothers_maiden'] };
    const withEvil = { ...payload, ssn: '123', passport: 'X' };
    expect(computeDisclosedFields(broker, withEvil)).toEqual(['full_name']);
  });
});

describe('chooseLane', () => {
  it('email method with an address → email', () => {
    expect(chooseLane({ optout: { method: 'email', email: 'p@b.com' } })).toBe('email');
  });
  it('web_form method with a url → web_form', () => {
    expect(chooseLane({ optout: { method: 'web_form', url: 'https://b.com/optout' } })).toBe('web_form');
  });
  it('anti-bot walled form with an email fallback → email', () => {
    expect(chooseLane({ antibot: true, optout: { method: 'web_form', url: 'https://b.com/o', email: 'p@b.com' } })).toBe('email');
  });
  it('no channel → human', () => {
    expect(chooseLane({ optout: { method: 'fax' } })).toBe('human');
  });
});

describe('chooseEmailTemplate', () => {
  it('CA-address subject → ccpa', () => {
    expect(chooseEmailTemplate({ optout: { notes: '' } }, { state: 'CA' })).toBe('ccpa');
  });
  it('gdpr note wins', () => {
    expect(chooseEmailTemplate({ optout: { notes: 'Use the GDPR lane' } })).toBe('gdpr');
  });
  it('default generic', () => {
    expect(chooseEmailTemplate({ optout: { notes: '' } }, { state: 'OR' })).toBe('generic');
  });
});

describe('fillTemplate + renderOptOutEmail', () => {
  it('fills tokens and collapses unknowns', () => {
    expect(fillTemplate('Hi {{a}} / {{missing}}', { a: 'X' })).toBe('Hi X / ');
  });
  it('splits subject from body and injects disclosure', async () => {
    const templateLoader = async () => 'Subject: Opt-out for {{fullName}}\n\nBody\n{{disclosedSummary}}\n';
    const out = await renderOptOutEmail({
      broker: { name: 'Spokeo', disclosureFields: ['full_name', 'email'] },
      payload: { full_name: 'Jane Q Doe', email: 'jane@example.com' },
      disclosedFields: ['full_name', 'email'],
      templateLoader,
      now: new Date('2026-07-08T00:00:00Z'),
    });
    expect(out.subject).toBe('Opt-out for Jane Q Doe');
    expect(out.body).toContain('Full name: Jane Q Doe');
    expect(out.body).toContain('Email: jane@example.com');
    expect(out.body).not.toMatch(/^Subject:/m);
  });

  const tpl = async () => 'Subject: Opt-out for {{fullName}}\n\n{{disclosedSummary}}\n{{listingSection}}\nRegards,\n{{fullName}}\n';
  const base = {
    broker: { name: 'B' },
    payload: { full_name: 'Jane Q Doe', email: 'jane@example.com' },
    listingUrls: ['https://b.example/p/jane-doe'],
    templateLoader: tpl,
  };

  it('omits listing URLs when listing_url is not disclosed', async () => {
    const out = await renderOptOutEmail({ ...base, disclosedFields: ['full_name', 'email'] });
    expect(out.body).not.toContain('b.example');
  });
  it('renders listing URLs exactly once when listing_url is disclosed', async () => {
    const out = await renderOptOutEmail({ ...base, disclosedFields: ['full_name', 'listing_url'] });
    expect(out.body.split('https://b.example/p/jane-doe')).toHaveLength(2);
  });
  it('withholds the legal name from subject and signature when full_name is not disclosed', async () => {
    const out = await renderOptOutEmail({ ...base, disclosedFields: ['email'] });
    expect(out.subject).toBe('Opt-out for the requesting individual');
    expect(out.body).not.toContain('Jane');
    expect(out.body).toContain('the requesting individual');
  });
});

describe('brokerDomains + scoreVerificationEmail (anti-phishing)', () => {
  const broker = { urls: { home: 'https://www.spokeo.com' }, optout: { url: 'https://www.spokeo.com/optout', email: 'privacy@spokeo.com' } };
  it('collects the broker domains', () => {
    expect(brokerDomains(broker)).toContain('spokeo.com');
  });
  it('collects only normalized hostnames from valid HTTP(S) broker URLs', () => {
    expect(brokerDomains({
      urls: {
        home: 'https://WWW.Broker.example.:443?locale=en',
        lookup: 'http://lookup.example:8080#search',
        other: 'ftp://files.example',
      },
      optout: { url: 'https://user:secret@private.example/optout' },
    })).toEqual(['broker.example', 'lookup.example']);
  });
  it('trusts a confirmation email with a matching link domain', () => {
    const msg = { subject: 'Confirm your opt-out', body: 'Please click https://www.spokeo.com/confirm?t=abc to complete your removal.' };
    const s = scoreVerificationEmail(msg, broker);
    expect(s.isConfirmation).toBe(true);
    expect(s.verificationUrl).toContain('spokeo.com/confirm');
  });
  it('rejects a look-alike phishing domain', () => {
    const msg = { subject: 'Confirm your opt-out', body: 'Click https://spokeo-confirm.evil.com/x to complete.' };
    const s = scoreVerificationEmail(msg, broker);
    expect(s.isConfirmation).toBe(false);
    expect(s.reason).toBe('no_domain_match');
  });
  it.each([
    'https://unrelated.example?.broker.example',
    'https://unrelated.example#.broker.example',
    'https://unrelated.example\\.broker.example',
    'https://broker.example@unrelated.example/confirm',
    'https://user:secret@mail.broker.example/confirm',
    'https://mail.broker.example:99999/confirm',
  ])('rejects an untrusted verification URL (%s)', (url) => {
    const result = scoreVerificationEmail(
      { subject: 'Confirm your opt-out', body: `Click ${url} to complete.` },
      { urls: { home: 'https://broker.example' } },
    );
    expect(result).toMatchObject({
      isConfirmation: false, hasVerificationLink: false, verificationUrl: null, reason: 'no_domain_match',
    });
  });
  it('retains the original body URL for a trusted subdomain with a port', () => {
    const url = 'https://mail.broker.example:443/confirm?t=abc';
    const result = scoreVerificationEmail(
      { subject: 'Confirm your opt-out', body: `Click ${url} to complete.` },
      { urls: { home: 'https://www.broker.example.:8443?locale=en' } },
    );
    expect(result).toMatchObject({ isConfirmation: true, hasVerificationLink: true, verificationUrl: url });
  });
  it('counts a trusted subject link as confirmation evidence without returning it as an action', () => {
    const result = scoreVerificationEmail(
      { subject: 'Confirm your opt-out at https://www.spokeo.com/confirm', body: 'Click to complete.' },
      broker,
    );
    expect(result).toMatchObject({ isConfirmation: true, hasVerificationLink: false, verificationUrl: null });
  });
  it('rejects a matching-domain email that is not a confirmation', () => {
    const msg = { subject: 'Your weekly newsletter', body: 'News from https://www.spokeo.com/blog' };
    expect(scoreVerificationEmail(msg, broker).isConfirmation).toBe(false);
  });
});

describe('planOptOutActions ordering', () => {
  it('cluster parents first, then found before indirect, then by name', () => {
    const cwb = [
      { case: { state: 'indirect_exposure' }, broker: { name: 'Zeta', clusterParent: null } },
      { case: { state: 'found' }, broker: { name: 'Beta', clusterParent: 'parent' } },
      { case: { state: 'found' }, broker: { name: 'Alpha', clusterParent: null } },
    ];
    const { submit } = planOptOutActions(cwb);
    expect(submit.map((s) => s.broker.name)).toEqual(['Alpha', 'Zeta', 'Beta']);
  });
  it('splits verify-poll states out', () => {
    const cwb = [
      { case: { state: 'submitted' }, broker: { name: 'A' } },
      { case: { state: 'found' }, broker: { name: 'B' } },
    ];
    const { submit, verify } = planOptOutActions(cwb);
    expect(submit).toHaveLength(1);
    expect(verify).toHaveLength(1);
  });
});

describe('buildDisclosureSelection', () => {
  const vals = [
    { id: 'n1', type: 'legal_name', value: 'Jane Q Doe', status: 'current' },
    { id: 'e1', type: 'email', value: 'jane@example.com', status: 'current' },
    { id: 'a-old', type: 'address', value: '1 Elm St, Salem, OR 97301', status: 'previous' },
    { id: 'a-cur', type: 'address', value: '1 Main St, Portland, OR 97201', status: 'current' },
  ];
  it('builds the allowlisted payload and maps each field to its source record', () => {
    const { payload, sources } = buildDisclosureSelection(vals);
    expect(payload).toEqual({ full_name: 'Jane Q Doe', email: 'jane@example.com', city: 'Portland', state: 'OR' });
    expect(sources).toEqual({ full_name: 'n1', email: 'e1', city: 'a-cur', state: 'a-cur' });
  });
  it('returns only the deduplicated ids of disclosed fields', () => {
    const { sources } = buildDisclosureSelection(vals);
    expect(vaultRecordIdsForDisclosure(sources, ['city', 'state', 'full_name', 'listing_url'])).toEqual(['a-cur', 'n1']);
  });
  it('adds the records a listing URL was built from only when listing_url is disclosed', () => {
    const { sources } = buildDisclosureSelection(vals);
    expect(vaultRecordIdsForDisclosure(sources, ['full_name', 'listing_url'], ['a-old', 'n1'])).toEqual(['n1', 'a-old']);
    expect(vaultRecordIdsForDisclosure(sources, ['full_name'], ['a-old'])).toEqual(['n1']);
    expect(vaultRecordIdsForDisclosure(sources, ['full_name', 'listing_url'], undefined)).toEqual(['n1']);
  });
});

describe('emailLane', () => {
  const broker = { id: 'mylife', name: 'MyLife', optout: { method: 'email', email: 'privacy@mylife.com' }, disclosureFields: ['full_name', 'email'] };
  const payload = { full_name: 'Jane Q Doe', email: 'jane@example.com' };
  it('creates a draft locked to the broker address and keeps the case in progress', async () => {
    const res = await emailLane(broker, { id: 'c1', subjectId: 'sub-1' }, { disclosedFields: ['full_name', 'email'], payload, vaultRecordIds: ['n1', 'e1'], autoApprove: false });
    expect(res.outcome).toBe('optout_in_progress');
    expect(createDraft.mock.calls.at(-1)[0].privacyMeta).toEqual({ subjectId: 'sub-1', vaultRecordIds: ['n1', 'e1'], caseId: 'c1' });
    expect(createDraft).toHaveBeenCalledWith(expect.objectContaining({ to: ['privacy@mylife.com'], generatedBy: 'privacy-optout' }));
    expect(approveDraft).not.toHaveBeenCalled();
    const states = transitionCase.mock.calls.map((c) => c[1]);
    expect(states).toEqual(['optout_in_progress']);
  });
  it('auto-approve approves the draft but never sends it', async () => {
    approveDraft.mockClear();
    const res = await emailLane(broker, { id: 'c1' }, { disclosedFields: ['full_name', 'email'], payload, autoApprove: true });
    expect(approveDraft).toHaveBeenCalledWith('draft-1');
    expect(res).toMatchObject({ outcome: 'optout_in_progress', autoApproved: true });
    expect(res).not.toHaveProperty('sent');
    const evidence = transitionCase.mock.calls.at(-1)[2].evidence;
    expect(evidence).toMatchObject({ autoApproved: true });
    expect(evidence).not.toHaveProperty('sent');
  });
  it.each([
    ['an Outlook account drafts over the browser transport', [{ id: 'outlook-1', type: 'outlook', canSend: true }], 'outlook-1', 'playwright'],
    ['Gmail is preferred over a browser-delivered account', [{ id: 'outlook-1', type: 'outlook', canSend: true }, { id: 'gmail-1', type: 'gmail', canSend: true }], 'gmail-1', 'api']
  ])('%s', async (_label, accounts, accountId, sendVia) => {
    await emailLane(broker, { id: 'c1' }, { disclosedFields: ['full_name', 'email'], payload, accountsProvider: async () => accounts });
    expect(createDraft).toHaveBeenCalledWith(expect.objectContaining({ accountId, sendVia }));
  });
  it('never drafts a broker email from a Teams chat', async () => {
    createDraft.mockClear();
    const res = await emailLane(broker, { id: 'c1' }, { disclosedFields: ['full_name', 'email'], payload, accountsProvider: async () => [{ id: 'teams-1', type: 'teams', canSend: true }] });
    expect(res).toMatchObject({ outcome: 'account_required' });
    expect(createDraft).not.toHaveBeenCalled();
  });
  it('queues a human task when the broker has no email', async () => {
    const res = await emailLane({ id: 'x', optout: {} }, { id: 'c1' }, { disclosedFields: ['full_name'], payload });
    expect(res.outcome).toBe('human_task_queued');
  });
});

describe('webFormLane', () => {
  const broker = { id: 'spokeo', name: 'Spokeo', optout: { method: 'web_form', url: 'https://www.spokeo.com/optout', playbook: ['step 1'] }, disclosureFields: ['full_name', 'email', 'listing_url'] };
  it('always queues a human task with the playbook and never submits', async () => {
    const res = await webFormLane(broker, { id: 'c1' }, { disclosedFields: ['full_name'] });
    expect(res.outcome).toBe('human_task_queued');
    expect(transitionCase).toHaveBeenCalledWith('c1', 'human_task_queued', expect.objectContaining({
      channel: 'web_form', reason: 'manual_submit_required',
      evidence: expect.objectContaining({ playbook: ['step 1'], requires: 'manual_submit' }),
    }));
    expect(transitionCase.mock.calls.map((c) => c[1])).not.toContain('submitted');
  });
  it('records no_optout_url when the broker has no form URL', async () => {
    await webFormLane({ id: 'x', optout: {} }, { id: 'c1' }, { disclosedFields: ['full_name'] });
    expect(transitionCase).toHaveBeenCalledWith('c1', 'human_task_queued', expect.objectContaining({ reason: 'no_optout_url' }));
  });
});

describe('runOptOutPass', () => {
  it('aborts when there is no scan-eligible name', async () => {
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValueOnce([]);
    const res = await runOptOutPass({ runVerification: false });
    expect(res.reason).toBe('no_disclosure_identity');
  });
  it('routes a found email-broker through the email lane', async () => {
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokers.mockResolvedValue([{ id: 'mylife', name: 'MyLife', optout: { method: 'email', email: 'privacy@mylife.com' }, disclosureFields: ['full_name', 'email'], clusterParent: null }]);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: 'mylife', state: 'found', evidence: {} }]);
    const res = await runOptOutPass({ runVerification: false });
    expect(res.submitted[0].lane).toBe('email');
    expect(res.submitted[0].outcome).toBe('optout_in_progress');
  });
  it('cites the address behind a listing URL even when the disclosure picks a different one', async () => {
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue([
      { id: 'n1', type: 'legal_name', value: 'Jane Q Doe' },
      { id: 'a-old', type: 'address', value: '1 Elm St, Salem, OR 97301', status: 'previous' },
      { id: 'a-cur', type: 'address', value: '1 Oak Ave, Portland, OR 97201', status: 'current' },
    ]);
    listBrokers.mockResolvedValue([{ id: 'peekyou', name: 'PeekYou', optout: { method: 'email', email: 'privacy@peekyou.example' }, disclosureFields: ['full_name', 'listing_url'], clusterParent: null }]);
    listBrokerCases.mockResolvedValue([{
      id: 'c1', brokerId: 'peekyou', state: 'found', evidence: {},
      identity: { listing_urls: ['https://peekyou.example/Jane-Doe/OR'], source_record_ids: ['n1', 'a-old'] },
    }]);
    createDraft.mockClear();
    await runOptOutPass({ runVerification: false });
    expect(createDraft.mock.calls.at(-1)[0].privacyMeta.vaultRecordIds).toEqual(['n1', 'a-old']);
  });
  it('reads the auto-approve toggle from settings', async () => {
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    settings.getSettings.mockResolvedValue({ privacy: { recheck: { autoApproveOptOutEmails: true } } });
    listBrokers.mockResolvedValue([]);
    listBrokerCases.mockResolvedValue([]);
    const res = await runOptOutPass({ runVerification: false });
    expect(res.autonomy).toEqual({ autoApprove: true });
  });
});

describe('runVerificationPass', () => {
  const dueAt = '2026-01-05T00:00:00Z';
  const kase = { id: 'case-1', brokerId: 'broker', subjectId: 'subject-1', channel: 'email', state: 'submitted',
    nextRecheckAt: dueAt, evidence: { draftId: 'draft-1', to: 'broker@example.com' } };
  const draft = {
    id: 'draft-1', generatedBy: 'privacy-optout', sendVia: 'api', status: 'sent', accountId: 'acct-1', to: ['broker@example.com'], cc: [],
    privacyMeta: { caseId: 'case-1', subjectId: 'subject-1' }, sendAttemptId: 'attempt-1',
    sendAttempts: [{ id: 'attempt-1', outcome: 'sent', finishedAt: '2026-01-02T00:00:00Z' }],
  };
  const confirmation = {
    id: 'm1', accountId: 'acct-1', labels: ['INBOX'], inReplyTo: '<portos-optout-attempt-1@requests.invalid>',
    date: '2026-01-02T00:01:00Z', subject: 'Confirm your opt-out', bodyText: 'Click https://example.com/confirm?t=token to complete removal.',
  };
  async function verifyEmail({ cases = [kase], drafts = [draft], messages = [confirmation] } = {}) {
    getBroker.mockResolvedValue({ id: 'broker', urls: { home: 'https://example.com' } });
    listBrokerCases.mockResolvedValueOnce(cases).mockResolvedValueOnce([]);
    const messagesProvider = vi.fn(async () => ({ messages }));
    const now = new Date('2026-01-02T01:00:00Z');
    const result = await runVerificationPass({ now, draftsProvider: async () => drafts, messagesProvider });
    return { result, messagesProvider };
  }

  it('seals only the direct confirmation of the delivered request, even with a second request at the same broker', async () => {
    const otherCase = { ...kase, id: 'case-2', subjectId: 'subject-2', evidence: { ...kase.evidence, draftId: 'draft-2' } };
    const otherDraft = { ...draft, id: 'draft-2', privacyMeta: { caseId: 'case-2', subjectId: 'subject-2' },
      sendAttemptId: 'attempt-2', sendAttempts: [{ ...draft.sendAttempts[0], id: 'attempt-2' }] };
    const { result, messagesProvider } = await verifyEmail({ cases: [otherCase, kase], drafts: [draft, otherDraft] });
    expect(messagesProvider.mock.calls).toEqual([[{ accountId: 'acct-1', limit: 200 }]]);
    expect(result.advanced).toEqual([{ caseId: kase.id, brokerId: kase.brokerId }]);
    expect(transitionCase.mock.calls).toEqual([[kase.id, 'verification_pending', expect.objectContaining({
      evidence: { ...kase.evidence, verification: { messageId: 'm1', score: 1 }, verification_url: 'https://example.com/confirm?t=token' },
    })]]);
  });

  it.each([
    ['unsent draft', { drafts: [{ ...draft, status: 'approved' }] }],
    ['unreconciled attempt', { drafts: [{ ...draft, sendAttempts: [{ ...draft.sendAttempts[0], outcome: 'delivery_unknown' }] }] }],
    ['browser delivery', { drafts: [{ ...draft, sendVia: 'playwright' }] }],
    ['redirected recipient', { drafts: [{ ...draft, to: ['other@example.com'] }] }],
    ['legacy case', { cases: [{ ...kase, evidence: {} }] }],
    ['wrong subject', { cases: [{ ...kase, subjectId: 'subject-2' }] }],
    ['wrong case', { cases: [{ ...kase, id: 'case-2' }] }],
    ['stale reply', { messages: [{ ...confirmation, date: '2026-01-01T23:59:59Z' }] }],
    ['undated reply', { messages: [{ ...confirmation, date: null }] }],
    ['other account', { messages: [{ ...confirmation, accountId: 'acct-2' }] }],
    ['another request', { messages: [{ ...confirmation, inReplyTo: '<portos-optout-attempt-2@requests.invalid>' }] }],
    ['uncorrelated message', { messages: [{ ...confirmation, inReplyTo: '' }] }],
    ['outbound message', { messages: [{ ...confirmation, labels: ['INBOX', 'SENT'] }] }],
    ['foreign link', { messages: [{ ...confirmation, bodyText: 'Click https://other.example/confirm' }] }],
  ])('leaves the case and evidence unchanged for %s', async (_label, options) => {
    const { result } = await verifyEmail(options);
    expect(result.advanced).toEqual([]);
    expect(transitionCase).not.toHaveBeenCalled();
  });
  it.each([
    ['a browser-sent request', { ...draft, sendVia: 'playwright' }],
    ['a Gmail API request without a threaded reply', draft],
  ])('checks removal for %s once its recheck is due', async (_label, sentDraft) => {
    getBroker.mockResolvedValue({ id: kase.brokerId });
    listBrokerCases.mockResolvedValue([kase]);
    const messagesProvider = vi.fn(async () => ({ messages: [] }));
    const removalProbe = vi.fn(async () => ({ verdict: 'not_found' }));
    const options = { draftsProvider: async () => [sentDraft], messagesProvider, removalProbe };

    await runVerificationPass({ ...options, now: new Date('2026-01-04T23:59:59Z') });
    expect(removalProbe).not.toHaveBeenCalled();
    const result = await runVerificationPass({ ...options, now: new Date(dueAt) });

    expect(removalProbe).toHaveBeenCalledTimes(1);
    expect(messagesProvider).toHaveBeenCalledTimes(sentDraft.sendVia === 'api' ? 2 : 0);
    expect(result.confirmed).toEqual([{ caseId: kase.id, brokerId: kase.brokerId }]);
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith(kase.id, 'confirmed_removed', expect.objectContaining({ viaRescan: true }));
  });
  it.each([
    [2, 'awaiting_processing', undefined, []],
    [1, 'human_task_queued', 'optout_unfulfilled', [{ caseId: kase.id, brokerId: kase.brokerId }]],
  ])('counts the first still-listed submitted probe with a limit of %i', async (limit, state, reason, unfulfilled) => {
    const now = new Date(dueAt);
    getBroker.mockResolvedValue({ id: kase.brokerId });
    listBrokerCases.mockResolvedValue([kase]);
    const removalProbe = vi.fn(async () => ({ verdict: 'found' }));

    const result = await runVerificationPass({ now, maxVerificationRechecks: limit, removalProbe });

    expect(removalProbe).toHaveBeenCalledTimes(1);
    expect(result.unfulfilled).toEqual(unfulfilled);
    const evidence = { ...kase.evidence, verificationRechecks: 1 };
    const patch = reason ? { reason, evidence: { ...evidence, unfulfilledAt: now.toISOString() }, now } : { evidence, now };
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith(kase.id, state, patch);
  });
  it('confirms removal only when a read-only re-scan returns not_found', async () => {
    const broker = { id: 'spokeo', urls: { search: 'https://www.spokeo.com/{firstName}-{lastName}/{state}' } };
    getBroker.mockResolvedValue(broker);
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokerCases
      .mockResolvedValueOnce([]) // no submitted
      .mockResolvedValueOnce([{ id: 'c2', brokerId: 'spokeo', state: 'awaiting_processing', evidence: {} }]);
    const res = await runVerificationPass({
      probeDeps: {
        fetchImpl: async () => ({ status: 200, text: async () => 'Loading…' }),
        browserFetch: async () => ({ status: 200, text: 'No results found' }),
        urlSafe: async () => true,
      },
    });
    expect(res.confirmed).toHaveLength(1);
    expect(transitionCase).toHaveBeenCalledWith('c2', 'confirmed_removed', expect.objectContaining({ viaRescan: true }));
  });
  it.each([
    ['HTTP 429', 429, 'Try again later', null, false],
    ['HTTP 400', 400, 'Bad request', null, false],
    ['HTTP 206', 206, 'No results found', null, false],
    ['unavailable browser', 200, 'Loading…', null, true],
    ['rendered loading shell', 200, 'Loading…', { status: 200, text: 'Results for your search\nLoading…' }, true],
    ['rendered HTTP error', 200, 'Loading…', { status: 503, text: 'No results found' }, true],
    ['unknown browser status', 200, 'Loading…', { text: 'No results found' }, true],
    ['loading shell with embedded empty-state copy', 200, '<script>const empty = "No results found"</script><main>Loading…</main>', null, true],
    ['unrecognized HTTP 200 page', 200, 'Welcome to our directory. '.repeat(30), null, false],
  ])('preserves pending cases and recheck limits after %s', async (_label, status, html, rendered, browsed) => {
    const broker = { id: 'spokeo', urls: { search: 'https://broker.example.com/{firstName}-{lastName}/{state}' } };
    getBroker.mockResolvedValue(broker);
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokerCases.mockResolvedValue(['submitted', 'verification_pending', 'awaiting_processing'].map(state => ({
      id: state, brokerId: broker.id, state, nextRecheckAt: dueAt,
      evidence: { verificationRechecks: 2, listing_urls: ['https://broker.example.com/listing'] },
    })));
    const browserFetch = vi.fn(async () => rendered);
    const result = await runVerificationPass({
      now: new Date(dueAt), maxVerificationRechecks: 3,
      probeDeps: { fetchImpl: async () => ({ status, text: async () => html }), browserFetch, urlSafe: async () => true },
    });

    expect(browserFetch).toHaveBeenCalledTimes(browsed ? 3 : 0);
    expect(transitionCase).not.toHaveBeenCalled();
    expect(result).toEqual({ advanced: [], confirmed: [], unfulfilled: [], reappeared: [] });
  });
  it.each(['found', 'indirect_exposure'])('reopens due removed listings on %s and makes them submittable (#14905)', async (verdict) => {
    const now = new Date('2026-11-04T12:00:00Z');
    const broker = { id: 'spokeo' };
    getBroker.mockResolvedValue(broker);
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValueOnce([{ id: 'name-id', version: '7', type: 'legal_name', value: 'Example Person' }]);
    const kase = { id: 'removed', brokerId: broker.id, state: 'confirmed_removed', nextRecheckAt: now.toISOString(), evidence: { verificationRechecks: 3 } };
    listBrokerCases.mockResolvedValue([kase]);
    const evidence = { listing_urls: ['https://www.spokeo.com/example'], match_basis: 'name_location' };
    const removalProbe = vi.fn(async () => ({ verdict, found: verdict === 'found' ? true : null, evidence }));

    const result = await runVerificationPass({ now, subjectId: 'subject-2', removalProbe });

    expect(result.reappeared).toEqual([{ caseId: 'removed', brokerId: broker.id }]);
    expect(listBrokerCases).toHaveBeenCalledWith({ subjectId: 'subject-2' });
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('removed', 'reappeared', {
      subjectId: 'subject-2', scanSources: [{ id: 'name-id', version: '7' }],
      viaRescan: true, found: verdict === 'found' ? true : null, reason: null,
      evidence: { ...evidence, verificationRechecks: 0 }, now,
    });
    const reopened = await transitionCase.mock.results[0].value;
    expect(planOptOutActions([{ case: reopened, broker }]).submit).toHaveLength(1);
  });
  it('renews a due removed case but skips a future recheck (#14905)', async () => {
    const now = new Date('2026-11-04T12:00:00Z');
    getBroker.mockResolvedValue({ id: 'spokeo' });
    listBrokerCases.mockResolvedValue([
      { id: 'due', brokerId: 'spokeo', state: 'confirmed_removed', nextRecheckAt: '2026-11-03T12:00:00Z' },
      { id: 'future', brokerId: 'spokeo', state: 'confirmed_removed', nextRecheckAt: '2026-11-05T12:00:00Z' },
    ]);
    const removalProbe = vi.fn(async () => ({ verdict: 'not_found' }));

    const result = await runVerificationPass({ now, removalProbe });

    expect(removalProbe).toHaveBeenCalledTimes(1);
    expect(result.confirmed).toEqual([{ caseId: 'due', brokerId: 'spokeo' }]);
    // transitionCase derives the next 30-day deadline from this exact now.
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('due', 'confirmed_removed', {
      viaRescan: true, evidence: { verifiedRemovedAt: now.toISOString() }, now,
    });
  });
  it.each([
    { skipped: true, reason: 'inconclusive' }, { verdict: 'blocked' }, null,
  ])('preserves removed cases on inconclusive probes without renewing verification (#14905): %j', async (probeResult) => {
    getBroker.mockResolvedValue({ id: 'spokeo' });
    // No deadline is treated as due, including legacy cases.
    listBrokerCases.mockResolvedValue([{ id: 'removed', brokerId: 'spokeo', state: 'confirmed_removed' }]);
    const removalProbe = vi.fn(async () => {
      if (!probeResult) throw new Error('network unavailable');
      return probeResult;
    });

    const result = await runVerificationPass({ removalProbe });

    expect(removalProbe).toHaveBeenCalledTimes(1);
    expect(transitionCase).not.toHaveBeenCalled();
    expect(result).toEqual({ advanced: [], confirmed: [], unfulfilled: [], reappeared: [] });
  });
  it.each(['found', 'indirect_exposure'])('increments exposure rechecks for %s (#4020)', async (verdict) => {
    getBroker.mockResolvedValue({ id: 'spokeo', urls: { search: 'https://www.spokeo.com/{firstName}/{state}' } });
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokerCases
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'c3', brokerId: 'spokeo', state: 'verification_pending', evidence: {} }]);
    const removalProbe = vi.fn(async () => ({ verdict, found: verdict === 'found' ? true : null }));
    const res = await runVerificationPass({ removalProbe });
    expect(res.confirmed).toHaveLength(0);
    expect(transitionCase).toHaveBeenCalledWith('c3', 'awaiting_processing', expect.objectContaining({
      evidence: expect.objectContaining({ verificationRechecks: 1 }),
    }));
  });
  it('transitions stranded awaiting_processing cases to human_task_queued with reason optout_unfulfilled after max rechecks (#4020)', async () => {
    getBroker.mockResolvedValue({ id: 'spokeo', urls: { search: 'https://www.spokeo.com/{firstName}/{state}' } });
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokerCases
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'c4', brokerId: 'spokeo', state: 'awaiting_processing', evidence: { verificationRechecks: 2 } }]);
    const removalProbe = vi.fn(async () => ({ verdict: 'found', found: true }));
    const res = await runVerificationPass({ removalProbe, maxVerificationRechecks: 3 });
    expect(res.unfulfilled).toHaveLength(1);
    expect(transitionCase).toHaveBeenCalledWith('c4', 'human_task_queued', expect.objectContaining({
      reason: 'optout_unfulfilled',
      evidence: expect.objectContaining({ verificationRechecks: 3 }),
    }));
  });
});

describe('broker pages that echo the searched name (#25197)', () => {
  const broker = {
    id: 'echo-broker', name: 'Echo Broker', urls: { search: 'https://echo.example/{firstName}-{lastName}/{state}' },
    optout: { method: 'email', email: 'privacy@echo.example' }, disclosureFields: ['full_name', 'email'], clusterParent: null,
  };
  const vectors = buildSearchVectors([
    { type: 'legal_name', value: 'Jane Placeholder' },
    { type: 'email', value: 'jane@example.com' },
    { type: 'address', value: '1 Oak Ave, Sampletown, CA 90000', status: 'current' },
  ]);
  const echoPage = `<html><head><title>Jane Placeholder - People Search</title></head><body><form><input name="q" value="Jane Placeholder"></form><h1>No results found for Jane Placeholder in Sampletown, CA</h1><p>${'Search tips and site copy. '.repeat(30)}</p></body></html>`;
  const probeDeps = { urlSafe: async () => true, fetchImpl: async () => ({ status: 200, text: async () => echoPage }) };

  it('classifies the echoing empty-results page as not_found, so the opt-out pass prepares no draft', async () => {
    const probed = await probeBroker(broker, vectors, { ...probeDeps, subjectId: 'subject-1' });
    expect(probed).toMatchObject({ verdict: 'not_found', found: false });

    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokers.mockResolvedValue([broker]);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: probed.verdict, evidence: {} }]);
    createDraft.mockClear();
    const result = await runOptOutPass({ runVerification: false });
    expect(createDraft).not.toHaveBeenCalled();
    expect(result.submitted).toEqual([]);
  });

  it('confirms a removal from the echoing empty-results page', async () => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue([{ id: 'n1', version: '1', type: 'legal_name', value: 'Jane Placeholder' }, { id: 'a1', version: '1', type: 'address', value: '1 Oak Ave, Sampletown, CA 90000' }]);
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'awaiting_processing', evidence: {} }]);
    const result = await runVerificationPass({ now: new Date('2026-01-05T00:00:00Z'), probeDeps });
    expect(result.confirmed).toEqual([{ caseId: 'c1', brokerId: broker.id }]);
    expect(result.unfulfilled).toEqual([]);
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('c1', 'confirmed_removed', expect.objectContaining({ viaRescan: true }));
  });

  const filler = `<p>${'Search tips and site copy. '.repeat(30)}</p>`;
  const repeatedSearchPages = {
    'could not find': `<div>We could not find Jane Placeholder in Sampletown, CA</div>${filler}`,
    'heading only': `<h1>Jane Placeholder in Sampletown, CA</h1><p>12 results found</p><h3>Alex Sample</h3>${filler}`,
  };
  const serving = (html) => ({ ...probeDeps, fetchImpl: async () => ({ status: 200, text: async () => html }) });

  it.each(Object.entries(repeatedSearchPages))('prepares no draft after scanning a "%s" page (#25308)', async (_label, html) => {
    const probed = await probeBroker(broker, vectors, { ...serving(html), subjectId: 'subject-1' });
    expect(['found', 'indirect_exposure']).not.toContain(probed.verdict);

    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokers.mockResolvedValue([broker]);
    // An inconclusive probe records nothing, so the case stays unscanned.
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: probed.verdict ?? 'unscanned', evidence: {} }]);
    await runOptOutPass({ runVerification: false });
    expect(createDraft).not.toHaveBeenCalled();
  });

  it.each([
    ['could not find', [{ caseId: 'c1', brokerId: 'echo-broker' }]],
    ['heading only', []],
  ])('verifying a "%s" page confirms only an established removal (#25308)', async (label, confirmed) => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue([{ id: 'n1', version: '1', type: 'legal_name', value: 'Jane Placeholder' }, { id: 'a1', version: '1', type: 'address', value: '1 Oak Ave, Sampletown, CA 90000' }]);
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'awaiting_processing', evidence: {} }]);
    const result = await runVerificationPass({ now: new Date('2026-01-05T00:00:00Z'), probeDeps: serving(repeatedSearchPages[label]) });
    expect(result.confirmed).toEqual(confirmed);
    expect(transitionCase).toHaveBeenCalledTimes(confirmed.length);
  });

  it('does not confirm a removal while a second legal name is still listed (#25348)', async () => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue([{ id: 'n1', version: '1', type: 'legal_name', value: 'Jane Placeholder' }, { id: 'n2', version: '1', type: 'legal_name', value: 'Jane Sample' }]);
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'awaiting_processing', evidence: {} }]);
    const listed = `<h1>1 result found</h1><h3>Jane Sample</h3><p>${'Footer copy. '.repeat(60)}</p>`;
    const fetchImpl = async (url) => ({ status: 200, text: async () => (url.includes('Sample') ? listed : echoPage) });
    const result = await runVerificationPass({ now: new Date('2026-01-05T00:00:00Z'), probeDeps: { ...probeDeps, fetchImpl } });
    expect(result.confirmed).toEqual([]);
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('c1', 'awaiting_processing', expect.anything());
  });

  it('does not confirm a removal while the person is still listed under a middle initial (#25307)', async () => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES.map((v) => (v.type === 'legal_name' ? { ...v, value: 'Jane Placeholder' } : v.type === 'address' ? { ...v, value: '1 Oak Ave, Sampletown, CA 90000' } : v)));
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'awaiting_processing', evidence: {} }]);
    const listed = '<h1>1 result found</h1><div><h3>Jane Q Placeholder</h3><p>Sampletown, CA</p></div>';
    const result = await runVerificationPass({
      now: new Date('2026-01-05T00:00:00Z'),
      probeDeps: { ...probeDeps, fetchImpl: async () => ({ status: 200, text: async () => listed }) },
    });
    expect(result.confirmed).toEqual([]);
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('c1', 'awaiting_processing', expect.anything());
  });

  it('does not reopen a confirmed_removed case from the echoing empty-results page', async () => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES.map((v) => (v.type === 'legal_name' ? { ...v, value: 'Jane Placeholder' } : v)));
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'confirmed_removed', nextRecheckAt: '2026-01-05T00:00:00Z', evidence: {} }]);
    const result = await runVerificationPass({ now: new Date('2026-01-05T00:00:00Z'), probeDeps });
    expect(result.reappeared).toEqual([]);
    expect(transitionCase).not.toHaveBeenCalledWith('c1', 'reappeared', expect.anything());
  });
});

describe('getOptOutDigest', () => {
  it('aggregates human-task + blocked cases with playbook + reason', async () => {
    listBrokerCases.mockImplementation(async ({ state } = {}) => {
      if (state === 'human_task_queued') return [{ id: 'h1', brokerId: 'wp', brokerName: 'Whitepages', state, allowedTransitions: ['submitted', 'not_found', 'human_task_queued'], reason: 'auto_submit_disabled', evidence: { optout_url: 'https://wp/o', playbook: ['call back'] } }];
      if (state === 'verification_pending') return [
        { id: 'v1', brokerId: 'ip', brokerName: 'Intelius', state, allowedTransitions: [], identity: { verification_url: 'https://ip/confirm?t=1' } },
        { id: 'v2', brokerId: 'ip', brokerName: 'Intelius', state, allowedTransitions: [], identity: null },
      ];
      if (state === 'blocked') return [{ id: 'b1', brokerId: 'rad', brokerName: 'Radaris', state, allowedTransitions: ['found', 'not_found', 'human_task_queued'], reason: 'antibot_wall', evidence: { match_basis: 'antibot_wall' }, identity: { search_url: 'https://rad/p/Jane/Doe/' } }];
      return [];
    });
    const digest = await getOptOutDigest();
    expect(digest.total).toBe(4);
    expect(digest.humanTasks).toBe(1);
    expect(digest.blocked).toBe(1);
    expect(digest.verifying).toBe(2);
    // Confirmation link is read from sealed identity; null once erased.
    expect(digest.items[2].verificationUrl).toBe('https://ip/confirm?t=1');
    expect(digest.items[3].verificationUrl).toBe(null);
    expect(digest.items[0].playbook).toEqual(['call back']);
    // Server-derived legal moves pass through so the digest strip filters the
    // same as the drawer (issue #2417).
    expect(digest.items[0].allowedTransitions).toEqual(['submitted', 'not_found', 'human_task_queued']);
    expect(digest.items[1].allowedTransitions).toEqual(['found', 'not_found', 'human_task_queued']);
    // Blocked items surface the filled search URL for a manual browser check —
    // decrypted from the case's sealed identity evidence, never read from the
    // plain evidence projection (#8333).
    expect(digest.items[1].searchUrl).toBe('https://rad/p/Jane/Doe/');
    expect(digest.items[0].searchUrl).toBe(null);
    expect(listBrokerCases).toHaveBeenCalledWith(expect.objectContaining({ state: 'blocked', includeIdentity: true }));
  });
});

// ─── Consent gate (issue #3658) ─────────────────────────────────────────────
// NO CONSENT, NO ACTION — carried verbatim from unbroker. The refusal is at the
// SERVICE layer, so a cron / direct API / agent caller is refused exactly like a
// hidden UI button would be. Asserted here, NOT only in a UI test.
describe('consent gate — engine-enforced (#3658, #8332)', () => {
  // Leave the local-vault and read-only scan grants in place.
  const refuse = () => withdrawn.add('subject-2/broker_optout');

  it('runOptOutPass refuses a subject without broker_optout consent, before reading the vault', async () => {
    refuse();
    const vault = await import('./privacyVault.js');
    await expect(runOptOutPass({ subjectId: 'subject-2' }))
      .rejects.toMatchObject({ code: 'SUBJECT_CONSENT_REQUIRED' });
    expect(vault.listScanEligibleValues).not.toHaveBeenCalled();
    expect(listBrokers).not.toHaveBeenCalled();
    expect(transitionCase).not.toHaveBeenCalled();
    expect(createDraft).not.toHaveBeenCalled();
  });

  it('runVerificationPass refuses a subject without broker_optout consent, before reading the ledger', async () => {
    refuse();
    await expect(runVerificationPass({ subjectId: 'subject-2' }))
      .rejects.toMatchObject({ code: 'SUBJECT_CONSENT_REQUIRED' });
    expect(listBrokerCases).not.toHaveBeenCalled();
    expect(transitionCase).not.toHaveBeenCalled();
  });

  it('passes the resolved subject through to the guard and the ledger reads', async () => {
    listBrokerCases.mockResolvedValue([]);
    await runVerificationPass({ subjectId: 'subject-2' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM privacy_consents'), ['subject-2', 'broker_optout']);
    expect(listBrokerCases).toHaveBeenCalledWith({ subjectId: 'subject-2' });
  });
});

describe('consent withdrawal during a broker pass', () => {
  const subjectId = 'subject-2';
  const options = { subjectId, scope: 'broker_optout' };
  const broker = {
    id: 'example', name: 'Example', urls: { search: 'https://broker.example/{first}-{last}' },
    optout: { method: 'email', email: 'privacy@example.com' }, disclosureFields: ['full_name'],
  };
  const vectors = { names: [{ full: 'Example Person', firstName: 'Example', lastName: 'Person' }] };
  const denied = { code: 'SUBJECT_CONSENT_REQUIRED' };

  it('refuses draft publication and the prepared case after revocation during sender lookup', async () => {
    const { listScanEligibleValues } = await import('./privacyVault.js');
    const { listAccounts } = await import('../messageAccounts.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    listBrokers.mockResolvedValue([broker]);
    listBrokerCases.mockResolvedValue([{ id: 'c1', subjectId, brokerId: broker.id, state: 'found' }]);
    const started = Promise.withResolvers();
    const sender = Promise.withResolvers();
    listAccounts.mockImplementationOnce(() => { started.resolve(); return sender.promise; });
    const pass = runOptOutPass({ subjectId, runVerification: false });
    await started.promise;
    await revokeConsent(options);
    sender.resolve([{ id: 'example-account', type: 'gmail', canSend: true }]);
    await expect(pass).rejects.toMatchObject(denied);
    expect(createDraft).not.toHaveBeenCalled();
    expect(approveDraft).not.toHaveBeenCalled();
    expect(transitionCase).not.toHaveBeenCalled();
  });

  it('sweeps a draft only after its associated prepared state has finished publishing', async () => {
    const { erasePrivacyDrafts } = await import('../messageDrafts.js');
    const publishing = Promise.withResolvers();
    const prepared = Promise.withResolvers();
    transitionCase.mockImplementation(async (_id, state) => {
      if (state === 'optout_in_progress') { publishing.resolve(); await prepared.promise; }
      return { state };
    });
    const publication = emailLane(broker, { id: 'c1', subjectId }, {
      disclosedFields: ['full_name'], payload: { full_name: 'Example Person' }, autoApprove: true,
    });
    await publishing.promise;
    const revoke = revokeConsent(options);
    // A second subject can finish while this publication holds its subject queue.
    await revokeConsent({ subjectId: 'subject-3', scope: 'broker_scan' });
    expect(erasePrivacyDrafts).not.toHaveBeenCalled();
    prepared.resolve();
    await publication;
    await revoke;
    expect(erasePrivacyDrafts).toHaveBeenCalledOnce();
  });

  it('lets a dispatched verification finish while refusing the next broker after withdrawal', async () => {
    getBroker.mockImplementation(async id => ({ ...broker, id }));
    listBrokerCases.mockResolvedValue(['first', 'second'].map(id => ({ id, brokerId: id, state: 'verification_pending' })));
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const removalProbe = vi.fn(() => { started.resolve(); return reply.promise; });
    const pass = runVerificationPass({ subjectId, removalProbe });
    await started.promise;
    await revokeConsent(options);
    reply.resolve({ verdict: 'not_found' });
    await expect(pass).rejects.toMatchObject(denied);
    expect(removalProbe).toHaveBeenCalledTimes(1);
    expect(transitionCase).toHaveBeenCalledExactlyOnceWith('first', 'confirmed_removed', expect.anything());
  });

  it.each([false, true])('refuses browser fallback after the exact grant is withdrawn (verification = %s)', async verifyingRemoval => {
    const scope = verifyingRemoval ? 'broker_optout' : 'broker_scan';
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const browserFetch = vi.fn();
    const probeDeps = {
      urlSafe: async () => true, browserFetch,
      fetchImpl: () => { started.resolve(); return reply.promise; },
    };
    const { listScanEligibleValues } = await import('./privacyVault.js');
    listScanEligibleValues.mockResolvedValue(SCAN_VALUES);
    getBroker.mockResolvedValue(broker);
    listBrokerCases.mockResolvedValue([{ id: 'c1', brokerId: broker.id, state: 'verification_pending' }]);
    const pending = verifyingRemoval
      ? runVerificationPass({ subjectId, probeDeps })
      : scanBroker(broker, vectors, { ...probeDeps, subjectId });
    await started.promise;
    await revokeConsent({ subjectId, scope });
    reply.resolve({ status: 403, text: async () => '' });
    await expect(pending).rejects.toMatchObject(denied);
    expect(browserFetch).not.toHaveBeenCalled();

    const fetchImpl = vi.fn(async () => ({ status: 404, text: async () => '' }));
    const deps = { ...probeDeps, fetchImpl, subjectId, verifyingRemoval };
    await probeBroker(broker, vectors, { ...deps, verifyingRemoval: !verifyingRemoval });
    await probeBroker(broker, vectors, { ...deps, subjectId: 'subject-3' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
