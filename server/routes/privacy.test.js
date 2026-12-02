/**
 * Privacy route tests (issue #2140) — service mocked; verifies routing, Zod
 * validation (schema-parity: POST full / PUT partial), the sensitive-type
 * useForScans rejection at the API edge, and that responses pass through the
 * masked service shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

vi.mock('../services/privacy/privacyVault.js', () => ({
  createVaultRecord: vi.fn(async (input) => ({ id: 'c0ffee00-0000-4000-8000-000000000001', type: input.type, label: input.label, maskedValue: '••••' })),
  listVaultRecords: vi.fn(async () => [{ id: 'r1', type: 'email', maskedValue: 'a•••@b.com' }]),
  getVaultRecord: vi.fn(async () => null),
  updateVaultRecord: vi.fn(async (id, patch) => ({ id, ...patch })),
  deleteVaultRecord: vi.fn(async () => ({ ok: true })),
  revealValue: vi.fn(async (id) => ({ id, type: 'email', value: 'plain@example.com' })),
  listScanEligibleValues: vi.fn(async () => [{ type: 'legal_name', value: 'Example Person' }, { type: 'email', value: 'example@example.com' }]),
  getVaultStatus: vi.fn(async () => ({ keyConfigured: true, recordCounts: { email: 1 } })),
}));

const LOGIN_META = { id: 'c0ffee00-0000-4000-8000-0000000000b1', label: 'Example portal', origins: ['https://example.com'], maskedUsername: 'a•••@example.com', hasTotp: true };
vi.mock('../services/privacy/privacyWebsiteLogins.js', () => ({
  createWebsiteLogin: vi.fn(async () => LOGIN_META),
  listWebsiteLogins: vi.fn(async () => [LOGIN_META]),
  updateWebsiteLogin: vi.fn(async (id) => ({ ...LOGIN_META, id })),
  deleteWebsiteLogin: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../services/privacy/privacyOrgs.js', () => ({
  createOrg: vi.fn(async (input) => ({ id: 'c0ffee00-0000-4000-8000-000000000002', name: input.name, trust: input.trust ?? 'trusted' })),
  listOrgs: vi.fn(async () => [{ id: 'o1', name: 'Acme Bank', trust: 'trusted' }]),
  getOrg: vi.fn(async () => null),
  updateOrg: vi.fn(async (id, patch) => ({ id, ...patch })),
  deleteOrg: vi.fn(async () => ({ ok: true })),
  setOrgHoldings: vi.fn(async (id, holdings) => holdings.map((h) => ({ orgId: id, ...h }))),
  getHoldingsForOrg: vi.fn(async () => [{ orgId: 'o1', vaultRecordId: 'v1', vaultMaskedValue: 'a•••@b.com' }]),
  getOrgsBySocialAccounts: vi.fn(async () => [{ socialAccountId: 'acct-1', orgId: 'o1', orgName: 'Acme Bank' }]),
}));

vi.mock('../services/privacy/privacyBrokers.js', () => ({
  listBrokers: vi.fn(async () => [{ id: 'spokeo', name: 'Spokeo', enabled: true }]),
  refreshBrokers: vi.fn(async () => ({ fetched: 3, added: 2, sources: { badbool: { ok: true, count: 2, error: null }, caRegistry: { ok: true, count: 1, error: null } } })),
  listBrokerCases: vi.fn(async () => [{ id: 'case-1', brokerId: 'spokeo', state: 'found' }]),
  getScanStatus: vi.fn(async () => ({ enabledBrokers: 20, caseCounts: { found: 1 }, dueForRecheck: 3 })),
  setBrokerEnabled: vi.fn(async (id, enabled) => ({ id, name: 'Spokeo', enabled })),
  forceRecheckCase: vi.fn(async (id) => ({ id, state: 'found', nextRecheckAt: '2020-01-01T00:00:00.000Z' })),
  transitionCase: vi.fn(async (id, toState) => ({ id, state: toState })),
  revealCaseEvidence: vi.fn(async (id) => ({ caseId: id, sealed: true, evidence: { search_url: 'https://b.example/s' } })),
  clearCaseIdentityEvidence: vi.fn(async (id) => ({ id, state: 'found', identityEvidence: null })),
}));

vi.mock('../services/privacy/privacyRecheckScheduler.js', () => ({
  getPrivacyRecheckStatus: vi.fn(async () => ({
    enabled: false, cronExpression: '0 4 * * 0', autoApproveOptOutEmails: false, autoSubmitWebForms: false, nextRun: null,
  })),
  restartPrivacyRecheckScheduler: vi.fn(async () => {}),
}));

vi.mock('../services/settings.js', () => ({
  getSettings: vi.fn(async () => ({ privacy: { recheck: {} } })),
  updateSettingsWith: vi.fn(async (mutate) => mutate({ privacy: { recheck: {} } })),
}));

vi.mock('../services/privacy/privacyScan.js', async (importOriginal) => ({
  buildSearchVectors: (await importOriginal()).buildSearchVectors,
  runScanPass: vi.fn(async (opts) => ({ scanned: 2, verdicts: { found: 1, not_found: 1 }, skipped: 0, brokers: 20, _opts: opts })),
}));

vi.mock('../services/privacy/privacyOptOut.js', () => ({
  runOptOutPass: vi.fn(async (opts) => ({ submitted: [{ brokerId: 'spokeo', lane: 'email', outcome: 'submitted' }], skipped: 0, verification: { advanced: [], confirmed: [] }, _opts: opts })),
  runVerificationPass: vi.fn(async () => ({ advanced: [{ caseId: 'c1', brokerId: 'spokeo' }], confirmed: [] })),
  getOptOutDigest: vi.fn(async () => ({ total: 1, humanTasks: 1, blocked: 0, items: [{ caseId: 'h1', brokerId: 'wp', state: 'human_task_queued', playbook: ['call back'] }] })),
}));

vi.mock('../services/privacy/privacyChanges.js', () => ({
  declareChange: vi.fn(async (input) => ({ id: 'c0ffee00-0000-4000-8000-000000000003', ...input })),
  listChangeEvents: vi.fn(async () => [{ id: 'ev1', kind: 'address_change', progress: { pending: 1, updated: 0, removed: 0, total: 1 } }]),
  getChange: vi.fn(async () => ({ event: { id: 'ev1' }, progress: { pending: [], updated: [], removed: [] } })),
  markOrgUpdated: vi.fn(async () => ({ pending: [], updated: [{ orgId: 'o1' }], removed: [] })),
  markOrgRemoved: vi.fn(async () => ({ pending: [], updated: [], removed: [{ orgId: 'o1' }] })),
  draftUpdateEmail: vi.fn(async () => ({ draftId: 'draft-1', status: 'draft' })),
}));

// Household subjects (#3658) — mocked so the route layer is exercised without a DB.
const SELF = '00000000-0000-4000-8000-000000000001';
vi.mock('../services/privacy/privacySubjects.js', () => ({
  resolveSubjectId: id => id || SELF,
  assertSubjectConsent: vi.fn(async () => ({ id: SELF })),
  listSubjects: vi.fn(async () => [{ id: SELF, displayName: 'Me', relationship: 'self', isSelf: true, consentCount: 1, recordCount: 2 }]),
  getSubject: vi.fn(async (id) => (id === SELF ? { id, displayName: 'Me', relationship: 'self', isSelf: true } : null)),
  createSubject: vi.fn(async (input) => ({ id: 'c0ffee00-0000-4000-8000-0000000000a1', ...input, isSelf: false })),
  updateSubject: vi.fn(async (id, patch) => ({ id, ...patch })),
  deleteSubject: vi.fn(async () => ({ ok: true })),
  listSubjectConsents: vi.fn(async () => [{ id: 'consent-1', scope: 'pii_vault', method: 'signed_form', note: '' }]),
  recordConsent: vi.fn(async (input) => ({ id: 'consent-2', ...input })),
  revokeConsent: vi.fn(async ({ subjectId, scope }) => ({ subjectId, scope, revoked: 1, revokedAt: '2026-01-02T00:00:00Z' })),
  assertSubject: vi.fn(async (id) => ({ id })),
}));

const privacyRoutes = (await import('./privacy.js')).default;
const subjectService = await import('../services/privacy/privacySubjects.js');
const service = await import('../services/privacy/privacyVault.js');
const orgService = await import('../services/privacy/privacyOrgs.js');
const brokerService = await import('../services/privacy/privacyBrokers.js');
const scanService = await import('../services/privacy/privacyScan.js');
const changeService = await import('../services/privacy/privacyChanges.js');
const optOutService = await import('../services/privacy/privacyOptOut.js');
const loginService = await import('../services/privacy/privacyWebsiteLogins.js');

const VALID_UUID = 'c0ffee00-0000-4000-8000-000000000001';
const REPLACEMENT_UUID = 'c0ffee00-0000-4000-8000-000000000002';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/privacy', privacyRoutes);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => vi.clearAllMocks());

describe('GET /api/privacy/vault', () => {
  it('accepts a valid type filter and rejects an unknown one', async () => {
    expect((await request(makeApp()).get('/api/privacy/vault?type=email')).status).toBe(200);
    expect(service.listVaultRecords).toHaveBeenCalledWith({ type: 'email' });
    expect((await request(makeApp()).get('/api/privacy/vault?type=bogus')).status).toBe(400);
  });
});

// Opt-in pagination (#2535): full array by default, bounded envelope with
// ?limit/?offset. Verified once here for the vault; the orgs/changes/brokers/
// broker-cases + digital-twin routes share the same paginateArray helper.
describe('GET /api/privacy/* pagination', () => {
  it('vault returns a bounded envelope when limit/offset are passed', async () => {
    service.listVaultRecords.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, type: 'email' })),
    );
    const res = await request(makeApp()).get('/api/privacy/vault?limit=2&offset=1');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].id).toBe('r1');
    expect(res.body.total).toBe(5);
    expect(res.body.limit).toBe(2);
    expect(res.body.offset).toBe(1);
  });

  it('vault stays a plain array when no pagination param is passed', async () => {
    const res = await request(makeApp()).get('/api/privacy/vault');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(service.listVaultRecords).toHaveBeenCalledWith({ type: undefined, subjectId: undefined });

  });

  it('orgs strips pagination params before filtering the service', async () => {
    const res = await request(makeApp()).get('/api/privacy/orgs?trust=trusted&limit=1');
    expect(res.status).toBe(200);
    expect(orgService.listOrgs).toHaveBeenCalledWith({ trust: 'trusted' });
    expect(res.body.limit).toBe(1);
    expect(Array.isArray(res.body.items)).toBe(true);
  });

  it('broker-cases paginates while preserving the state filter', async () => {
    brokerService.listBrokerCases.mockResolvedValueOnce(
      Array.from({ length: 3 }, (_, i) => ({ id: `case-${i}`, state: 'found' })),
    );
    const res = await request(makeApp()).get('/api/privacy/broker-cases?state=found&limit=2');
    expect(res.status).toBe(200);
    expect(brokerService.listBrokerCases).toHaveBeenCalledWith({ state: 'found' });
    expect(res.body.items).toHaveLength(2);
    expect(res.body.total).toBe(3);
  });

  it('changes paginates the change-event feed', async () => {
    changeService.listChangeEvents.mockResolvedValueOnce(
      Array.from({ length: 4 }, (_, i) => ({ id: `chg-${i}` })),
    );
    const res = await request(makeApp()).get('/api/privacy/changes?limit=1&offset=2');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe('chg-2');
    expect(res.body.total).toBe(4);
  });
});

it.each(['2026-02-30', '0000-00-00'])('rejects an invalid vault date before writing (%s)', async (date) => {
  const app = makeApp();
  const created = await request(app).post('/api/privacy/vault')
    .send({ type: 'email', label: 'Example', value: 'example@example.com', validFrom: date });
  const updated = await request(app).put('/api/privacy/vault/' + VALID_UUID).send({ validTo: date });
  const changed = await request(app).post('/api/privacy/changes')
    .send({ vaultRecordId: VALID_UUID, replacement: { label: 'Example', value: 'example@example.com', validFrom: date } });
  for (const [response, path] of [[created, 'validFrom'], [updated, 'validTo'], [changed, 'replacement.validFrom']]) {
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(response.body.context.details).toEqual([{ path, message: 'Must be a valid calendar date' }]);
  }
  expect(service.createVaultRecord).not.toHaveBeenCalled();
  expect(service.updateVaultRecord).not.toHaveBeenCalled();
  expect(changeService.declareChange).not.toHaveBeenCalled();
});

describe('POST /api/privacy/vault', () => {
  it('rejects a missing value, an unknown type, and unknown keys', async () => {
    expect((await request(makeApp()).post('/api/privacy/vault').send({ type: 'email', label: 'x' })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/vault').send({ type: 'nope', label: 'x', value: 'v' })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/vault').send({ type: 'email', label: 'x', value: 'v', extra: 1 })).status).toBe(400);
  });

  it('rejects useForScans=true for sensitive types at the schema edge', async () => {
    for (const type of ['ssn', 'passport', 'drivers_license', 'financial_account']) {
      const res = await request(makeApp()).post('/api/privacy/vault')
        .send({ type, label: 'doc', value: 'x', useForScans: true });
      expect(res.status).toBe(400);
    }
    expect(service.createVaultRecord).not.toHaveBeenCalled();
  });
});

describe('PUT /api/privacy/vault/:id', () => {
  it('applies a partial patch', async () => {
    const res = await request(makeApp()).put(`/api/privacy/vault/${VALID_UUID}`).send({ label: 'renamed' });
    expect(res.status).toBe(200);
    expect(service.updateVaultRecord).toHaveBeenCalledWith(VALID_UUID, { label: 'renamed' });
  });

  it('rejects a type change (immutable) and a non-uuid id', async () => {
    expect((await request(makeApp()).put(`/api/privacy/vault/${VALID_UUID}`).send({ type: 'email' })).status).toBe(400);
    expect((await request(makeApp()).put('/api/privacy/vault/not-a-uuid').send({ label: 'x' })).status).toBe(400);
  });
});

describe('DELETE /api/privacy/vault/:id', () => {
  it('deletes by id and validates the uuid', async () => {
    expect((await request(makeApp()).delete(`/api/privacy/vault/${VALID_UUID}`)).status).toBe(200);
    expect(service.deleteVaultRecord).toHaveBeenCalledWith(VALID_UUID);
    expect((await request(makeApp()).delete('/api/privacy/vault/nope')).status).toBe(400);
  });
});

describe('POST /api/privacy/vault/:id/reveal', () => {
  it('returns the decrypted value from the ONE reveal path', async () => {
    const res = await request(makeApp()).post(`/api/privacy/vault/${VALID_UUID}/reveal`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: VALID_UUID, type: 'email', value: 'plain@example.com' });
  });
});

describe('GET /api/privacy/vault/:id', () => {
  it('404s a missing record', async () => {
    const res = await request(makeApp()).get(`/api/privacy/vault/${VALID_UUID}`);
    expect(res.status).toBe(404);
  });
});

describe('/api/privacy/logins (#17397)', () => {
  const body = { label: 'Example portal', origins: ['https://Example.com/login'], username: 'alice@example.com', password: 'pw-route-test-8812' };

  it('normalizes exact origins at the edge and returns metadata only', async () => {
    const res = await request(makeApp()).post('/api/privacy/logins').send({ ...body, totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' });
    expect(res.status).toBe(201);
    expect(loginService.createWebsiteLogin).toHaveBeenCalledWith(expect.objectContaining({ origins: ['https://example.com'] }));
    expect(JSON.stringify(res.body)).not.toContain('pw-route-test-8812');
  });

  it.each([
    ['a bare hostname origin', { origins: ['example.com'] }],
    ['an invalid TOTP setup key', { totpSecret: 'NOT!A!SEED' }],
    ['an unknown field', { shareWithTwin: true }],
  ])('rejects %s', async (_label, patch) => {
    const res = await request(makeApp()).post('/api/privacy/logins').send({ ...body, ...patch });
    expect(res.status).toBe(400);
    expect(loginService.createWebsiteLogin).not.toHaveBeenCalled();
  });

  it('passes the subject and exact-origin filters to the list', async () => {
    const res = await request(makeApp()).get(`/api/privacy/logins?subjectId=${SELF}&origin=https://example.com/x`);
    expect(res.status).toBe(200);
    expect(loginService.listWebsiteLogins).toHaveBeenCalledWith({ subjectId: SELF, origin: 'https://example.com' });
  });

  it('updates partially with null clearing the seed, and deletes by id', async () => {
    expect((await request(makeApp()).put(`/api/privacy/logins/${VALID_UUID}`).send({ totpSecret: null })).status).toBe(200);
    expect(loginService.updateWebsiteLogin).toHaveBeenCalledWith(VALID_UUID, { totpSecret: null });
    expect((await request(makeApp()).delete(`/api/privacy/logins/${VALID_UUID}`)).status).toBe(200);
    expect(loginService.deleteWebsiteLogin).toHaveBeenCalledWith(VALID_UUID);
  });
});

describe('GET /api/privacy/orgs', () => {
  it('lists orgs and accepts trust/status/category filters', async () => {
    const res = await request(makeApp()).get('/api/privacy/orgs');
    expect(res.status).toBe(200);

    expect((await request(makeApp()).get('/api/privacy/orgs?trust=unwanted')).status).toBe(200);
    expect(orgService.listOrgs).toHaveBeenCalledWith({ trust: 'unwanted' });
    expect((await request(makeApp()).get('/api/privacy/orgs?trust=bogus')).status).toBe(400);
  });
});

describe('POST /api/privacy/orgs', () => {
  it('rejects a missing name, an unknown category/trust, and unknown keys', async () => {
    expect((await request(makeApp()).post('/api/privacy/orgs').send({})).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/orgs').send({ name: 'X', category: 'nope' })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/orgs').send({ name: 'X', trust: 'nope' })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/orgs').send({ name: 'X', extra: 1 })).status).toBe(400);
  });

});

describe('GET /api/privacy/social-account-links', () => {
  it('returns the social-account → org reverse index (#2147)', async () => {
    const res = await request(makeApp()).get('/api/privacy/social-account-links');
    expect(res.status).toBe(200);
    expect(orgService.getOrgsBySocialAccounts).toHaveBeenCalledWith({ subjectId: undefined });
  });

  it('passes subjectId to getOrgsBySocialAccounts when subjectId query param is provided (#4022)', async () => {
    const res = await request(makeApp()).get(`/api/privacy/social-account-links?subjectId=${VALID_UUID}`);
    expect(res.status).toBe(200);
    expect(orgService.getOrgsBySocialAccounts).toHaveBeenCalledWith({ subjectId: VALID_UUID });
  });

  it('rejects invalid subjectId query param (#4022)', async () => {
    const res = await request(makeApp()).get('/api/privacy/social-account-links?subjectId=not-a-uuid');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/privacy/orgs/:id', () => {
  it('404s a missing org', async () => {
    const res = await request(makeApp()).get(`/api/privacy/orgs/${VALID_UUID}`);
    expect(res.status).toBe(404);
  });
});

describe('PUT /api/privacy/orgs/:id', () => {
  it('applies a partial patch', async () => {
    const res = await request(makeApp()).put(`/api/privacy/orgs/${VALID_UUID}`).send({ trust: 'unwanted' });
    expect(res.status).toBe(200);
    expect(orgService.updateOrg).toHaveBeenCalledWith(VALID_UUID, { trust: 'unwanted' });
  });

  it('rejects a non-uuid id and an unknown enum value', async () => {
    expect((await request(makeApp()).put('/api/privacy/orgs/not-a-uuid').send({ name: 'x' })).status).toBe(400);
    expect((await request(makeApp()).put(`/api/privacy/orgs/${VALID_UUID}`).send({ status: 'nope' })).status).toBe(400);
  });
});

describe('DELETE /api/privacy/orgs/:id', () => {
  it('deletes by id and validates the uuid', async () => {
    expect((await request(makeApp()).delete(`/api/privacy/orgs/${VALID_UUID}`)).status).toBe(200);
    expect(orgService.deleteOrg).toHaveBeenCalledWith(VALID_UUID);
    expect((await request(makeApp()).delete('/api/privacy/orgs/nope')).status).toBe(400);
  });
});

describe('GET /api/privacy/orgs/:id/holdings', () => {
  it('404s a missing org before ever querying holdings', async () => {
    const res = await request(makeApp()).get(`/api/privacy/orgs/${VALID_UUID}/holdings`);
    expect(res.status).toBe(404);
    expect(orgService.getHoldingsForOrg).not.toHaveBeenCalled();
  });
});

describe('PUT /api/privacy/orgs/:id/holdings', () => {
  it('replace-sets holdings from a valid body', async () => {
    const res = await request(makeApp()).put(`/api/privacy/orgs/${VALID_UUID}/holdings`)
      .send({ holdings: [{ vaultRecordId: VALID_UUID, status: 'current' }] });
    expect(res.status).toBe(200);
    expect(orgService.setOrgHoldings).toHaveBeenCalledWith(
      VALID_UUID, [{ vaultRecordId: VALID_UUID, status: 'current' }],
    );
  });

  it('accepts an empty list (clears all holdings) and rejects an unknown status', async () => {
    expect((await request(makeApp()).put(`/api/privacy/orgs/${VALID_UUID}/holdings`).send({ holdings: [] })).status).toBe(200);
    expect((await request(makeApp()).put(`/api/privacy/orgs/${VALID_UUID}/holdings`)
      .send({ holdings: [{ vaultRecordId: VALID_UUID, status: 'nope' }] })).status).toBe(400);
  });
});

// ─── Change-of-address events + inventory workflow (issue #2143) ────────────

describe('POST /api/privacy/changes', () => {
  it('rejects a non-uuid record, both-replacement-forms, and unknown keys', async () => {
    expect((await request(makeApp()).post('/api/privacy/changes').send({ vaultRecordId: 'nope' })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/changes')
      .send({ vaultRecordId: VALID_UUID, replacement: { label: 'x', value: 'y' }, replacementRecordId: REPLACEMENT_UUID })).status).toBe(400);
    expect((await request(makeApp()).post('/api/privacy/changes')
      .send({ vaultRecordId: VALID_UUID, extra: 1 })).status).toBe(400);
  });

  it.each([VALID_UUID, VALID_UUID.toUpperCase()])('rejects self-replacement with %s before calling the service', async (replacementRecordId) => {
    const res = await request(makeApp()).post('/api/privacy/changes')
      .send({ vaultRecordId: VALID_UUID, replacementRecordId });
    expect(res.status).toBe(400);
    expect(changeService.declareChange).not.toHaveBeenCalled();
  });

  it('accepts a removal-only change (no replacement) and a linked replacementRecordId', async () => {
    expect((await request(makeApp()).post('/api/privacy/changes').send({ vaultRecordId: VALID_UUID, kind: 'other' })).status).toBe(201);
    expect((await request(makeApp()).post('/api/privacy/changes')
      .send({ vaultRecordId: VALID_UUID, replacementRecordId: REPLACEMENT_UUID })).status).toBe(201);
  });
});

describe('GET /api/privacy/changes/:id', () => {
  it('returns the event + inventory and validates the uuid', async () => {
    expect((await request(makeApp()).get(`/api/privacy/changes/${VALID_UUID}`)).status).toBe(200);
    expect(changeService.getChange).toHaveBeenCalledWith(VALID_UUID);
    expect((await request(makeApp()).get('/api/privacy/changes/not-a-uuid')).status).toBe(400);
  });
});

describe('per-org change actions', () => {
  const base = `/api/privacy/changes/${VALID_UUID}/orgs/${VALID_UUID}`;

  it('marks an org updated / removed', async () => {
    expect((await request(makeApp()).post(`${base}/updated`)).status).toBe(200);
    expect(changeService.markOrgUpdated).toHaveBeenCalledWith(VALID_UUID, VALID_UUID);
    expect((await request(makeApp()).post(`${base}/removed`)).status).toBe(200);
    expect(changeService.markOrgRemoved).toHaveBeenCalledWith(VALID_UUID, VALID_UUID);
  });

  it('drafts an update email (201) and validates both uuids', async () => {
    const res = await request(makeApp()).post(`${base}/draft-email`);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ draftId: 'draft-1', status: 'draft' });
    expect((await request(makeApp()).post(`/api/privacy/changes/nope/orgs/${VALID_UUID}/updated`)).status).toBe(400);
    expect((await request(makeApp()).post(`/api/privacy/changes/${VALID_UUID}/orgs/nope/updated`)).status).toBe(400);
  });
});

// ─── Data-broker database + scan + case ledger (issue #2144) ────────────────

describe('GET /api/privacy/brokers', () => {
  it('lists brokers and coerces the enabled query flag to a boolean', async () => {
    const res = await request(makeApp()).get('/api/privacy/brokers?enabled=true');
    expect(res.status).toBe(200);
    expect(brokerService.listBrokers).toHaveBeenCalledWith({ enabled: true });
  });

  it('lists all brokers when no filter is given', async () => {
    const res = await request(makeApp()).get('/api/privacy/brokers');
    expect(res.status).toBe(200);
    expect(brokerService.listBrokers).toHaveBeenCalledWith({ enabled: undefined });
  });
});

describe('POST /api/privacy/brokers/refresh', () => {
  it('returns the per-source outcome when both sources answer', async () => {
    const res = await request(makeApp()).post('/api/privacy/brokers/refresh').send({});
    expect(res.status).toBe(200);
    expect(res.body.sources.badbool.ok).toBe(true);
  });

  it('stays 200 and names the failed source when only one download fails', async () => {
    brokerService.refreshBrokers.mockResolvedValueOnce({ fetched: 1, added: 1, sources: { badbool: { ok: false, count: 0, error: 'HTTP 503' }, caRegistry: { ok: true, count: 1, error: null } } });
    const res = await request(makeApp()).post('/api/privacy/brokers/refresh').send({});
    expect(res.status).toBe(200);
    expect(res.body.sources.badbool).toEqual({ ok: false, count: 0, error: 'HTTP 503' });
  });

  it('answers 502 instead of a success when both downloads fail', async () => {
    brokerService.refreshBrokers.mockResolvedValueOnce({ fetched: 0, added: 0, sources: { badbool: { ok: false, count: 0, error: 'HTTP 503' }, caRegistry: { ok: false, count: 0, error: 'HTTP 503' } } });
    const res = await request(makeApp()).post('/api/privacy/brokers/refresh').send({});
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('BROKER_SOURCES_UNAVAILABLE');
  });
});

describe('GET /api/privacy/broker-cases', () => {
  it('rejects an unknown case state', async () => {
    expect((await request(makeApp()).get('/api/privacy/broker-cases?state=bogus')).status).toBe(400);
  });
});

describe('POST /api/privacy/scan', () => {
  it('passes a valid concurrency knob through and rejects an out-of-range one', async () => {
    await request(makeApp()).post('/api/privacy/scan').send({ concurrency: 4 });
    expect(scanService.runScanPass).toHaveBeenCalledWith({ concurrency: 4 });
    expect((await request(makeApp()).post('/api/privacy/scan').send({ concurrency: 99 })).status).toBe(400);
  });
});

// ─── Opt-out automation engine (issue #2145) ────────────────────────────────

vi.mock('../services/messageAccounts.js', () => ({ listAccounts: vi.fn() }));
vi.mock('../services/messageDrafts.js', () => ({ createDraft: vi.fn(), approveDraft: vi.fn() }));

describe('POST /api/privacy/optout', () => {
  it('keeps the real opt-out workflow at found with only a Playwright account, even with auto-approve', async () => {
    const accounts = await import('../services/messageAccounts.js');
    const drafts = await import('../services/messageDrafts.js');
    const brokers = await import('../services/privacy/privacyBrokers.js');
    const settings = await import('../services/settings.js');
    const actual = await vi.importActual('../services/privacy/privacyOptOut.js');
    drafts.createDraft.mockResolvedValueOnce({ id: 'draft-example', status: 'draft' });
    drafts.approveDraft.mockResolvedValueOnce({ id: 'draft-example', status: 'approved' });
    accounts.listAccounts.mockResolvedValueOnce([{ id: 'outlook', type: 'outlook', canSend: false }]);
    brokers.listBrokers.mockResolvedValueOnce([{ id: 'email-broker', name: 'Example broker', optout: { method: 'email', email: 'privacy@example.com' }, disclosureFields: ['full_name', 'email'] }]);
    brokers.listBrokerCases.mockResolvedValueOnce([{ id: 'case-1', brokerId: 'email-broker', state: 'found' }]);
    settings.getSettings.mockResolvedValueOnce({ privacy: { recheck: { autoApproveOptOutEmails: true } } });
    optOutService.runOptOutPass.mockImplementationOnce(actual.runOptOutPass);
    const res = await request(makeApp()).post('/api/privacy/optout').send({ runVerification: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ submitted: [], skipped: 1, nextActions: ['Connect a Gmail or Outlook account to send opt-out emails'] });
    expect(brokers.transitionCase).not.toHaveBeenCalled();
    expect(drafts.createDraft).not.toHaveBeenCalled();
    expect(drafts.approveDraft).not.toHaveBeenCalled();
  });

  it('passes runVerification through and rejects an unknown key', async () => {
    await request(makeApp()).post('/api/privacy/optout').send({ runVerification: false });
    expect(optOutService.runOptOutPass).toHaveBeenCalledWith({ runVerification: false });
    expect((await request(makeApp()).post('/api/privacy/optout').send({ nope: 1 })).status).toBe(400);
  });
});

describe('PUT /api/privacy/brokers/:id (#2146)', () => {
  it('toggles a broker enabled flag', async () => {
    const res = await request(makeApp()).put('/api/privacy/brokers/spokeo').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(brokerService.setBrokerEnabled).toHaveBeenCalledWith('spokeo', false);
  });

  it('rejects a non-boolean / unknown-key body', async () => {
    expect((await request(makeApp()).put('/api/privacy/brokers/spokeo').send({ enabled: 'yes' })).status).toBe(400);
    expect((await request(makeApp()).put('/api/privacy/brokers/spokeo').send({ enabled: true, x: 1 })).status).toBe(400);
  });
});

describe('POST /api/privacy/broker-cases/:id/recheck (#2146)', () => {
  it('forces a case due for recheck', async () => {
    const res = await request(makeApp()).post(`/api/privacy/broker-cases/${VALID_UUID}/recheck`).send({});
    expect(res.status).toBe(200);
    expect(brokerService.forceRecheckCase).toHaveBeenCalledWith(VALID_UUID);
  });

  it('rejects a non-uuid id', async () => {
    expect((await request(makeApp()).post('/api/privacy/broker-cases/not-a-uuid/recheck')).status).toBe(400);
  });
});

describe('/api/privacy/broker-cases/:id/evidence (#8333)', () => {
  it('reveals the sealed identity evidence and erases it', async () => {
    const shown = await request(makeApp()).get(`/api/privacy/broker-cases/${VALID_UUID}/evidence`);
    expect(shown.status).toBe(200);
    expect(shown.body.evidence.search_url).toBe('https://b.example/s');
    expect(brokerService.revealCaseEvidence).toHaveBeenCalledWith(VALID_UUID);
    const erased = await request(makeApp()).delete(`/api/privacy/broker-cases/${VALID_UUID}/evidence`);
    expect(erased.status).toBe(200);
    expect(erased.body.identityEvidence).toBe(null);
    expect(brokerService.clearCaseIdentityEvidence).toHaveBeenCalledWith(VALID_UUID);
  });

  it('rejects a non-uuid id on both verbs', async () => {
    expect((await request(makeApp()).get('/api/privacy/broker-cases/not-a-uuid/evidence')).status).toBe(400);
    expect((await request(makeApp()).delete('/api/privacy/broker-cases/not-a-uuid/evidence')).status).toBe(400);
  });
});

describe('POST /api/privacy/broker-cases/:id/transition (#2146)', () => {
  it('transitions a case to a manual target state', async () => {
    const res = await request(makeApp()).post(`/api/privacy/broker-cases/${VALID_UUID}/transition`).send({ toState: 'submitted' });
    expect(res.status).toBe(200);
    expect(brokerService.transitionCase).toHaveBeenCalledWith(VALID_UUID, 'submitted', {});
    expect(res.body).toMatchObject({ state: 'submitted' });
  });

  it('accepts the blocked-case manual "I\'m listed" target (found)', async () => {
    const res = await request(makeApp()).post(`/api/privacy/broker-cases/${VALID_UUID}/transition`).send({ toState: 'found' });
    expect(res.status).toBe(200);
    expect(brokerService.transitionCase).toHaveBeenCalledWith(VALID_UUID, 'found', {});
  });

  it('rejects a verification-only / unknown target state', async () => {
    expect((await request(makeApp()).post(`/api/privacy/broker-cases/${VALID_UUID}/transition`).send({ toState: 'confirmed_removed' })).status).toBe(400);
    expect((await request(makeApp()).post(`/api/privacy/broker-cases/${VALID_UUID}/transition`).send({ toState: 'bogus' })).status).toBe(400);
  });
});

describe('privacy recheck schedule (#2146)', () => {
  it('PUT persists the slice + restarts the scheduler', async () => {
    const res = await request(makeApp()).put('/api/privacy/optout/schedule').send({ enabled: true, cronExpression: '0 6 * * 1' });
    expect(res.status).toBe(200);
    const settingsService = await import('../services/settings.js');
    const scheduler = await import('../services/privacy/privacyRecheckScheduler.js');
    expect(settingsService.updateSettingsWith).toHaveBeenCalled();
    expect(scheduler.restartPrivacyRecheckScheduler).toHaveBeenCalled();
  });

  it('PUT rejects a malformed cron / unknown key', async () => {
    expect((await request(makeApp()).put('/api/privacy/optout/schedule').send({ cronExpression: 'nope' })).status).toBe(400);
    expect((await request(makeApp()).put('/api/privacy/optout/schedule').send({ bogus: 1 })).status).toBe(400);
  });
});

// ─── Household subjects (issue #3658) ──────────────────────────────────────

describe('/api/privacy/subjects', () => {
  it('creates a subject and REQUIRES a consent method', async () => {
    const ok = await request(makeApp()).post('/api/privacy/subjects')
      .send({ displayName: 'Alex Example', relationship: 'partner', consentMethod: 'signed_form' });
    expect(ok.status).toBe(201);
    expect(subjectService.createSubject).toHaveBeenCalledWith({
      displayName: 'Alex Example', relationship: 'partner', consentMethod: 'signed_form',
    });

    const missing = await request(makeApp()).post('/api/privacy/subjects')
      .send({ displayName: 'Alex Example', relationship: 'partner' });
    expect(missing.status).toBe(400);

    const bogus = await request(makeApp()).post('/api/privacy/subjects')
      .send({ displayName: 'Alex Example', consentMethod: 'telepathy' });
    expect(bogus.status).toBe(400);
  });

  it('404s an unknown subject on read', async () => {
    const res = await request(makeApp()).get(`/api/privacy/subjects/${VALID_UUID}`);
    expect(res.status).toBe(404);
  });

  it('updates and deletes a subject', async () => {
    const put = await request(makeApp()).put(`/api/privacy/subjects/${VALID_UUID}`).send({ displayName: 'Renamed' });
    expect(put.status).toBe(200);
    expect(subjectService.updateSubject).toHaveBeenCalledWith(VALID_UUID, { displayName: 'Renamed' });

    const del = await request(makeApp()).delete(`/api/privacy/subjects/${VALID_UUID}`);
    expect(del.status).toBe(200);
    expect(subjectService.deleteSubject).toHaveBeenCalledWith(VALID_UUID);
  });

  it('lists and appends consent rows', async () => {
    const post = await request(makeApp()).post(`/api/privacy/subjects/${VALID_UUID}/consents`)
      .send({ scope: 'broker_optout', method: 'written', note: 'form on file' });
    expect(post.status).toBe(201);
    expect(subjectService.recordConsent).toHaveBeenCalledWith({
      subjectId: VALID_UUID, scope: 'broker_optout', method: 'written', note: 'form on file',
    });

    const scan = await request(makeApp()).post(`/api/privacy/subjects/${VALID_UUID}/consents`)
      .send({ scope: 'broker_scan', method: 'self' });
    expect(scan.status).toBe(201);
  });

  it('revokes one broker purpose without deleting the subject (#8332)', async () => {
    const res = await request(makeApp()).post(`/api/privacy/subjects/${VALID_UUID}/consents/revoke`)
      .send({ scope: 'broker_optout' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scope: 'broker_optout', revoked: 1, revokedAt: '2026-01-02T00:00:00Z' });
    expect(subjectService.revokeConsent).toHaveBeenCalledWith({ subjectId: VALID_UUID, scope: 'broker_optout' });
    expect(subjectService.deleteSubject).not.toHaveBeenCalled();

    // Local-vault consent is not revocable here, and the scope is required.
    for (const body of [{ scope: 'pii_vault' }, {}, { scope: 'broker_scan', extra: 1 }]) {
      const bad = await request(makeApp()).post(`/api/privacy/subjects/${VALID_UUID}/consents/revoke`).send(body);
      expect(bad.status).toBe(400);
    }
    expect(subjectService.revokeConsent).toHaveBeenCalledTimes(1);
  });
});

describe('subject scoping on the existing endpoints (#3658)', () => {
  it('threads ?subjectId= into the vault list', async () => {
    const res = await request(makeApp()).get(`/api/privacy/vault?subjectId=${VALID_UUID}`);
    expect(res.status).toBe(200);
    expect(service.listVaultRecords).toHaveBeenCalledWith({ type: undefined, subjectId: VALID_UUID });
  });

  it('threads subjectId into the scan + opt-out passes', async () => {
    await request(makeApp()).post('/api/privacy/scan').send({ subjectId: VALID_UUID });
    expect(scanService.runScanPass).toHaveBeenCalledWith({ subjectId: VALID_UUID });

    await request(makeApp()).post('/api/privacy/optout').send({ subjectId: VALID_UUID });
    expect(optOutService.runOptOutPass).toHaveBeenCalledWith({ subjectId: VALID_UUID });
  });

  it('rejects a non-uuid subjectId at the API edge', async () => {
    const res = await request(makeApp()).get('/api/privacy/vault?subjectId=not-a-uuid');
    expect(res.status).toBe(400);
  });
});
