import { describe, expect, it } from 'vitest';
import {
  galleryImageUsageEvent,
  grokTurnRepairId,
  grokFastRepairId,
  imagineEventsFromGrokSession,
  planGrokUsageRepair,
  summarizeGrokRepairAdditions,
  videoHistoryUsageEvents,
} from './grokUsageRepair.js';

const LONG_TURN = {
  sessionId: 'sess-1',
  key: 'prompt-long',
  ms: 1_700_000_000_000,
  model: 'grok-4.7',
  promptTokens: 250_000,
  tokensIn: 200_000,
  tokensOut: 1_000,
  cacheReadTokens: 50_000,
  cacheWriteTokens: 0,
};

describe('planGrokUsageRepair', () => {
  it('adds the long-context premium once, and only for turns the scan already passed', () => {
    const first = planGrokUsageRepair({
      turns: [LONG_TURN, { ...LONG_TURN, key: 'later', ms: 1_800_000_000_000 }],
      watermarkMs: 1_750_000_000_000,
      providerId: 'grok-cli',
    });
    expect(first.additions).toHaveLength(1);
    expect(first.additions[0].repairId).toBe(grokTurnRepairId('sess-1', 'prompt-long'));
    expect(first.additions[0].record.tokensIn).toBeUndefined();
    expect(first.additions[0].record.longTokensIn).toBe(200_000);
    const again = planGrokUsageRepair({
      turns: [LONG_TURN],
      repairIds: first.additions.map((item) => item.repairId),
      watermarkMs: 1_750_000_000_000,
    });
    expect(again.additions).toEqual([]);
  });

  it('skips long-context premiums when the scan has never written a watermark, and still adds media', () => {
    const plan = planGrokUsageRepair({
      turns: [LONG_TURN],
      media: [{ id: 'gallery:job-1', day: '2026-10-01', model: 'grok-imagine-image-2.0', images: 1, source: 'measured' }],
      watermarkMs: null,
    });
    expect(plan.additions.map((item) => item.repairId)).toEqual(['gallery:job-1']);
    expect(plan.notes[0]).toMatch(/no Grok usage scan has run yet/);
    expect(summarizeGrokRepairAdditions(plan.additions)).toEqual({ added: 1, turns: 0, fast: 0, images: 1, videos: 0 });
  });

  it('adds a fast premium the long-context repair id does not block', () => {
    const fast = {
      sessionId: 'sess-1', key: 'prompt-fast', ms: LONG_TURN.ms, model: 'grok-4.7',
      tokensIn: 1_000, tokensOut: 50, cacheReadTokens: 0, cacheWriteTokens: 0,
    };
    const plan = planGrokUsageRepair({
      turns: [LONG_TURN],
      fastTurns: [fast],
      watermarkMs: LONG_TURN.ms,
      repairIds: [grokTurnRepairId('sess-1', 'prompt-long')],
    });
    expect(plan.additions.map((item) => item.repairId)).toEqual([grokFastRepairId('sess-1', 'prompt-fast')]);
    expect(plan.additions[0].record.tokensIn).toBeUndefined();
    expect(plan.additions[0].record.longTokensIn).toBeUndefined();
    expect(plan.additions[0].record.fastTokensIn).toBe(1_000);
    const again = planGrokUsageRepair({
      fastTurns: [fast],
      watermarkMs: LONG_TURN.ms,
      repairIds: plan.additions.map((item) => item.repairId),
    });
    expect(again.additions).toEqual([]);
  });

  it('skips a turn with no timestamp', () => {
    const plan = planGrokUsageRepair({
      turns: [{ ...LONG_TURN, ms: null }],
      watermarkMs: 1_800_000_000_000,
    });
    expect(plan.additions).toEqual([]);
  });
});

describe('Grok media recovery', () => {
  it('bills one ACP invocation across partial updates without merging distinct calls', () => {
    const updatesText = [
      { toolCallId: 'image-1', name: 'image_edit', rawInput: { image: 'source.png' } },
      { toolCallId: 'image-1', name: 'image_edit', status: 'in_progress' },
      { toolCallId: 'image-1', status: 'completed' },
      { toolCallId: 'video-1', name: 'image_to_video', rawInput: { duration: 10 } },
      { toolCallId: 'video-1', status: 'completed' },
    ].map(update => JSON.stringify({ params: { update: { sessionUpdate: 'tool_call_update', ...update } } })).join('\n');
    const media = imagineEventsFromGrokSession({ updatesText, sessionId: 'acp', day: '2026-10-01' });
    expect(media).toEqual([
      expect.objectContaining({ id: 'session-image:acp:0', images: 1, inputImages: 1 }),
      // Retain the old occurrence ordinal so a previous repair is not rebilled.
      expect.objectContaining({ id: 'session-video:acp:2', videoSeconds: 10, inputImages: 1 }),
    ]);
    expect(planGrokUsageRepair({ media, repairIds: media.map(item => item.id) }).additions).toEqual([]);
    const anonymous = JSON.stringify({ tool_calls: [{ name: 'image_gen' }, { name: 'image_gen' }] });
    expect(imagineEventsFromGrokSession({ chatText: anonymous, sessionId: 'chat', day: '2026-10-01' })).toHaveLength(2);
  });

  it('bills the unified GenerateImage tool with its reference_image_paths as input images (#21493)', () => {
    const chatText = JSON.stringify({ tool_calls: [
      { name: 'GenerateImage', arguments: { reference_image_paths: ['a.png', 'b.png'] } },
      { name: 'GenerateImage' },
    ] });
    expect(imagineEventsFromGrokSession({ chatText, sessionId: 'unified', day: '2026-10-01' })).toEqual([
      expect.objectContaining({ images: 1, inputImages: 2 }),
      expect.objectContaining({ images: 1, inputImages: 0 }),
    ]);
  });

  it.each([null, '', '  ', 0, -1, 'invalid'])('uses estimated requested duration without positive delivery evidence (%s)', deliveredSec => {
    expect(videoHistoryUsageEvents({
      id: 'clip', modelId: 'grok', mode: 'image', duration: 10, deliveredSec, createdAt: '2026-10-03T00:00:00.000Z',
    })[0]).toMatchObject({ videoSeconds: 10, source: 'estimate' });
  });

  it('uses measured positive delivered duration', () => {
    expect(videoHistoryUsageEvents({
      id: 'clip', modelId: 'grok', mode: 'image', duration: 10, deliveredSec: '5.5', createdAt: '2026-10-03T00:00:00.000Z',
    })[0]).toMatchObject({ videoSeconds: 5.5, source: 'measured' });
  });

  it('files turns, gallery images and videos under the local day', () => {
    const createdAt = '2026-10-02T03:04:05.000Z';
    const days = (timezone) => [
      planGrokUsageRepair({ turns: [{ ...LONG_TURN, ms: Date.parse(createdAt) }], watermarkMs: Date.parse('2026-12-01T00:00:00Z'), timezone }).additions[0].day,
      galleryImageUsageEvent({ id: 'job-1', mode: 'grok', createdAt }, timezone).day,
      videoHistoryUsageEvents({ id: 'clip-1', modelId: 'grok', duration: 6, createdAt }, timezone)[0].day,
    ];
    expect(days('America/Los_Angeles')).toEqual(['2026-10-01', '2026-10-01', '2026-10-01']);
    expect(days('Australia/Sydney')).toEqual(['2026-10-02', '2026-10-02', '2026-10-02']);
  });

  it('reads a gallery sidecar and a text-to-video history row', () => {
    expect(galleryImageUsageEvent({
      id: 'job-9', mode: 'grok', createdAt: '2026-10-02T03:04:05.000Z',
      initImageFilename: 'source.png', referenceImageFilenames: ['a.png'],
    }, 'UTC')).toMatchObject({ id: 'gallery:job-9', day: '2026-10-02', images: 1, inputImages: 2 });
    expect(galleryImageUsageEvent({ id: 'local', mode: 'local', createdAt: '2026-10-02T00:00:00.000Z' })).toBeNull();
    const video = videoHistoryUsageEvents({
      id: 'clip-1', modelId: 'grok', mode: 'text', duration: 6, createdAt: '2026-10-03T00:00:00.000Z',
    });
    expect(video.map((event) => event.id)).toEqual(['video:clip-1', 'video-base:clip-1']);
    expect(video[0].videoSeconds).toBe(6);
  });

  it('ignores Imagine tool calls inside a PortOS scratch directory and defaults a missing duration', () => {
    const chat = JSON.stringify({
      type: 'assistant',
      tool_calls: [{ name: 'image_to_video', arguments: '{"prompt":"a fox"}' }],
    });
    expect(imagineEventsFromGrokSession({
      chatText: chat, sessionId: 's', cwd: '/tmp/portos-grok-abc', day: '2026-10-01',
    })).toEqual([]);
    const events = imagineEventsFromGrokSession({
      chatText: chat, sessionId: 's', cwd: '/home/example/notes', day: '2026-10-01',
    });
    expect(events).toEqual([expect.objectContaining({
      id: 'session-video:s:0', videoSeconds: 6, inputImages: 1, images: 0, source: 'estimate',
    })]);
  });
});
