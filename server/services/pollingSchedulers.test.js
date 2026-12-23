import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBrainScheduler } from './brain/brainScheduler.js';
import { startActivityDigestScheduler } from './activityDigestScheduler.js';
import { startTwinEnrichmentScheduler } from './twinEnrichmentScheduler.js';
import { startUpdateScheduler } from './updateChecker.js';
import { cancelAll, getEvent, getScheduledEvents, pause } from './eventScheduler.js';
import { checkDueSourceWatches } from './sourceWatches.js';
import { checkIdeaWorkbench } from './brain/ideaWorkbench.js';
import { checkQueuedIdeaReviews } from './catalog/ideaReviews.js';
import { getSettings } from './activityDigest.js';
import { execGh } from './github/github.js';

vi.mock('./brain/ideaWorkbench.js', () => ({ checkIdeaWorkbench: vi.fn(async () => {}) }));
vi.mock('./catalog/ideaReviews.js', () => ({ checkQueuedIdeaReviews: vi.fn(async () => {}) }));
vi.mock('./sourceWatches.js', () => ({ checkDueSourceWatches: vi.fn(async () => {}) }));
vi.mock('./activityDigest.js', () => ({ getSettings: vi.fn(async () => ({ enabled: false })) }));
vi.mock('./twinEnrichment.js', () => ({ aggregateTwinEvidence: vi.fn(async () => {}) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('./github/github.js', () => ({ execGh: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  cancelAll();
  vi.useRealTimers();
});

describe('periodic checks', () => {
  it('lists the original periods and keeps the update checker startup delay', () => {
    const boot = Date.now();
    startBrainScheduler();
    startActivityDigestScheduler();
    startTwinEnrichmentScheduler();
    startUpdateScheduler();

    const periods = {
      'brain-source-watch-check': 60_000,
      'brain-idea-workbench-check': 60_000,
      'catalog-idea-review-check': 60_000,
      'activity-digest-check': 60_000,
      'twin-enrichment-check': 3_600_000,
      'update-check': 1_800_000,
    };
    expect(getScheduledEvents().filter(event => event.type === 'interval').map(event => event.id))
      .toEqual(Object.keys(periods));
    for (const [id, intervalMs] of Object.entries(periods)) {
      expect(getEvent(id)).toMatchObject({ intervalMs, nextRunAt: boot + intervalMs });
    }
    expect(getEvent('update-check-startup')).toMatchObject({ type: 'once', nextRunAt: boot + 10_000 });
    expect(getSettings).toHaveBeenCalledOnce();
    expect(checkDueSourceWatches).not.toHaveBeenCalled();
    expect(execGh).not.toHaveBeenCalled();
  });

  it('pauses one Brain check without stopping the others', async () => {
    startBrainScheduler();
    pause('catalog-idea-review-check');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checkDueSourceWatches).toHaveBeenCalledOnce();
    expect(checkIdeaWorkbench).toHaveBeenCalledOnce();
    expect(checkQueuedIdeaReviews).not.toHaveBeenCalled();
  });
});
