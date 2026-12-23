import { describe, expect, it } from 'vitest';
import { markPostFunnelStep, summarizePostFunnel } from './postFunnel.js';

describe('markPostFunnelStep', () => {
  it('credits the explicit surface when started arrives before opened and never falls back to direct', () => {
    const afterStart = markPostFunnelStep({}, 'started', 'dashboard');
    expect(afterStart).toEqual({
      dashboard: { shown: true, opened: true, started: true },
    });
    expect(afterStart.direct).toBeUndefined();

    const afterOpen = markPostFunnelStep(afterStart, 'opened', 'dashboard');
    expect(afterOpen).toEqual(afterStart);

    const afterComplete = markPostFunnelStep(afterOpen, 'completed');
    expect(afterComplete).toEqual({
      dashboard: { shown: true, opened: true, started: true, completed: true },
    });
    expect(afterComplete.direct).toBeUndefined();
  });
});

describe('summarizePostFunnel', () => {
  const today = '2026-07-10';

  it('distinguishes disabled, unavailable, and zero-count ok states on surfaces.reminder', () => {
    const disabled = summarizePostFunnel({}, today, { reminderStatus: 'disabled' });
    expect(disabled.reminder).toEqual({ status: 'disabled' });

    const unavailable = summarizePostFunnel({}, today, { reminderStatus: 'unavailable' });
    expect(unavailable.reminder).toEqual({ status: 'unavailable', reason: 'reminder-config-read-failed' });

    const enabledEmpty = summarizePostFunnel({}, today, { reminderStatus: 'ok' });
    expect(enabledEmpty.reminder).toMatchObject({
      status: 'ok',
      last7: { shown: 0, opened: 0, started: 0, completed: 0 },
      last30: { shown: 0, opened: 0, started: 0, completed: 0 },
    });
  });

  it('reconciles unrecorded active days into direct completions without mutating input or overriding recorded completions', () => {
    const days = {
      '2026-07-09': { dashboard: { shown: true, opened: true, started: true, completed: true } },
    };
    const snapshot = structuredClone(days);

    const surfaces = summarizePostFunnel(days, today, {
      reminderStatus: 'disabled',
      activeDates: ['2026-07-09', '2026-07-10', '2026-06-20'],
    });

    expect(days).toEqual(snapshot);
    expect(surfaces.dashboard.last7).toMatchObject({ shown: 1, opened: 1, started: 1, completed: 1 });
    expect(surfaces.direct.last7).toMatchObject({ shown: 0, opened: 0, started: 1, completed: 1 });
    expect(surfaces.direct.last30).toMatchObject({ shown: 0, opened: 0, started: 2, completed: 2 });
  });

  it('reconciles active days when post-funnel.json is absent (empty days)', () => {
    const surfaces = summarizePostFunnel({}, today, {
      reminderStatus: 'disabled',
      activeDates: ['2026-07-10'],
    });

    expect(surfaces.reminder).toEqual({ status: 'disabled' });
    expect(surfaces.direct.last7).toMatchObject({
      shown: 0,
      opened: 0,
      started: 1,
      completed: 1,
      conversionPct: { opened: null, started: null, completed: 100 },
    });
  });
});
