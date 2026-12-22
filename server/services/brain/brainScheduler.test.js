import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const loadMeta = vi.hoisted(() => vi.fn());
const updateMeta = vi.hoisted(() => vi.fn());
const runDailyDigest = vi.hoisted(() => vi.fn());
const runWeeklyReview = vi.hoisted(() => vi.fn());
const getUserTimezone = vi.hoisted(() => vi.fn());
const held = vi.hoisted(() => vi.fn(() => false));
const checkDueSourceWatches = vi.hoisted(() => vi.fn());
const checkQueuedIdeaReviews = vi.hoisted(() => vi.fn());
vi.mock('./brainStorage.js', () => ({ loadMeta, updateMeta }));
vi.mock('./brain.js', () => ({ runDailyDigest, runWeeklyReview, TOOL_FREE_REQUIRED: 'TOOL_FREE_REQUIRED' }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone }));
vi.mock('../sourceWatches.js', () => ({ checkDueSourceWatches }));
vi.mock('../catalog/ideaReviews.js', () => ({ checkQueuedIdeaReviews }));
vi.mock('../../lib/maintenanceAdmission.js', async (importOriginal) => ({ ...(await importOriginal()), maintenance: { held } }));

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('brainScheduler opt-in', () => {
  let startBrainScheduler;
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 17, 12, 0, 0));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    updateMeta.mockReset().mockResolvedValue({});
    runDailyDigest.mockReset().mockResolvedValue({});
    runWeeklyReview.mockReset().mockResolvedValue({});
    getUserTimezone.mockReset().mockResolvedValue('UTC');
    held.mockReset().mockReturnValue(false);
    checkDueSourceWatches.mockReset().mockResolvedValue(undefined);
    checkQueuedIdeaReviews.mockReset().mockResolvedValue(undefined);
    ({ startBrainScheduler } = await import('./brainScheduler.js'));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const meta = (extra = {}) => ({
    dailyDigestTime: '00:00', weeklyReviewTime: '00:00', weeklyReviewDay: 'sunday',
    lastDailyDigest: null, lastWeeklyReview: null, ...extra
  });

  it('makes no provider call at start or at the digest time while disabled', async () => {
    loadMeta.mockResolvedValue(meta());
    startBrainScheduler();
    await flush();
    vi.setSystemTime(new Date(2026, 9, 18, 0, 0, 0));
    await vi.advanceTimersByTimeAsync(60000);
    expect(runDailyDigest).not.toHaveBeenCalled();
    expect(runWeeklyReview).not.toHaveBeenCalled();
    await vi.dynamicImportSettled();
    expect(checkDueSourceWatches).toHaveBeenCalledTimes(1);
  });

  it('catches up a missed digest and review once per boot when enabled, without retrying after failure', async () => {
    const store = meta({ scheduledReviewsEnabled: true });
    loadMeta.mockImplementation(async () => ({ ...store }));
    runDailyDigest.mockRejectedValue(new Error('provider down'));
    // A successful run is recorded by the real store, which is what ends its catch-up.
    runWeeklyReview.mockImplementation(async () => { store.lastWeeklyReview = new Date().toISOString(); });
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).toHaveBeenCalledTimes(1);
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);

    expect(updateMeta).toHaveBeenCalledExactlyOnceWith({
      lastDailyDigestError: { at: new Date().toISOString(), code: 'RUN_FAILED', message: 'provider down' }
    });

    // Past the 30 minute cooldown: still no second catch-up this boot.
    for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(60000);
    expect(runDailyDigest).toHaveBeenCalledTimes(1);
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);
  });

  it('catches up again on later days after a successful catch-up, without a restart', async () => {
    const store = meta({ scheduledReviewsEnabled: true });
    loadMeta.mockImplementation(async () => ({ ...store }));
    runDailyDigest.mockImplementation(async () => { store.lastDailyDigest = new Date().toISOString(); });
    runWeeklyReview.mockImplementation(async () => { store.lastWeeklyReview = new Date().toISOString(); });
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).toHaveBeenCalledTimes(1);
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);

    // Same day: the recorded run covers it.
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(runDailyDigest).toHaveBeenCalledTimes(1);

    // Host sleeps through the 00:00 slot each night and wakes at 08:00 for 15 more days.
    for (let day = 1; day <= 15; day++) {
      vi.setSystemTime(new Date(2026, 9, 17 + day, 8, 0, 0));
      await vi.advanceTimersByTimeAsync(5 * 60000);
    }
    expect(runDailyDigest).toHaveBeenCalledTimes(16);
    expect(runWeeklyReview).toHaveBeenCalledTimes(4);
  });

  it('keeps the catch-up for after a boot maintenance hold instead of spending it on the refusal', async () => {
    loadMeta.mockResolvedValue(meta({ scheduledReviewsEnabled: true }));
    held.mockReturnValue(true);
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).not.toHaveBeenCalled();
    expect(runWeeklyReview).not.toHaveBeenCalled();

    // A hold that lands after the gate refuses the run itself.
    held.mockReturnValue(false);
    const hold = Object.assign(new Error('Maintenance is holding new work.'), { code: 'MAINTENANCE_HELD' });
    runDailyDigest.mockRejectedValueOnce(hold);
    runWeeklyReview.mockRejectedValueOnce(hold);
    await vi.advanceTimersByTimeAsync(60000);
    expect(console.error).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60000);
    expect(runDailyDigest).toHaveBeenCalledTimes(2);
    expect(runWeeklyReview).toHaveBeenCalledTimes(2);
  });

  it('runs the digest at the configured local time, not the UTC hour of the same clock value', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // 16:00 UTC is 09:00 PDT on 2026-10-18.
    vi.setSystemTime(new Date('2026-10-18T16:00:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '09:00',
      lastDailyDigest: '2026-10-17T16:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith('🧠 Scheduler: Running daily digest...');
  });

  it('does not run the digest at 09:00 UTC when the configured 09:00 is in another timezone', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // 09:00 UTC is 02:00 PDT, well before the configured 09:00 local time.
    vi.setSystemTime(new Date('2026-10-18T09:00:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '09:00',
      lastDailyDigest: '2026-10-17T16:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).not.toHaveBeenCalled();
  });

  it('runs the weekly review on the configured local weekday, not the UTC weekday', async () => {
    getUserTimezone.mockResolvedValue('Asia/Tokyo');
    // Sunday 14:00 UTC is Sunday 23:00 JST.
    vi.setSystemTime(new Date('2026-11-08T14:00:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, weeklyReviewDay: 'sunday', weeklyReviewTime: '23:00',
      lastWeeklyReview: '2026-11-01T14:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);
  });

  it('catches up a weekly review missed during its minute on the same local day', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // Sunday 09:01 PST; the 09:00 slot was missed (the process was down or restarting).
    vi.setSystemTime(new Date('2026-11-08T17:01:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '23:59', weeklyReviewTime: '09:00',
      weeklyReviewDay: 'sunday', lastWeeklyReview: '2026-11-01T17:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith('🧠 Scheduler: Running missed weekly review (catch-up)...');
  });

  it('does not catch up a weekly review before its slot on the configured local day', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // Sunday 08:59 PST, one minute before the slot.
    vi.setSystemTime(new Date('2026-11-08T16:59:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '23:59', weeklyReviewTime: '09:00',
      weeklyReviewDay: 'sunday', lastWeeklyReview: '2026-11-01T17:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runWeeklyReview).not.toHaveBeenCalled();
  });

  it('does not run a weekly catch-up again when the last review already covered this local day', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    vi.setSystemTime(new Date('2026-11-08T17:01:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '23:59', weeklyReviewTime: '09:00',
      weeklyReviewDay: 'sunday', lastWeeklyReview: '2026-11-08T17:00:30Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runWeeklyReview).not.toHaveBeenCalled();
  });

  it('catches up a missed weekly review across the spring-forward week', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    // Sunday 2026-03-08 09:01 PDT. The previous run was 09:00 PST a week earlier,
    // so only 6 whole 24h periods of UTC time have elapsed.
    vi.setSystemTime(new Date('2026-03-08T16:01:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '23:59', weeklyReviewTime: '09:00',
      weeklyReviewDay: 'sunday', lastWeeklyReview: '2026-03-01T17:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);
  });

  it('treats a digest from earlier on the same local day as already run even when the UTC date differs', async () => {
    getUserTimezone.mockResolvedValue('Asia/Tokyo');
    // 02:00 UTC is 11:00 JST on 2026-10-18; the last digest was 01:00 JST that day (UTC date 10-17).
    vi.setSystemTime(new Date('2026-10-18T02:00:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true, dailyDigestTime: '01:30',
      lastDailyDigest: '2026-10-17T16:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).not.toHaveBeenCalled();
  });

  it('does not rerun the digest at or after its local slot once a no-data skip covered today', async () => {
    getUserTimezone.mockResolvedValue('Asia/Tokyo');
    vi.setSystemTime(new Date('2026-10-18T02:00:00Z'));
    loadMeta.mockResolvedValue(meta({
      scheduledReviewsEnabled: true,
      dailyDigestTime: '11:00',
      lastDailyDigest: '2026-10-16T16:00:00Z',
      lastDailyDigestSkippedAt: '2026-10-17T16:00:00Z'
    }));
    startBrainScheduler();
    await flush();
    await vi.advanceTimersByTimeAsync(60000);
    expect(runDailyDigest).not.toHaveBeenCalled();
  });

  it('skips a run refused for a tool-capable provider without crashing or logging an error', async () => {
    loadMeta.mockResolvedValue(meta({ scheduledReviewsEnabled: true }));
    const refusal = Object.assign(new Error("Brain provider 'x' cannot run without tools"), { code: 'TOOL_FREE_REQUIRED' });
    runDailyDigest.mockRejectedValue(refusal);
    runWeeklyReview.mockRejectedValue(refusal);
    startBrainScheduler();
    await flush();
    expect(runDailyDigest).toHaveBeenCalledTimes(1);
    expect(runWeeklyReview).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('skipped'));
    const status = { at: new Date().toISOString(), code: refusal.code, message: refusal.message };
    expect(updateMeta).toHaveBeenCalledWith({ lastDailyDigestError: status });
    expect(updateMeta).toHaveBeenCalledWith({ lastWeeklyReviewError: status });
  });
});
