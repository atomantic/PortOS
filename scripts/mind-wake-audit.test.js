import { expect, it, vi } from 'vitest';
import { collectMindWakeAudit } from './mind-wake-audit.js';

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
