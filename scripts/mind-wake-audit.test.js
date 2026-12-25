import { expect, it, vi } from 'vitest';
import { collectMindWakeAudit, DEFAULT_MAX_WAKES, parseAuditArgs, readJobWakeCursor, runMindWakeAudit } from './mind-wake-audit.js';

const event = (sequence, kind, turnId, data = {}) => ({
  sequence, eventId: `event-${sequence}`, kind, turnId, at: new Date(sequence * 1000).toISOString(), data,
});

it('pairs a wake crossing pages with its actual tool and final receipts', async () => {
  const getPage = vi.fn()
    .mockResolvedValueOnce({ events: [event(2, 'mind.wake', 'a')], hasMore: true, cursor: '2:event-2' })
    .mockResolvedValueOnce({ events: [
      event(3, 'mind.capability.result', 'a', { tool: 'x-saved.close', success: false }),
      event(4, 'mind.reply', 'a', { displayText: 'I closed it' }),
      event(5, 'mind.turn.completed', 'a'),
    ] });
  const result = await collectMindWakeAudit(getPage, { cursor: '1:event-1' });
  expect(getPage.mock.calls).toEqual([['1:event-1'], ['2:event-2']]);
  expect(result).toMatchObject({ checkpoint: '5:event-5', coverage: 'complete', wakes: [
    { turnId: 'a', reported: 'I closed it', tools: { 'x-saved.close': { succeeded: 0, failed: 1 } } },
  ] });
});

it('replays the incomplete wake instead of advancing past its first event', async () => {
  const events = [event(2, 'mind.wake', 'a'), event(3, 'mind.turn.completed', 'a'),
    event(4, 'mind.wake', 'b'), event(5, 'mind.capability.result', 'b', { tool: 'x-saved.list', success: true })];
  await expect(collectMindWakeAudit(async () => ({ events }), { cursor: '1:event-1' })).resolves.toMatchObject({
    coverage: 'partial-progress', deferredOpenWake: 'b', checkpoint: '3:event-3', wakes: [{ turnId: 'a' }],
  });
});

it('does not quietly replace a missing cursor with a partial tail', async () => {
  await expect(collectMindWakeAudit(async () => ({ events: [], gap: true }), { cursor: '1:event-1' }))
    .resolves.toMatchObject({ coverage: 'gap', checkpoint: null, wakes: [] });
});

it('covers a paused wake followed by a completed wake', async () => {
  const events = [event(2, 'mind.wake', 'a'), event(3, 'mind.paused', 'a'),
    event(4, 'mind.wake', 'b'), event(5, 'mind.turn.completed', 'b')];
  await expect(collectMindWakeAudit(async () => ({ events }), { cursor: '1:event-1' })).resolves.toMatchObject({
    coverage: 'complete', checkpoint: '5:event-5',
    wakes: [{ turnId: 'a', state: 'mind.paused' }, { turnId: 'b', state: 'mind.turn.completed' }],
  });
});

it('audits at most DEFAULT_MAX_WAKES (60) wakes by default and resumes with the oldest unreviewed wake', async () => {
  expect(DEFAULT_MAX_WAKES).toBe(60);
  const total = DEFAULT_MAX_WAKES + 2;
  const events = Array.from({ length: total }, (_, i) => [
    event(2 + i * 2, 'mind.wake', `wake-${i}`),
    event(3 + i * 2, 'mind.turn.completed', `wake-${i}`),
  ]).flat();
  const getPage = async (cursor) => ({ events: events.filter(row => row.sequence > Number(cursor.split(':')[0])) });
  const first = await collectMindWakeAudit(getPage, { cursor: '1:event-1' });
  const lastInFirstBatchSeq = 1 + DEFAULT_MAX_WAKES * 2;
  expect(first).toMatchObject({
    coverage: 'partial-progress',
    batchLimitReached: true,
    checkpoint: `${lastInFirstBatchSeq}:event-${lastInFirstBatchSeq}`,
    lastReviewedWake: { turnId: `wake-${DEFAULT_MAX_WAKES - 1}`, endedAt: new Date(lastInFirstBatchSeq * 1000).toISOString() },
  });
  expect(first.wakes).toHaveLength(DEFAULT_MAX_WAKES);
  const second = await collectMindWakeAudit(getPage, { cursor: first.checkpoint, maxWakes: 1 });
  expect(second).toMatchObject({
    coverage: 'partial-progress',
    checkpoint: `${lastInFirstBatchSeq + 2}:event-${lastInFirstBatchSeq + 2}`,
    wakes: [{ turnId: `wake-${DEFAULT_MAX_WAKES}` }],
  });
  const third = await collectMindWakeAudit(getPage, { cursor: second.checkpoint, maxWakes: 1 });
  expect(third).toMatchObject({ coverage: 'complete', batchLimitReached: false, wakes: [{ turnId: `wake-${DEFAULT_MAX_WAKES + 1}` }] });
});

it('does not advance across a counted wake whose final receipt is still missing', async () => {
  const events = [event(2, 'mind.wake', 'a'), event(3, 'mind.turn.completed', 'a'),
    event(4, 'mind.wake', 'b'), event(5, 'mind.capability.result', 'b', { success: true })];
  const result = await collectMindWakeAudit(async () => ({ events }), { cursor: '1:event-1', maxWakes: 2 });
  expect(result).toMatchObject({ checkpoint: '3:event-3', lastReviewedWake: { turnId: 'a' },
    wakes: [{ turnId: 'a' }], deferredOpenWake: 'b', batchLimitReached: false });
});

it('holds a checkpoint when receipts cross the boundary rather than losing either wake', async () => {
  const events = [event(2, 'mind.wake', 'a'), event(3, 'mind.wake', 'b'),
    event(4, 'mind.turn.completed', 'a'), event(5, 'mind.turn.completed', 'b')];
  const getPage = async () => ({ events });
  await expect(collectMindWakeAudit(getPage, { cursor: '1:event-1', maxWakes: 1 }))
    .resolves.toMatchObject({ checkpoint: '1:event-1', wakes: [], batchLimitReached: true });
  await expect(collectMindWakeAudit(getPage, { cursor: '1:event-1', maxWakes: 2 }))
    .resolves.toMatchObject({ checkpoint: '5:event-5', wakes: [{ turnId: 'a' }, { turnId: 'b' }] });
});

it('parses positional cursor or --job with optional --max-wakes', () => {
  expect(parseAuditArgs(['1:event-1'])).toEqual({ cursor: '1:event-1', jobId: null, maxWakes: DEFAULT_MAX_WAKES });
  expect(parseAuditArgs(['1:event-1', '--max-wakes', '10'])).toEqual({ cursor: '1:event-1', jobId: null, maxWakes: 10 });
  expect(parseAuditArgs(['--job', 'audit-job'])).toEqual({ cursor: null, jobId: 'audit-job', maxWakes: DEFAULT_MAX_WAKES });
  expect(parseAuditArgs(['--job', 'audit-job', '--max-wakes', '25'])).toEqual({ cursor: null, jobId: 'audit-job', maxWakes: 25 });
  expect(parseAuditArgs(['--max-wakes', '25', '--job', 'audit-job'])).toEqual({ cursor: null, jobId: 'audit-job', maxWakes: 25 });
});

it('rejects invalid, missing, or mutually exclusive audit arguments', () => {
  expect(() => parseAuditArgs([])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['1:event-1', '--job', 'audit-job'])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['--job'])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['--job', '--max-wakes', '5'])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['--job', 'a', '--job', 'b'])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['--job', 'a', '--max-wakes', '0'])).toThrow(/Usage:/);
  expect(() => parseAuditArgs(['--unknown', '1:event-1'])).toThrow(/Usage:/);
});

it('reads and validates the wake-cursor from the job notepad without falling back', async () => {
  const get = vi.fn().mockResolvedValueOnce({ key: 'wake-cursor', value: '42:evt-42' });
  await expect(readJobWakeCursor(get, 'job/1')).resolves.toBe('42:evt-42');
  expect(get).toHaveBeenCalledWith('/api/cos/jobs/job%2F1/notepad/wake-cursor');

  for (const bad of [null, {}, { value: '' }, { value: '42' }, { value: 'abc:evt' }, { value: '42:has space' }, { value: 42 }]) {
    await expect(readJobWakeCursor(async () => bad, 'job-1')).rejects.toThrow(/missing or malformed/);
  }
});

it('runs read-only audit from --job notepad cursor and propagates missing key errors', async () => {
  const requestApi = vi.fn(async (url, opts) => {
    expect(opts.method).toBe('GET');
    if (url === 'https://localhost:5555/api/cos/jobs/daily-audit/notepad/wake-cursor') {
      return { status: 200, text: JSON.stringify({ key: 'wake-cursor', value: '1:event-1' }) };
    }
    if (url === 'https://localhost:5555/api/cos/mind?limit=500&cursor=1%3Aevent-1') {
      return { status: 200, text: JSON.stringify({ events: [event(2, 'mind.wake', 'a'), event(3, 'mind.turn.completed', 'a')] }) };
    }
    return { status: 404, text: '{}' };
  });
  const resolveCredentials = async () => ({ url: 'https://localhost:5555', token: 'tok' });

  const result = await runMindWakeAudit(['--job', 'daily-audit', '--max-wakes', '5'], { resolveCredentials, requestApi });
  expect(result).toMatchObject({ coverage: 'complete', checkpoint: '3:event-3', maxWakes: 5, wakes: [{ turnId: 'a' }] });
  expect(requestApi).toHaveBeenCalledTimes(2);

  await expect(runMindWakeAudit(['--job', 'missing-job'], {
    resolveCredentials,
    requestApi: vi.fn(async () => ({ status: 404, text: '{}' })),
  })).rejects.toThrow(/HTTP 404/);
});
