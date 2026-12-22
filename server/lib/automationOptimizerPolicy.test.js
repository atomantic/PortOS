import { describe, it, expect } from 'vitest';
import { cronFitsRunWindow, normalizeOptimizerSettings, validatePlanChange } from './automationOptimizerPolicy.js';

const settings = (patch = {}) => normalizeOptimizerSettings(patch);

describe('cronFitsRunWindow', () => {
  it('accepts launches inside a daytime window and names the hours outside it', () => {
    const day = settings({ runWindow: { startHour: 8, endHour: 22 } });
    expect(cronFitsRunWindow('0 9-21 * * *', day).ok).toBe(true);
    expect(cronFitsRunWindow('0 * * * *', day)).toEqual({ ok: false, reason: expect.stringContaining('0, 1, 2, 3, 4, 5, 6, 7, 22, 23') });
  });

  it('wraps an overnight window past midnight', () => {
    const night = settings({ runWindow: { startHour: 22, endHour: 6 } });
    expect(cronFitsRunWindow('0 23,0,5 * * *', night).ok).toBe(true);
    expect(cronFitsRunWindow('0 6 * * *', night).ok).toBe(false);
  });

  it('holds weekday-only owners to Monday-Friday', () => {
    const weekdays = settings({ weekdaysOnly: true });
    expect(cronFitsRunWindow('0 9 * * 1-5', weekdays).ok).toBe(true);
    expect(cronFitsRunWindow('0 9 * * *', weekdays).ok).toBe(false);
  });

  it('treats a degenerate window as any hour', () => {
    expect(settings({ runWindow: { startHour: 0, endHour: 24 } }).runWindow).toBeNull();
  });
});

describe('validatePlanChange', () => {
  const scope = new Map([['app', { included: true, reason: 'included' }]]);
  const taskTypes = new Set(['pr-reviewer']);
  const context = (patch = {}) => ({ scope, taskTypes, settings: settings({ runWindow: { startHour: 8, endHour: 18 } }), ...patch });

  it('lets a disabled automation keep any cadence', () => {
    expect(validatePlanChange({ appId: 'app', taskType: 'pr-reviewer', enabled: false, interval: '0 2 * * *' }, context()).ok).toBe(true);
  });

  it('holds an enable without a cadence to the cadence it inherits', () => {
    const verdict = validatePlanChange({ appId: 'app', taskType: 'pr-reviewer', enabled: true }, context({ appInterval: () => '0 3 * * *' }));
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining('set an interval') });
  });

  it('holds a null interval (inherit) to the global cadence, even when the app has a compliant override', () => {
    const inherit = (change, globalCron) => validatePlanChange(
      { appId: 'app', taskType: 'pr-reviewer', ...change },
      context({ appInterval: () => '0 9 * * *', globalInterval: () => globalCron }),
    );
    expect(inherit({ enabled: true, interval: null }, '0 3 * * 0')).toMatchObject({ ok: false, reason: expect.stringContaining('global cadence 0 3 * * 0') });
    expect(inherit({ interval: null }, '0 3 * * 0')).toMatchObject({ ok: false, reason: expect.stringContaining('inherit') });
    expect(inherit({ enabled: true, interval: null }, '0 9 * * *').ok).toBe(true);
    expect(inherit({ enabled: true, interval: null }, 'on-demand').ok).toBe(true);
  });

  it('accepts a disabled automation whose inherited cadence is outside the window', () => {
    const verdict = validatePlanChange({ appId: 'app', taskType: 'pr-reviewer', enabled: false, interval: null }, context({ globalInterval: () => '0 3 * * 0' }));
    expect(verdict).toMatchObject({ ok: true, patch: { enabled: false, interval: null } });
  });

  it('refuses invalid cron and empty changes', () => {
    expect(validatePlanChange({ appId: 'app', taskType: 'pr-reviewer', interval: '61 * * * *' }, context()).reason).toMatch(/invalid cron/);
    expect(validatePlanChange({ appId: 'app', taskType: 'pr-reviewer' }, context()).reason).toMatch(/neither/);
  });

  it.each([
    ['run window', { runWindow: { startHour: 8, endHour: 18 } }],
    ['weekdays only', { weekdaysOnly: true }],
  ])('refuses to leave a self-starting automation enabled and inheriting under a %s', (_label, preference) => {
    const verdict = (change, patch = {}) => validatePlanChange(
      { appId: 'app', taskType: 'pr-reviewer', ...change },
      context({ settings: settings(preference), globalInterval: () => 'on-demand', selfStarting: () => true, ...patch }),
    );
    const refused = { ok: false, reason: 'this automation starts itself at any hour; set a cron interval inside the window' };
    expect(verdict({ enabled: true })).toMatchObject(refused);
    expect(verdict({ enabled: true, interval: null }, { appInterval: () => '0 9 * * 1-5' })).toMatchObject(refused);
    expect(verdict({ interval: null })).toMatchObject(refused);
    expect(verdict({ enabled: true, interval: '0 9 * * 1-5' }).ok).toBe(true);
    expect(verdict({ enabled: true, interval: 'on-demand' }).ok).toBe(true);
    expect(verdict({ enabled: true }, { appInterval: () => 'on-demand' }).ok).toBe(true);
    expect(verdict({ enabled: false, interval: null }).ok).toBe(true);
  });

  it('lets a self-starting automation inherit when no window or weekday limit is set', () => {
    const open = context({ settings: settings(), globalInterval: () => 'on-demand', selfStarting: () => true });
    expect(validatePlanChange({ appId: 'app', taskType: 'pr-reviewer', enabled: true, interval: null }, open).ok).toBe(true);
  });
});
