/**
 * CoS Learning Routes
 */

import { Router } from '../lib/http/index.js';
import * as taskLearning from '../services/taskLearning.js';
import { loadLearningData } from '../services/taskLearning/store.js';
import { summarizeTaskTypes } from '../services/taskLearning/performance.js';
import { getReviewerVerdictStats } from '../services/reviewerVerdicts.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';

const router = Router();

// GET /api/cos/learning/dashboard - Read a single snapshot for the Learning tab
router.get('/learning/dashboard', asyncHandler(async (req, res) => {
  const [data, [reviewerVerdicts]] = await Promise.all([
    loadLearningData(),
    Promise.allSettled([getReviewerVerdictStats()]),
  ]);
  const { completed, succeeded, failed, avgDurationMs } = data.totals;

  const tasks = summarizeTaskTypes(data);

  // A failed auxiliary read is distinct from a successful empty section.
  res.json({
    lastUpdated: data.lastUpdated,
    totals: {
      completed,
      succeeded,
      failed,
      successRate: completed > 0 ? Math.round((succeeded / completed) * 100) : 0,
      avgDurationMin: Math.round(avgDurationMs / 60000),
    },
    // The failure message is raw agent output, which can quote host paths and file content.
    tasks: requestHasHostControl(req) ? tasks : tasks.map(({ lastFailure, ...task }) => ({
      ...task, lastFailure: lastFailure && { ...lastFailure, message: undefined },
    })),
    reviewerVerdicts: reviewerVerdicts.status === 'fulfilled' ? reviewerVerdicts.value : null,
  });
}));

// GET /api/cos/learning/durations - Get all task type duration estimates
router.get('/learning/durations', asyncHandler(async (req, res) => {
  const durations = await taskLearning.getAllTaskDurations();
  res.json(durations);
}));

// POST /api/cos/learning/backfill - Backfill learning data from history
router.post('/learning/backfill', asyncHandler(async (req, res) => {
  const count = await taskLearning.backfillFromHistory();
  res.json({ success: true, backfilledCount: count });
}));

// POST /api/cos/learning/reset/:taskType - Reset learning data for a specific task type
router.post('/learning/reset/:taskType', asyncHandler(async (req, res) => {
  const { taskType } = req.params;
  if (!taskType) {
    throw new ServerError('Task type is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const result = await taskLearning.resetTaskTypeLearning(taskType);
  if (!result.reset) {
    throw new ServerError(`Task type "${taskType}" not found in learning data`, { status: 404, code: 'NOT_FOUND' });
  }
  import('../services/reviewQueue.js').then(m => m.__resetAlertsCache?.()).catch(() => {});
  res.json(result);
}));

// GET /api/cos/learning/summary - Get lightweight learning health summary for dashboard
router.get('/learning/summary', asyncHandler(async (req, res) => {
  const summary = await taskLearning.getLearningSummary();
  res.json(summary);
}));

export default router;
