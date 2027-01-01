// #28169: what arms a refresh timer, when it fires, and what a due run does. Runs the real event scheduler on fake time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';

const state = vi.hoisted(() => ({ enabled: true, timezone: 'UTC', schedules: new Map(), settings: null, skips: [] }));
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), announce: vi.fn(), claim: vi.fn() }));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  state.settings = new EventEmitter();
  return { settingsEvents: state.settings, getSettings: async () => ({}), getSettingsWithStatus: async () => ({ corrupt: false, settings: {} }) };
});
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => state.timezone }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => state.enabled }));
vi.mock('./runs.js', () => ({
  refreshResearch: mocks.refresh,
  requireHostControl: (hasHostControl) => { if (hasHostControl !== true) throw new ServerError('No host control', { status: 403, code: 'HOST_CONTROL_FORBIDDEN' }); },
}));
vi.mock('./store.js', () => ({ announce: mocks.announce, readReport: async (id) => ({ id, seriesId: 'series-1', status: 'complete' }) }));
vi.mock('./scheduleStore.js', () => ({
  claimScheduledRun: mocks.claim,
  listSchedules: async () => [...state.schedules.values()],
  readSchedule: async (seriesId) => state.schedules.get(seriesId) ?? null,
  recordSkip: async (seriesId, reason) => { state.skips.push([seriesId, reason]); },
  saveSchedule: async (seriesId, cadence) => {
    if (cadence) state.schedules.set(seriesId, { seriesId, cadence, anchorAt: new Date(), skippedAt: null, skipReason: null });
    else state.schedules.delete(seriesId);
  },
}));

const { getEvent, triggerNow } = await import('../eventScheduler.js');
const { getResearchSchedule, setResearchSchedule, stopResearchSchedules, syncResearchSchedules } = await import('./schedules.js');
const EVENT = 'research-refresh-series-1';
const operator = { hasHostControl: true };
const WEEK_MS = 7 * 24 * 60 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-31T10:00:00.000Z'));
  Object.assign(state, { enabled: true, timezone: 'UTC', schedules: new Map(), skips: [] });
  mocks.refresh.mockReset().mockResolvedValue({ id: 'new-version' });
  mocks.claim.mockReset().mockResolvedValue({ id: 'newest', status: 'complete' });
  mocks.announce.mockReset();
});
afterEach(() => {
  stopResearchSchedules();
  vi.useRealTimers();
});

describe('setting a schedule', () => {
  it('arms nothing until the user sets one, and then first runs a full period later', async () => {
    await syncResearchSchedules();
    expect(getEvent(EVENT)).toBeNull();
    expect(await getResearchSchedule('series-1')).toBeNull();
    const schedule = await setResearchSchedule('report-1', 'weekly', operator);
    expect(schedule).toEqual({ cadence: 'weekly', skippedAt: null, skipReason: null, nextRunAt: '2026-02-07T10:00:00.000Z' });
    expect(mocks.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(WEEK_MS);
    expect(mocks.refresh.mock.calls).toEqual([['newest', { hasHostControl: true, scheduled: true }]]);
  });

  it('plans a month that has no such day on the 28th, in the timezone of the user', async () => {
    expect(await setResearchSchedule('report-1', 'monthly', operator)).toMatchObject({ nextRunAt: '2026-02-28T10:00:00.000Z' });
    state.timezone = 'America/New_York';
    state.settings.emit('settings:updated', {});
    // 05:00 in New York, which is 09:00 UTC once summer time starts.
    await vi.waitFor(async () => expect(await getResearchSchedule('series-1')).toMatchObject({ nextRunAt: '2026-02-28T10:00:00.000Z' }));
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    stopResearchSchedules();
    await syncResearchSchedules();
    expect(await getResearchSchedule('series-1')).toMatchObject({ nextRunAt: '2026-03-28T09:00:00.000Z' });
  });

  it('needs host control to set, and none to remove', async () => {
    await expect(setResearchSchedule('report-1', 'weekly')).rejects.toMatchObject({ status: 403 });
    expect(state.schedules.size).toBe(0);
    await setResearchSchedule('report-1', 'weekly', operator);
    expect(await setResearchSchedule('report-1', null)).toBeNull();
    expect(getEvent(EVENT)).toBeNull();
  });

  it('stops every timer when the feature is turned off, and arms them again when it is turned on', async () => {
    await setResearchSchedule('report-1', 'weekly', operator);
    state.enabled = false;
    state.settings.emit('settings:updated', {});
    await vi.waitFor(() => expect(getEvent(EVENT)).toBeNull());
    await vi.advanceTimersByTimeAsync(2 * WEEK_MS);
    expect(mocks.claim).not.toHaveBeenCalled();
    state.enabled = true;
    state.settings.emit('settings:updated', {});
    await vi.waitFor(() => expect(getEvent(EVENT)).not.toBeNull());
    // The runs it missed are not made up.
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

describe('a due run', () => {
  it('starts nothing when the run was already taken, such as by this server before a restart', async () => {
    await setResearchSchedule('report-1', 'weekly', operator);
    mocks.claim.mockResolvedValue(null);
    await triggerNow(EVENT);
    expect(getEvent(EVENT)).toMatchObject({ lastRunSkipped: true });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(state.skips).toEqual([]);
  });

  it('is skipped with its reason when it cannot start, and waits for the next period', async () => {
    await setResearchSchedule('report-1', 'weekly', operator);
    mocks.announce.mockClear();
    mocks.refresh.mockRejectedValue(new ServerError('Provider "Example" is turned off.', { status: 409, code: 'PROVIDER_DISABLED' }));
    await vi.advanceTimersByTimeAsync(WEEK_MS);
    expect(state.skips).toEqual([['series-1', 'Provider "Example" is turned off.']]);
    expect(mocks.announce).toHaveBeenCalledWith(['newest'], 'complete', 'series-1');
    expect(getEvent(EVENT)).toMatchObject({ lastRunSkipped: true, lastSkipReason: 'Provider "Example" is turned off.' });
    await vi.advanceTimersByTimeAsync(WEEK_MS - 60_000);
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });
});
