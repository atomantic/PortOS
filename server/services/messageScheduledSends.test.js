/** Scheduled sends through the real draft store, sender and event scheduler. Only disk, accounts, Gmail and notifications are doubled. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

const doubles = vi.hoisted(() => ({
  files: new Map(), getAccount: vi.fn(), sendGmail: vi.fn(), addNotificationOnce: vi.fn(),
}));
vi.mock('../lib/fileUtils.js', () => ({
  PATHS: { messages: '/mock/messages' },
  ensureDir: async () => {},
  readJSONFileStrict: async (path, fallback) => ({
    ok: true, value: doubles.files.has(path) ? JSON.parse(doubles.files.get(path)) : fallback
  }),
  atomicWrite: async (path, data) => { doubles.files.set(path, JSON.stringify(data)); },
}));
vi.mock('./messageAccounts.js', () => ({ getAccount: doubles.getAccount, listAccounts: vi.fn(async () => []) }));
vi.mock('./messageGmailSync.js', () => ({ validateGmailDraftHeaders: () => ({}), sendGmail: doubles.sendGmail }));
vi.mock('./notifications.js', () => ({
  addNotificationOnce: doubles.addNotificationOnce, NOTIFICATION_TYPES: { SCHEDULED_SEND: 'scheduled_send' },
}));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'America/New_York' }));

const FILE = join('/mock/messages', 'drafts.json');
const NOW = Date.parse('2026-10-06T18:00:00.000Z');
const MINUTE = 60_000;
const at = minutes => new Date(NOW + minutes * MINUTE).toISOString();
const approved = { id: 'draft-1', accountId: 'account-1', status: 'approved', sendVia: 'api', to: ['alice@example.com'], body: 'Example message' };
const seed = (...drafts) => doubles.files.set(FILE, JSON.stringify(drafts.map(draft => ({ ...approved, ...draft }))));
const stored = (id = 'draft-1') => JSON.parse(doubles.files.get(FILE)).find(draft => draft.id === id);
const notices = () => doubles.addNotificationOnce.mock.calls.map(([, , notice]) => notice);

let modules;
/** A start of PortOS: new modules over the same stored drafts. */
async function startPortos() {
  (await modules?.scheduler)?.cancelAll();
  vi.resetModules();
  modules = {
    scheduler: await import('./eventScheduler.js'), drafts: await import('./messageDrafts.js'), sender: await import('./messageSender.js'),
  };
  await modules.drafts.initializeMessageDrafts();
  const { initMessageScheduledSends } = await import('./messageScheduledSends.js');
  await initMessageScheduledSends();
  return modules;
}
const pass = minutes => vi.advanceTimersByTimeAsync(minutes * MINUTE);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  doubles.files.clear();
  doubles.getAccount.mockResolvedValue({ id: 'account-1', type: 'gmail' });
  doubles.sendGmail.mockResolvedValue({ success: true });
  doubles.addNotificationOnce.mockResolvedValue({});
});
afterEach(() => {
  modules?.scheduler.cancelAll();
  vi.useRealTimers();
});

describe('a scheduled draft', () => {
  it('sends once at its time', async () => {
    seed({});
    const { sender } = await startPortos();
    expect(await sender.scheduleDraft('draft-1', at(60))).toMatchObject({ status: 'approved', sendAt: at(60) });

    await pass(59);
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    await pass(1);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ status: 'sent', sendAttempts: [{ outcome: 'sent', scheduledFor: at(60) }] });
    expect(stored()).not.toHaveProperty('sendAt');

    await pass(24 * 60);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([]);
  });

  it('sends once after a restart before its time', async () => {
    seed({});
    await (await startPortos()).sender.scheduleDraft('draft-1', at(60));
    await pass(30);
    await startPortos();
    await pass(30);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
  });

  it('sends only at the last chosen time', async () => {
    seed({});
    const { sender } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    await sender.scheduleDraft('draft-1', at(120));
    await pass(119);
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    await pass(1);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the timer claims first', doubles.sendGmail, { success: true }, { success: false, code: 'DRAFT_STATE_CONFLICT' }],
    ['the user claims first', doubles.getAccount, { id: 'account-1', type: 'gmail' }, { success: true }],
  ])('sends one message when the user chooses Send now as the timer fires and %s', async (_what, slowStep, answer, manualResult) => {
    seed({});
    const { sender } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    slowStep.mockImplementationOnce(() => new Promise(resolve => { setTimeout(resolve, MINUTE, answer); }));
    await pass(60);
    const manual = sender.sendDraft('draft-1');
    await pass(5);
    expect(await manual).toMatchObject(manualResult);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
    expect(stored().status).toBe('sent');
    expect(notices()).toEqual([]);
  });

  it.each([
    ['is edited', drafts => drafts.updateDraft('draft-1', { body: 'Changed' })],
    ['is edited and approved again in one update', drafts => drafts.updateDraft('draft-1', { body: 'Changed', status: 'approved' })],
    ['loses its approval', drafts => drafts.updateDraft('draft-1', { status: 'draft' })],
    ['loses and regains its approval', async drafts => { await drafts.updateDraft('draft-1', { status: 'draft' }); await drafts.approveDraft('draft-1'); }],
    ['is deleted', drafts => drafts.deleteDraft('draft-1')],
    ['has its time cancelled', drafts => drafts.cancelDraftSend('draft-1')],
  ])('does not send when it %s', async (_what, change) => {
    seed({});
    const { sender, drafts, scheduler } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    await change(drafts);
    expect(stored() ?? {}).not.toHaveProperty('sendAt');
    expect(scheduler.getScheduledEvents()).toEqual([]);
    await pass(120);
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it('keeps its time when an edit changes nothing', async () => {
    seed({});
    const { sender, drafts } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    expect(await drafts.updateDraft('draft-1', { body: approved.body })).toMatchObject({ status: 'approved', sendAt: at(60) });
  });

  it('does not send when the user moves its time while the send is prepared', async () => {
    seed({});
    const { sender } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    doubles.getAccount.mockImplementationOnce(() => new Promise(resolve => { setTimeout(resolve, MINUTE, { id: 'account-1', type: 'gmail' }); }));
    await pass(60);
    await sender.scheduleDraft('draft-1', at(180));
    await pass(5);
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ status: 'approved', sendAt: at(180) });
    await pass(115);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual([]);
  });
});

describe('a time that passed while PortOS was off', () => {
  it('sends up to 30 minutes late, after the accounts had time to connect', async () => {
    seed({ sendAt: at(-28) });
    await startPortos();
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    await pass(1);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
  });

  it('does not send later than that, keeps the approval and tells the user once', async () => {
    seed({ sendAt: at(-31) });
    await startPortos();
    await pass(1);
    await startPortos();
    await pass(1);
    expect(doubles.sendGmail).not.toHaveBeenCalled();
    expect(stored().status).toBe('approved');
    expect(stored()).not.toHaveProperty('sendAt');
    expect(notices()).toEqual([expect.objectContaining({
      type: 'scheduled_send', link: '/messages/drafts', title: 'A scheduled message was not sent', description: expect.stringContaining('1:29 PM EDT'),
    })]);
    expect(JSON.stringify(notices())).not.toMatch(/alice|Example message/);
  });

  it('leaves a send that a crash cut off for the user to check, and does not repeat it', async () => {
    seed({});
    const { sender } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    doubles.sendGmail.mockImplementationOnce(() => new Promise(() => {}));
    await pass(60);
    expect(stored().status).toBe('sending');

    await startPortos();
    await pass(60);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(1);
    expect(stored().status).toBe('delivery_unknown');
    expect(notices()).toEqual([expect.objectContaining({ title: 'Check whether a scheduled message was sent' })]);
  });
});

describe('a scheduled send that does not succeed', () => {
  it.each([
    ['is refused before it starts', () => doubles.getAccount.mockResolvedValue({ id: 'account-1', type: 'gmail', canSend: false }), 'approved', /isn't supported yet/, 0],
    ['cannot be checked', () => doubles.getAccount.mockRejectedValue(Object.assign(new Error('Rejected alice@example.com'), { status: 400 })), 'approved', /unexpected error/, 0],
    ['fails', () => doubles.sendGmail.mockResolvedValue({ success: false, error: 'Gmail refused the message' }), 'failed', /Approve the draft again.*Gmail refused/, 1],
    ['is uncertain', () => doubles.sendGmail.mockResolvedValue({ success: false, deliveryUnknown: true, error: 'No answer' }), 'delivery_unknown', /cannot tell/, 1],
  ])('tells the user and never tries again when it %s', async (_what, arrange, status, description, sends) => {
    seed({});
    const { sender } = await startPortos();
    await sender.scheduleDraft('draft-1', at(60));
    arrange();
    await pass(60);
    await startPortos();
    await pass(60);
    expect(doubles.sendGmail).toHaveBeenCalledTimes(sends);
    expect(stored().status).toBe(status);
    expect(stored()).not.toHaveProperty('sendAt');
    expect(new Set(notices().map(notice => notice.metadata.scheduledSend))).toEqual(new Set([`draft-1:${at(60)}`]));
    expect(notices()[0].description).toMatch(description);
    expect(JSON.stringify(notices())).not.toContain('secret path');
  });
});

describe('choosing a time', () => {
  it.each([
    ['is not approved', { status: 'draft' }, at(60), { status: 409, code: 'DRAFT_STATE_CONFLICT' }],
    ['would leave in the past', {}, at(-1), { status: 400, code: 'SEND_TIME_PASSED' }],
  ])('is refused for a draft that %s', async (_what, draft, sendAt, refusal) => {
    seed(draft);
    const { sender } = await startPortos();
    await expect(sender.scheduleDraft('draft-1', sendAt)).rejects.toMatchObject(refusal);
    expect(stored()).not.toHaveProperty('sendAt');
  });

  it('is refused for an account that cannot send', async () => {
    seed({});
    const { sender } = await startPortos();
    doubles.getAccount.mockResolvedValue({ id: 'account-1', type: 'gmail', canSend: false });
    await expect(sender.scheduleDraft('draft-1', at(60))).rejects.toMatchObject({ status: 501, code: 'SEND_NOT_SUPPORTED' });
  });

  it('is refused while nothing would send the draft', async () => {
    seed({});
    vi.resetModules();
    const { scheduleDraft } = await import('./messageSender.js');
    await expect(scheduleDraft('draft-1', at(60))).rejects.toMatchObject({ status: 503, code: 'SCHEDULED_SENDS_UNAVAILABLE' });
  });

  it('cannot be undone once the send started', async () => {
    seed({ status: 'sent' });
    const { drafts } = await startPortos();
    await expect(drafts.cancelDraftSend('draft-1')).rejects.toMatchObject({ status: 409, code: 'DRAFT_NOT_SCHEDULED' });
  });
});
