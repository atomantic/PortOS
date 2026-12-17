import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultPersistentMindState, normalizePersistentMindState, PERSISTENT_MIND_LIMITS } from '../../lib/persistent/persistentMind.js';

const mock = vi.hoisted(() => ({
  root: null,
  updateInProgress: false,
  imageCapability: { status: 'supported', reason: 'Supported.' },
  provider: { id: 'example-cloud', type: 'api' },
  appendMindEvent: vi.fn(),
  cleanup: vi.fn(),
  removeMarker: vi.fn(),
}));

vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn(async () => mock.root) }));
vi.mock('../agent/agentRunEventLog.js', () => ({ appendMindEvent: (...args) => mock.appendMindEvent(...args) }));
vi.mock('../updateChecker.js', () => ({ isUpdateInProgress: () => mock.updateInProgress }));
vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn(async () => mock.provider) }));
vi.mock('./persistentMindImageCapability.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolvePersistentMindImageCapability: vi.fn(async () => mock.imageCapability),
}));
vi.mock('./persistentMindAttachments.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    attachmentFailure: actual.attachmentFailure,
    cleanupPersistentMindAttachments: (...args) => mock.cleanup(...args),
    removePendingAttachmentMarker: (...args) => mock.removeMarker(...args),
    // Storage verification is the attachment module's concern; model its lookup/claim rules only.
    resolveMessageAttachments: async (mind, ids, messageId) => {
      const byId = new Map(mind.pendingAttachments.map((a) => [a.attachmentId, a]));
      const attachments = [];
      for (const id of ids) {
        const found = byId.get(id);
        if (!found) return { error: actual.attachmentFailure('not found', { code: 'ATTACHMENT_NOT_FOUND' }) };
        if (found.claimedBy && found.claimedBy !== messageId) {
          return { error: actual.attachmentFailure('claimed', { code: 'ATTACHMENT_ALREADY_CLAIMED', status: 409 }) };
        }
        attachments.push(found);
      }
      return { attachments };
    },
  };
});

const { admitPersistentMindMessage } = await import('./persistentMindMessageIntake.js');

const pending = (id, extra = {}) => ({
  attachmentId: id, filename: `${id}.png`, originalName: `${id}.png`, mimeType: 'image/png', size: 100,
  uploadedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  claimedBy: null, claimedAt: null, claimIndex: null, ...extra,
});

function makeHarness(mindOverrides = {}, config = {}) {
  mock.root = { config, persistentMind: { ...createDefaultPersistentMindState(), ...mindOverrides } };
  const env = {
    resetUsageLimitProbe: vi.fn(),
    armWatchdog: vi.fn(),
    scheduleNextWake: vi.fn(async () => {}),
    emitMindStatus: vi.fn(),
    mutateMindState: async (fn) => {
      const mind = normalizePersistentMindState(mock.root.persistentMind);
      const out = await fn(mind, mock.root);
      mock.root.persistentMind = normalizePersistentMindState(out.mind);
      return { state: mock.root.persistentMind, value: out.value };
    },
  };
  const admit = (input) => admitPersistentMindMessage(input, env);
  return { env, admit, mind: () => mock.root.persistentMind };
}

beforeEach(() => {
  mock.updateInProgress = false;
  mock.imageCapability = { status: 'supported', reason: 'Supported.' };
  mock.provider = { id: 'example-cloud', type: 'api' };
  mock.appendMindEvent.mockReset().mockResolvedValue({ appended: true });
  mock.cleanup.mockReset().mockResolvedValue(undefined);
  mock.removeMarker.mockReset().mockResolvedValue(true);
});

describe('admitPersistentMindMessage validation', () => {
  it.each([
    ['empty text and no images', { id: 'm1', text: '   ' }],
    ['missing text', { id: 'm1' }],
    ['blank id', { id: '   ', text: 'hi' }],
    ['non-array images', { id: 'm1', text: 'hi', images: 'a' }],
    ['malformed attachment id', { id: 'm1', text: 'hi', images: ['bad id!'] }],
    ['duplicate attachment ids', { id: 'm1', text: 'hi', images: ['a', 'a'] }],
    ['too many attachments', { id: 'm1', text: 'hi', images: Array.from({ length: PERSISTENT_MIND_LIMITS.MAX_MESSAGE_IMAGES + 1 }, (_, i) => `a${i}`) }],
  ])('rejects %s with a validation error and touches no state', async (_label, input) => {
    const { admit, env, mind } = makeHarness();
    const result = await admit(input);
    expect(result).toMatchObject({ success: false, code: 'VALIDATION_ERROR', status: 400 });
    expect(mind().queuedMessages).toEqual([]);
    expect(env.emitMindStatus).not.toHaveBeenCalled();
    expect(mock.appendMindEvent).not.toHaveBeenCalled();
  });

  it('rejects a temporary selection that does not match the submitted preset id', async () => {
    const { admit } = makeHarness();
    const result = await admit({ id: 'm1', text: 'hi', thinkingPresetId: 'deep', thinkingPreset: { id: 'other' } });
    expect(result).toMatchObject({ success: false, code: 'VALIDATION_ERROR' });
  });

  it('rejects a thinking preset that is not configured', async () => {
    const { admit, mind } = makeHarness();
    const result = await admit({ id: 'm1', text: 'hi', thinkingPresetId: 'missing' });
    expect(result).toMatchObject({ success: false, code: 'THINKING_PRESET_UNAVAILABLE', status: 422 });
    expect(mind().queuedMessages).toEqual([]);
  });
});

describe('admitPersistentMindMessage admission', () => {
  it('queues a text message, trims it, wakes the mind and records the accepted event', async () => {
    const { admit, env, mind } = makeHarness({ status: 'paused', pauseReason: 'operator pause', enabled: false, started: false });
    const result = await admit({ id: ' m1 ', text: '  hello  ', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(result).toEqual({ success: true, duplicate: false, messageId: 'm1' });
    expect(mind().queuedMessages).toEqual([expect.objectContaining({ id: 'm1', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z' })]);
    expect(mind()).toMatchObject({ enabled: true, started: true, status: 'waiting', pauseReason: null, nextEligibleWakeAt: null });
    expect(mock.cleanup).toHaveBeenCalledTimes(1);
    expect(env.resetUsageLimitProbe).toHaveBeenCalledTimes(1);
    expect(env.armWatchdog).toHaveBeenCalledTimes(1);
    expect(env.scheduleNextWake).toHaveBeenCalledTimes(1);
    expect(env.emitMindStatus).toHaveBeenCalledTimes(1);
    expect(mock.appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'mind.message.accepted', eventId: 'mind-message:m1', at: '2026-01-01T00:00:00.000Z',
      data: expect.objectContaining({ messageId: 'm1', displayText: 'hello', textChars: 5, imageCount: 0 }),
    }));
  });

  it('never leaks the accepted message body in the public result', async () => {
    const { admit } = makeHarness();
    expect(Object.keys(await admit({ id: 'm1', text: 'hello' })).sort()).toEqual(['duplicate', 'messageId', 'success']);
  });

  it('truncates over-long text to the message limit', async () => {
    const { admit, mind } = makeHarness();
    await admit({ id: 'm1', text: 'x'.repeat(PERSISTENT_MIND_LIMITS.MAX_MESSAGE_CHARS + 50) });
    expect(mind().queuedMessages[0].text).toHaveLength(PERSISTENT_MIND_LIMITS.MAX_MESSAGE_CHARS);
  });

  it('falls back to the current time for an unparseable createdAt', async () => {
    const { admit, mind } = makeHarness();
    await admit({ id: 'm1', text: 'hi', createdAt: 'yesterday-ish' });
    expect(Number.isFinite(Date.parse(mind().queuedMessages[0].createdAt))).toBe(true);
  });

  it('keeps the status of an in-flight turn but still queues the message FIFO', async () => {
    const activeTurn = {
      id: 'turn-1', wake: { kind: 'self', id: 'w', reason: 'r', sourceTurnId: 's', scheduleKind: 'requested', createdAt: new Date().toISOString(), notBefore: null },
      startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
    };
    const { admit, mind } = makeHarness({ enabled: true, started: true, status: 'thinking', activeTurn });
    await admit({ id: 'm1', text: 'hi' });
    expect(mind().status).toBe('thinking');
    expect(mind().queuedMessages.map((m) => m.id)).toEqual(['m1']);
  });

  it('refuses a new message once the queue is full', async () => {
    const full = Array.from({ length: PERSISTENT_MIND_LIMITS.MAX_QUEUED_MESSAGES }, (_, i) => ({ id: `q${i}`, text: 'queued', createdAt: new Date().toISOString() }));
    const { admit, env, mind } = makeHarness({ queuedMessages: full });
    const result = await admit({ id: 'new', text: 'hi' });
    expect(result).toMatchObject({ success: false, code: 'QUEUE_FULL', status: 409 });
    expect(mind().queuedMessages).toHaveLength(PERSISTENT_MIND_LIMITS.MAX_QUEUED_MESSAGES);
    expect(env.resetUsageLimitProbe).not.toHaveBeenCalled();
    expect(mock.appendMindEvent).not.toHaveBeenCalled();
  });
});

describe('admitPersistentMindMessage idempotency', () => {
  it('treats a retry of a still-queued message as a duplicate without queueing again or resetting the probe', async () => {
    const { admit, env, mind } = makeHarness();
    await admit({ id: 'm1', text: 'hello' });
    env.resetUsageLimitProbe.mockClear();
    env.armWatchdog.mockClear();
    const retry = await admit({ id: 'm1', text: 'hello' });
    expect(retry).toEqual({ success: true, duplicate: true, messageId: 'm1' });
    expect(mind().queuedMessages).toHaveLength(1);
    expect(env.resetUsageLimitProbe).not.toHaveBeenCalled();
    expect(env.armWatchdog).not.toHaveBeenCalled();
    // The stable event id is retried so a dropped first append is repaired.
    expect(mock.appendMindEvent).toHaveBeenCalledTimes(2);
    expect(mock.appendMindEvent.mock.calls[1][0].eventId).toBe('mind-message:m1');
  });

  it('rejects a retry that changes the text', async () => {
    const { admit } = makeHarness();
    await admit({ id: 'm1', text: 'hello' });
    expect(await admit({ id: 'm1', text: 'goodbye' })).toMatchObject({ success: false, code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('rejects a retry that changes the thinking preset', async () => {
    const { admit } = makeHarness();
    await admit({ id: 'm1', text: 'hello' });
    expect(await admit({ id: 'm1', text: 'hello', thinkingPresetId: 'deep' })).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('accepts a retry of an already completed message when the content fingerprint matches', async () => {
    const { admit, mind } = makeHarness();
    await admit({ id: 'm1', text: 'hello' });
    // Complete the message: it leaves the queue but its receipt remains.
    const done = normalizePersistentMindState(mock.root.persistentMind);
    mock.root.persistentMind = normalizePersistentMindState({
      ...done,
      queuedMessages: [],
      recentMessageIds: ['m1'],
      recentMessageFingerprints: [{ id: 'm1', fingerprint: (await import('../../lib/persistent/persistentMind.js')).persistentMindMessageFingerprint({ text: 'hello', images: [] }) }],
    });
    expect(await admit({ id: 'm1', text: 'hello' })).toEqual({ success: true, duplicate: true, messageId: 'm1' });
    expect(await admit({ id: 'm1', text: 'different' })).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(mind().queuedMessages).toEqual([]);
  });

  it('refuses a completed message whose receipt predates retry verification', async () => {
    const { admit } = makeHarness({ recentMessageIds: ['old'] });
    expect(await admit({ id: 'old', text: 'hello' })).toMatchObject({
      success: false, code: 'IDEMPOTENCY_CONFLICT', error: expect.stringContaining('predates retry verification'),
    });
  });
});

describe('admitPersistentMindMessage attachments', () => {
  it('claims the requested attachments for the message in request order and removes their pending markers', async () => {
    const { admit, mind } = makeHarness({ pendingAttachments: [pending('imgA'), pending('imgB')] });
    const result = await admit({ id: 'm1', text: 'look', images: ['imgB', { attachmentId: 'imgA' }] });
    expect(result).toMatchObject({ success: true, duplicate: false });
    expect(mind().queuedMessages[0].images.map((i) => i.attachmentId)).toEqual(['imgB', 'imgA']);
    const claimed = Object.fromEntries(mind().pendingAttachments.map((a) => [a.attachmentId, a]));
    expect(claimed.imgB).toMatchObject({ claimedBy: 'm1', claimIndex: 0, expiresAt: null });
    expect(claimed.imgA).toMatchObject({ claimedBy: 'm1', claimIndex: 1, expiresAt: null });
    expect(mock.removeMarker.mock.calls.map(([id]) => id)).toEqual(['imgB', 'imgA']);
    expect(mock.appendMindEvent.mock.calls[0][0].data).toMatchObject({ imageCount: 2 });
  });

  it('admits an image-only message', async () => {
    const { admit, mind } = makeHarness({ pendingAttachments: [pending('imgA')] });
    expect((await admit({ id: 'm1', images: ['imgA'] })).success).toBe(true);
    expect(mind().queuedMessages[0].text).toBe('');
  });

  it('refuses an unknown attachment and leaves nothing claimed', async () => {
    const { admit, mind } = makeHarness();
    expect(await admit({ id: 'm1', text: 'hi', images: ['ghost'] })).toMatchObject({ success: false, code: 'ATTACHMENT_NOT_FOUND' });
    expect(mind().queuedMessages).toEqual([]);
    expect(mock.removeMarker).not.toHaveBeenCalled();
  });

  it('refuses an attachment already claimed by another message', async () => {
    const { admit, mind } = makeHarness({ pendingAttachments: [pending('imgA', { claimedBy: 'other', expiresAt: null })] });
    expect(await admit({ id: 'm1', text: 'hi', images: ['imgA'] })).toMatchObject({ success: false, code: 'ATTACHMENT_ALREADY_CLAIMED', status: 409 });
    expect(mind().queuedMessages).toEqual([]);
  });

  it('refuses images the pinned route cannot read', async () => {
    mock.imageCapability = { status: 'unsupported', reason: 'This model cannot read images.' };
    const { admit, mind } = makeHarness({ pendingAttachments: [pending('imgA')] }, { persistentMindProfile: { providerId: 'example-cloud', model: 'text-only' } });
    expect(await admit({ id: 'm1', text: 'hi', images: ['imgA'] })).toMatchObject({
      success: false, code: 'IMAGE_CAPABILITY_UNSUPPORTED', status: 422, error: 'This model cannot read images.',
    });
    expect(mind().queuedMessages).toEqual([]);
    expect(mind().pendingAttachments[0].claimedBy).toBeNull();
  });

  it('accepts images when the pinned route can read them', async () => {
    const { admit } = makeHarness({ pendingAttachments: [pending('imgA')] }, { persistentMindProfile: { providerId: 'example-cloud', model: 'vision' } });
    expect((await admit({ id: 'm1', text: 'hi', images: ['imgA'] })).success).toBe(true);
  });

  it('pauses image admission while a PortOS update is in progress but still accepts text', async () => {
    mock.updateInProgress = true;
    const { admit, mind } = makeHarness({ pendingAttachments: [pending('imgA')] });
    expect(await admit({ id: 'm1', text: 'hi', images: ['imgA'] })).toMatchObject({ success: false, code: 'UPDATE_IN_PROGRESS', status: 409 });
    expect((await admit({ id: 'm2', text: 'plain' })).success).toBe(true);
    expect(mind().queuedMessages.map((m) => m.id)).toEqual(['m2']);
  });

  it('rejects a retry that references different images than the original', async () => {
    const { admit } = makeHarness({ pendingAttachments: [pending('imgA'), pending('imgB')] });
    await admit({ id: 'm1', text: 'hi', images: ['imgA'] });
    expect(await admit({ id: 'm1', text: 'hi', images: ['imgB'] })).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await admit({ id: 'm1', text: 'hi' })).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});
