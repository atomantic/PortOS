import { describe, expect, it } from 'vitest';
import { quietStartMinutes, settleStartChoice } from './quietStart.js';
import { scheduleTaskSettingsSchema } from './cosScheduleValidation.js';

const QUIET = { type: 'on-demand', autoStart: false, quietStartMinutes: 15 };

describe('quietStartMinutes', () => {
  it('reads the minutes only from an on-demand task whose automatic starts are off', () => {
    expect(quietStartMinutes(QUIET)).toBe(15);
    expect(quietStartMinutes({ ...QUIET, autoStart: undefined })).toBeNull();
    expect(quietStartMinutes({ ...QUIET, type: 'cron', cronExpression: '0 7 * * *' })).toBeNull();
    for (const minutes of [undefined, null, 0, -1, 1.5, '15', 1441]) {
      expect(quietStartMinutes({ ...QUIET, quietStartMinutes: minutes })).toBeNull();
    }
    expect(quietStartMinutes(undefined)).toBeNull();
  });
});

describe('settleStartChoice', () => {
  const save = (saved, settings) => settleStartChoice({ ...saved, ...settings }, settings);

  it('turns a quiet time into on-demand without automatic starts, so an older build reads a manual task', () => {
    expect(save({ type: 'cron', cronExpression: '0 7 * * *', perpetual: true }, { quietStartMinutes: 20 }))
      .toEqual({ type: 'on-demand', cronExpression: null, autoStart: false, perpetual: true, quietStartMinutes: 20 });
  });

  it('drops the quiet time when a save chooses another start, also from a client that does not know it', () => {
    const cleared = { ...QUIET, quietStartMinutes: null };
    expect(save(QUIET, { type: 'cron', cronExpression: '0 7 * * *' })).toEqual({ ...cleared, type: 'cron', cronExpression: '0 7 * * *' });
    expect(save(QUIET, { type: 'on-demand', autoStart: false })).toEqual(cleared);
    expect(save(QUIET, { autoStart: true })).toEqual({ ...cleared, autoStart: true });
    expect(save(QUIET, { quietStartMinutes: null })).toEqual(cleared);
  });

  it('keeps the quiet time through a save of other settings', () => {
    expect(save(QUIET, { model: 'example-model' })).toEqual({ ...QUIET, model: 'example-model' });
    // The Perpetual switch of an on-demand task states its automatic starts too.
    expect(save(QUIET, { perpetual: true, autoStart: false })).toEqual({ ...QUIET, perpetual: true });
    expect(save({ type: 'on-demand' }, { type: 'on-demand', autoStart: true })).toEqual({ type: 'on-demand', autoStart: true });
  });
});

describe('the quiet time in a schedule save', () => {
  it('accepts whole minutes up to a day, and null', () => {
    const schema = scheduleTaskSettingsSchema('branch-reconcile');
    expect(schema.parse({ quietStartMinutes: 15 })).toEqual({ quietStartMinutes: 15 });
    expect(schema.parse({ quietStartMinutes: null })).toEqual({ quietStartMinutes: null });
    for (const quietStartMinutes of [0, 1.5, 1441, '15']) {
      expect(schema.safeParse({ quietStartMinutes }).success).toBe(false);
    }
  });
});
