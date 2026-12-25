import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  runSqliteWorker: vi.fn(),
  getAccount: vi.fn(),
  readBlocklist: vi.fn(),
}));

vi.mock('../../lib/childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  execFile: mocks.execFile,
}));

vi.mock('../../lib/sqliteWorker.js', () => ({
  runSqliteWorker: mocks.runSqliteWorker,
}));

vi.mock('../messageAccounts.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAccount: mocks.getAccount,
}));

vi.mock('../imessagePrivacy.js', async (importOriginal) => ({
  ...await importOriginal(),
  readBlocklist: mocks.readBlocklist,
}));

const { sendImessageDraft } = await import('./imessage.js');
const { withImessagePrivacyLock } = await import('../imessagePrivacy.js');

const ACCOUNT = { id: 'imsg-1', type: 'imessage', enabled: true };
const DRAFT = { body: 'Confirmed reply' };
const DELIVERY = { chatId: 'iMessage;-;peer@example.com', replyToId: 'incoming-guid-1' };

describe('sendImessageDraft dispatch-boundary recheck', () => {
  let restorePlatform;

  beforeEach(() => {
    restorePlatform = pinPlatform('darwin');
    mocks.execFile.mockReset();
    mocks.runSqliteWorker.mockReset();
    mocks.getAccount.mockReset().mockResolvedValue({ ...ACCOUNT });
    mocks.readBlocklist.mockReset().mockResolvedValue({ handles: [], updatedAt: null });
  });

  afterEach(() => {
    restorePlatform();
  });

  it('refuses send without invoking osascript if account is disabled while worker verification is queued', async () => {
    const verifyStarted = Promise.withResolvers();
    const verifyGate = Promise.withResolvers();
    mocks.runSqliteWorker.mockImplementationOnce(async (op) => {
      expect(op).toBe('imessage:verifyReplyTarget');
      verifyStarted.resolve();
      return verifyGate.promise;
    });

    const sendPromise = sendImessageDraft(ACCOUNT, DRAFT, DELIVERY);
    await verifyStarted.promise;

    // Disable the account while verification is waiting in the worker queue.
    mocks.getAccount.mockResolvedValue({ ...ACCOUNT, enabled: false });
    verifyGate.resolve({ reply: { handle: 'peer@example.com' }, lastRow: 10 });

    const result = await sendPromise;
    expect(result).toEqual({
      success: false,
      status: 409,
      code: 'IMESSAGE_ACCOUNT_UNAVAILABLE',
      error: 'This Mac’s iMessage account is unavailable.',
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('refuses send without invoking osascript if verified sender is blocked while worker verification is queued', async () => {
    const verifyStarted = Promise.withResolvers();
    const verifyGate = Promise.withResolvers();
    mocks.runSqliteWorker.mockImplementationOnce(async (op) => {
      expect(op).toBe('imessage:verifyReplyTarget');
      verifyStarted.resolve();
      return verifyGate.promise;
    });

    const sendPromise = sendImessageDraft(ACCOUNT, DRAFT, DELIVERY);
    await verifyStarted.promise;

    // Block the verified sender while verification is waiting in the worker queue.
    mocks.readBlocklist.mockResolvedValue({ handles: ['peer@example.com'], updatedAt: '2026-12-24T00:00:00.000Z' });
    verifyGate.resolve({ reply: { handle: 'Peer@Example.com' }, lastRow: 10 });

    const result = await sendPromise;
    expect(result).toEqual({
      success: false,
      status: 404,
      code: 'IMESSAGE_REPLY_NOT_FOUND',
      error: 'This message is no longer in that iMessage conversation.',
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('waits for an in-flight privacy lock mutation before checking blocklist at dispatch boundary', async () => {
    const verifyStarted = Promise.withResolvers();
    const verifyGate = Promise.withResolvers();
    const privacyLockAcquired = Promise.withResolvers();
    const privacyMutationGate = Promise.withResolvers();

    mocks.runSqliteWorker.mockImplementationOnce(async () => {
      verifyStarted.resolve();
      return verifyGate.promise;
    });

    const sendPromise = sendImessageDraft(ACCOUNT, DRAFT, DELIVERY);
    await verifyStarted.promise;

    // Start a concurrent blocklist update holding the privacy lock before verification resolves.
    const blockMutation = withImessagePrivacyLock(async () => {
      privacyLockAcquired.resolve();
      await privacyMutationGate.promise;
      mocks.readBlocklist.mockResolvedValue({ handles: ['peer@example.com'], updatedAt: '2026-12-24T00:00:00.000Z' });
    });
    await privacyLockAcquired.promise;

    // Verification resolves while the privacy lock is still held; send must wait for the mutation.
    verifyGate.resolve({ reply: { handle: 'peer@example.com' }, lastRow: 10 });
    await Promise.resolve();
    expect(mocks.execFile).not.toHaveBeenCalled();

    privacyMutationGate.resolve();
    await blockMutation;

    const result = await sendPromise;
    expect(result).toEqual({
      success: false,
      status: 404,
      code: 'IMESSAGE_REPLY_NOT_FOUND',
      error: 'This message is no longer in that iMessage conversation.',
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('refuses send without invoking osascript if account is disabled while readBlocklist waits', async () => {
    const blocklistStarted = Promise.withResolvers();
    const blocklistGate = Promise.withResolvers();
    mocks.runSqliteWorker.mockResolvedValueOnce({ reply: { handle: 'peer@example.com' }, lastRow: 10 });
    mocks.readBlocklist.mockImplementationOnce(async () => {
      blocklistStarted.resolve();
      return blocklistGate.promise;
    });

    const sendPromise = sendImessageDraft(ACCOUNT, DRAFT, DELIVERY);
    await blocklistStarted.promise;

    // Disable the account while readBlocklist is awaiting I/O inside the privacy lock.
    mocks.getAccount.mockResolvedValue({ ...ACCOUNT, enabled: false });
    blocklistGate.resolve({ handles: [], updatedAt: null });

    const result = await sendPromise;
    expect(result).toEqual({
      success: false,
      status: 409,
      code: 'IMESSAGE_ACCOUNT_UNAVAILABLE',
      error: 'This Mac’s iMessage account is unavailable.',
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('preserves post-send ambiguity error without retrying osascript', async () => {
    mocks.runSqliteWorker
      .mockResolvedValueOnce({ reply: { handle: 'peer@example.com' }, lastRow: 10 })
      .mockResolvedValueOnce({ guids: ['sent-1', 'sent-2'] });
    mocks.execFile.mockImplementationOnce((_file, _args, _opts, cb) => cb(null, '', ''));

    await expect(sendImessageDraft(ACCOUNT, DRAFT, DELIVERY))
      .rejects.toThrow('A matching sent row could not be confirmed in Messages');
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
  });
});
