/**
 * Arms the Brain's interval checks: source watches, Idea Workbench drafts and queued Catalog idea reviews.
 */

import { schedule } from '../eventScheduler.js';

const CHECK_INTERVAL_MS = 60000; // Check every minute

/**
 * Start the Brain scheduler
 */
export function startBrainScheduler() {
  schedule({
    id: 'brain-source-watch-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('../sourceWatches.js')
        .then(({ checkDueSourceWatches }) => checkDueSourceWatches())
        .catch(err => console.error(`❌ Source watch scheduler failed: ${err.code ?? err.name}`));
    },
  });
  schedule({
    id: 'brain-idea-workbench-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('./ideaWorkbench.js')
        .then(({ checkIdeaWorkbench }) => checkIdeaWorkbench())
        .catch(err => console.error(`❌ Idea Workbench scheduler failed: ${err.code ?? err.name}`));
    },
  });
  schedule({
    id: 'catalog-idea-review-check',
    type: 'interval',
    intervalMs: CHECK_INTERVAL_MS,
    metadata: { source: 'brainScheduler' },
    handler: () => {
      void import('../catalog/ideaReviews.js')
        .then(({ checkQueuedIdeaReviews }) => checkQueuedIdeaReviews())
        .catch(err => console.error(`❌ Catalog idea review failed: ${err.code ?? err.name}`));
    },
  });
  console.log('🧠 Scheduler: Brain scheduler started');
}
