/**
 * A withheld review leaves ONE card: the one that says why. Runs the real
 * preparation, card writer and task store, so a second record cannot hide
 * behind a mocked `addTask`.
 */
import { describe, expect, it, vi } from 'vitest';
import { getCosTasks } from './cosTaskStore.testFixtures.js';

vi.mock('../prReviewerPipeline.js', async (importActual) => ({
  ...(await importActual()),
  runPrReviewerSecurityPreflight: vi.fn(async () => ({
    skipped: true,
    reason: 'security-guard-low-confidence',
    withheld: { scanKey: 'scan-key-1', targetPullRequest: 42, note: 'No review was posted.' },
  })),
}));
vi.mock('../taskSchedule.js', async (importActual) => ({
  ...(await importActual()),
  getTaskInterval: vi.fn(async () => ({ taskMetadata: {} })),
}));
vi.mock('../apps.js', async (importActual) => ({
  ...(await importActual()),
  getAppTaskTypeOverrides: vi.fn(async () => ({})),
}));
vi.mock('./cosEvents.js', async (importActual) => ({ ...(await importActual()), emitLog: vi.fn() }));

import { startPreflightCard, preflightCardId } from '../preflightTaskCard.js';
import { prepareManagedAppImprovementTask } from './cosManagedAppPreparation.js';
import { emitOnDemandEmpty } from './cosOnDemandRequests.js';

const APP = { id: 'app-1', name: 'Example App', repoPath: '/repos/example' };

describe('a withheld PR review', () => {
  it.each([
    ['a review the user started', true],
    ['an automated sweep run', false],
  ])('keeps only the card that says why, for %s', async (_name, userStarted) => {
    const request = { id: 'demand-1', taskType: 'pr-reviewer', appId: APP.id, targetPullRequest: userStarted ? 42 : null };
    const cardId = userStarted ? preflightCardId(request.id) : null;
    if (cardId) await startPreflightCard({ requestId: request.id, taskType: 'pr-reviewer', appId: APP.id, targetPullRequest: 42 });

    const { task, skip } = await prepareManagedAppImprovementTask('pr-reviewer', APP, { config: {} }, {
      skipPreconditions: true, onDemand: true, targetPullRequest: request.targetPullRequest, preflightCardId: cardId,
    });
    await emitOnDemandEmpty({
      taskScheduleMod: { getPerpetualParkInfo: async () => null },
      request, targetApp: APP, taskConfig: { type: 'on-demand' }, preflightCardId: cardId, skip,
    });

    expect(task).toBeNull();
    const cards = (await getCosTasks()).tasks;
    expect(cards.map((card) => card.metadata.preflight.outcome)).toEqual(['withheld']);
    expect(cards[0].metadata.preflight.reason).toBe('security-guard-low-confidence');
  });
});
