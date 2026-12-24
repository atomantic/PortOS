import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';
import { errorEvents } from '../lib/errorHandler.js';

const tempRoot = mkdtempSync(join(tmpdir(), 'messages-cleanup-test-'));
vi.mock('../services/humanActivity.js', () => ({ deleteEvents: vi.fn().mockResolvedValue({ deleted: 0 }) }));
vi.mock('../services/tribe.js', () => ({ deleteAutoTouchpoints: vi.fn().mockResolvedValue({ touchpoints: 0, auditRows: 0 }) }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...makePathsProxy(actual, { dataRoot: tempRoot }),
    atomicWrite: vi.fn(actual.atomicWrite)
  };
});
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: tempRoot }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});
vi.mock('../services/readinessSignal.js', () => ({ noteReadinessChanged: vi.fn() }));
vi.mock('../services/privacy/privacyBrokers.js', () => ({
  transitionCase: vi.fn(async () => ({ skipped: true })),
  listOptOutDraftCases: vi.fn(async () => []),
}));
vi.mock('../services/privacy/privacySubjects.js', () => ({ withSubjectConsent: (_id, _purpose, run) => run() }));
vi.mock('../services/messageEvaluator.js', () => ({ evaluateMessages: vi.fn(), generateReplyBody: vi.fn() }));
vi.mock('../services/messageSender.js', () => ({ sendDraft: vi.fn() }));
vi.mock('../services/messagePlaywrightSync.js', () => ({
  getSelectors: vi.fn(), updateSelectors: vi.fn(), testSelectors: vi.fn(), launchProvider: vi.fn()
}));
vi.mock('../services/messageActions.js', () => ({ executeAction: vi.fn() }));
vi.mock('../services/messageTokenExtractor.js', () => ({
  getToken: vi.fn(), getTokenStatus: vi.fn(), testApi: vi.fn(), clearTokenCache: vi.fn()
}));

const { atomicWrite, PATHS } = await import('../lib/fileUtils.js');
const { atomicWrite: persist } = await vi.importActual('../lib/fileUtils.js');
const { readFile, stat } = await import('node:fs/promises');
const { unlink } = await import('node:fs/promises');
const { unlink: remove } = await vi.importActual('node:fs/promises');
const { jevHypotheses } = await import('../lib/jevDecisions.js');
const accounts = await import('../services/messageAccounts.js');
const drafts = await import('../services/messageDrafts.js');
const sync = await import('../services/messageSync.js');
const { sendDraft } = await import('../services/messageSender.js');
const { recoverMissingOptOutDrafts } = await import('../services/privacy/privacyDraftErasure.js');
const { transitionCase, listOptOutDraftCases } = await import('../services/privacy/privacyBrokers.js');
const { sendDraft: actualSendDraft } = await vi.importActual('../services/messageSender.js');
const { default: routes } = await import('./messages.js');

const io = recordingOperatorIo();
const app = express();
app.use(express.json());
app.set('io', io);
app.use('/api/messages', routes);
const observeError = () => {};
beforeAll(() => errorEvents.on('error', observeError));
afterAll(() => {
  errorEvents.off('error', observeError);
  rmSync(tempRoot, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  atomicWrite.mockReset().mockImplementation(persist);
  unlink.mockReset().mockImplementation(remove);
  io.emit.mockClear();
  vi.mocked(sendDraft).mockReset().mockImplementation(actualSendDraft);
  vi.mocked(transitionCase).mockClear();
});

async function seedMailbox() {
  const account = await accounts.createAccount({ name: 'Example mailbox', type: 'gmail' });
  await persist(join(PATHS.messages, 'cache', `${account.id}.json`), {
    messages: [{ id: 'example-message', subject: 'Example subject', bodyText: 'Example mail', date: '2026-01-01' }]
  });
  await drafts.createDraft({ accountId: account.id, to: ['recipient@example.com'], body: 'Example draft' });
  return account.id;
}

describe('draft withdrawal and deletion', () => {
  // `sendDraft` is the real dispatcher: refusals happen before any provider is contacted.
  const create = accountId => drafts.createDraft({ accountId, to: ['recipient@example.com'], body: 'Example draft' });

  it('refuses to send a withdrawn draft, and a deleted draft stays unsendable', async () => {
    const accountId = await seedMailbox();
    const { id } = await create(accountId);
    const url = `/api/messages/drafts/${id}`;
    expect((await request(app).post(`${url}/approve`)).status).toBe(200);
    expect((await request(app).put(url).send({ status: 'draft' })).body.status).toBe('draft');
    expect((await request(app).post(`${url}/send`)).status).toBe(409);

    await drafts.approveDraft(id);
    expect((await request(app).delete(url)).status).toBe(204);
    expect((await request(app).post(`${url}/send`)).status).toBe(404);
  });

  it('keeps a sent opt-out request and deletes other sent drafts', async () => {
    const accountId = await seedMailbox();
    const plain = await create(accountId);
    const optOut = await drafts.createDraft({ accountId, generatedBy: 'privacy-optout', body: 'Example request' });
    for (const { id } of [plain, optOut]) {
      await drafts.approveDraft(id);
      const claimed = await drafts.claimDraftForSend(id, undefined, { id });
      await drafts.finishDraftSend(id, claimed.sendAttemptId, true);
      drafts.releaseDraftSend(id, claimed.sendAttemptId);
    }

    const refused = await request(app).delete(`/api/messages/drafts/${optOut.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('DRAFT_SENT_OPT_OUT_RETAINED');
    expect((await request(app).delete(`/api/messages/drafts/${plain.id}`)).status).toBe(204);
    expect((await request(app).post(`/api/messages/drafts/${plain.id}/send`)).status).toBe(404);
  });
});

describe('mailbox deletion cleanup with isolated persisted stores', () => {
  it('keeps the record of a sent opt-out request so Privacy Center cannot repeat it', async () => {
    const accountId = await seedMailbox();
    const subjectId = '11111111-1111-4111-8111-111111111111';
    const optOut = (caseId) => drafts.createDraft({
      accountId, generatedBy: 'privacy-optout', to: ['privacy@broker.example'],
      subject: 'Removal request from Alex Example', body: 'Alex Example, 1 Sample Street',
      privacyMeta: { caseId, subjectId, vaultRecordIds: [] },
    });
    const send = async (draft) => {
      await drafts.approveDraft(draft.id);
      const claimed = await drafts.claimDraftForSend(draft.id);
      await drafts.finishDraftSend(draft.id, claimed.sendAttemptId, true);
      drafts.releaseDraftSend(draft.id, claimed.sendAttemptId);
    };
    const sent = await optOut('case-sent');
    await send(sent);
    const redirected = await optOut('case-redirected');
    await drafts.updateDraft(redirected.id, { to: ['alex@personal.example'] });
    await send(redirected);
    const unsent = await optOut('case-unsent');
    const openCase = (id, draftId) => ({
      id, subjectId, state: 'optout_in_progress', channel: 'email',
      evidence: { draftId, to: 'privacy@broker.example' },
    });
    const cases = [openCase('case-sent', sent.id), openCase('case-redirected', redirected.id), openCase('case-unsent', unsent.id)];
    vi.mocked(listOptOutDraftCases).mockResolvedValueOnce(cases);

    expect((await request(app).delete(`/api/messages/accounts/${accountId}`)).status).toBe(204);
    expect(await accounts.getAccount(accountId)).toBeNull();

    const stored = await drafts.listDrafts();
    expect(stored.map(d => d.id).sort()).toEqual([sent.id, redirected.id].sort());
    // An address the case does not record is not kept.
    expect(stored.find(d => d.id === redirected.id)).toMatchObject({ status: 'sent', to: [] });
    const kept = stored.find(d => d.id === sent.id);
    expect(kept).toMatchObject({
      id: sent.id, status: 'sent', privacyErased: true, to: ['privacy@broker.example'],
      privacyMeta: { caseId: 'case-sent', subjectId },
    });
    expect(kept.sendAttempts).toEqual([expect.objectContaining({ outcome: 'sent', finishedAt: expect.any(String) })]);
    expect(JSON.stringify(stored)).not.toMatch(/Alex|alex@|Sample Street/);

    // Only the never-sent request returns to `found`, where a pass may draft it.
    await recoverMissingOptOutDrafts(cases);
    expect(transitionCase).toHaveBeenCalledTimes(1);
    expect(transitionCase).toHaveBeenCalledWith('case-unsent', 'found', expect.objectContaining({ expectedDraftId: unsent.id }));

    // The retained record cannot be approved, sent or removed.
    const url = `/api/messages/drafts/${sent.id}`;
    for (const response of [
      await request(app).post(`${url}/approve`),
      await request(app).post(`${url}/send`),
      await request(app).delete(url),
    ]) expect(response.status).toBe(409);
  });

  it('erases a deleted mail account triage rules, keeps other accounts, and clears legacy rules once no account of their source is left', async () => {
    const work = await accounts.createAccount({ name: 'Example work', type: 'outlook' });
    const chat = await accounts.createAccount({ name: 'Example chat', type: 'teams' });
    const rulesFile = join(PATHS.messages, 'triage-rules.json');
    const rule = (senderPattern, extra) => ({ senderPattern, correctedAction: 'delete', originalAction: 'archive', count: 1, createdAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', ...extra });
    await persist(rulesFile, { rules: [
      rule('work@example.com', { source: 'outlook', accountId: work.id, exampleSubject: 'Example private subject' }),
      rule('chat@example.com', { source: 'teams', accountId: chat.id }),
      rule('legacy-work@example.com', { source: 'outlook' }),
      rule('legacy-chat@example.com', { source: 'teams' }),
    ] });
    const senders = async () => (await readFile(rulesFile, 'utf8').then(JSON.parse)).rules.map(r => r.senderPattern).sort();

    expect((await request(app).delete(`/api/messages/accounts/${work.id}`)).status).toBe(204);
    expect(await senders()).toEqual(['chat@example.com', 'legacy-chat@example.com']);
    expect(await readFile(rulesFile, 'utf8')).not.toContain('Example private subject');

    expect((await request(app).delete(`/api/messages/accounts/${chat.id}`)).status).toBe(204);
    expect(await senders()).toEqual([]);
  });

  it.each(['cache unlink', 'draft persistence'])('keeps a disabled account retryable after %s fails', async (failure) => {
    const id = await seedMailbox();
    const storageError = Object.assign(new Error('Synthetic cleanup failure'), { code: 'EACCES' });
    if (failure === 'cache unlink') {
      unlink.mockRejectedValueOnce(storageError);
    } else {
      atomicWrite.mockImplementation(async (path, ...args) => {
        if (path === join(PATHS.messages, 'drafts.json')) throw storageError;
        return persist(path, ...args);
      });
    }

    const failed = await request(app).delete(`/api/messages/accounts/${id}`);
    expect(failed.status).toBe(500);
    expect(await accounts.getAccount(id)).toMatchObject({ id, enabled: false });
    expect(await drafts.listDrafts({ accountId: id })).toHaveLength(1);
    expect((await sync.getMessages()).total).toBe(failure === 'cache unlink' ? 1 : 0);
    expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({ status: 500 }));
    expect(io.emit).not.toHaveBeenCalledWith('messages:changed', expect.anything());
    expect(await sync.syncAccount(id)).toMatchObject({ error: 'Account is disabled' });

    atomicWrite.mockImplementation(persist);
    const retried = await request(app).delete(`/api/messages/accounts/${id}`);
    expect(retried.status).toBe(204);
    expect(await accounts.getAccount(id)).toBeNull();
    expect(await sync.getMessages()).toEqual({ messages: [], total: 0 });
    expect(await drafts.listDrafts()).toEqual([]);
    expect(io.emit).toHaveBeenCalledWith('messages:changed', {});
  });

  it('erases historical orphan stores and treats repeated deletion as a successful no-op', async () => {
    const id = await seedMailbox();
    await accounts.deleteAccount(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(app).delete(`/api/messages/accounts/${id}`);
      expect(response.status).toBe(204);
      expect(await sync.getMessages()).toEqual({ messages: [], total: 0 });
      expect(await drafts.listDrafts()).toEqual([]);
    }
  });

  it('purges account decision corpora on single-account deletion and clears legacy untagged rows on last-account deletion', async () => {
    const first = await seedMailbox();
    const second = await seedMailbox();
    const readCorpusRows = async (decisionId) => {
      const dir = join(tempRoot, 'jev', 'decision-corpora', decisionId);
      const files = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readFile(join(dir, name), 'utf8').catch(() => '')));
      return files.join('\n').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    };

    for (const decisionId of ['message-triage', 'message-priority']) {
      const options = jevHypotheses(decisionId);
      const rows = [
        { context: JSON.stringify({ subject: 'First account mail' }), options, label: 0, source: 'chat', seq: 1, accountId: first },
        { context: JSON.stringify({ subject: 'Second account mail' }), options, label: 1, source: 'chat', seq: 2, accountId: second },
        { context: JSON.stringify({ subject: 'Legacy untagged mail' }), options, label: 2, source: 'chat', seq: 3 },
      ];
      await persist(join(tempRoot, 'jev', 'decision-corpora', decisionId, 'train.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'), { mode: 0o600, dirMode: 0o700 });
      await persist(join(tempRoot, 'jev', 'decision-corpora', decisionId, 'gold.jsonl'), '', { mode: 0o600, dirMode: 0o700 });
    }

    expect((await request(app).delete(`/api/messages/accounts/${first}`)).status).toBe(204);
    for (const decisionId of ['message-triage', 'message-priority']) {
      const remaining = await readCorpusRows(decisionId);
      expect(remaining.map((row) => row.accountId ?? null)).toEqual([second, null]);
    }

    expect((await request(app).delete(`/api/messages/accounts/${second}`)).status).toBe(204);
    for (const decisionId of ['message-triage', 'message-priority']) {
      await expect(stat(join(tempRoot, 'jev', 'decision-corpora', decisionId))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
});
