/**
 * CoS Learning and Weekly Digest Routes
 */

import { Router } from '../lib/http/index.js';
import * as taskLearning from '../services/taskLearning.js';
import { loadLearningData } from '../services/taskLearning/store.js';
import { summarizeTaskTypes } from '../services/taskLearning/performance.js';
import { getReviewerVerdictStats } from '../services/reviewerVerdicts.js';
import * as weeklyDigest from '../services/weeklyDigest.js';
import { asyncHandler, ServerError, failValidation } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { generateWeeklyDigestSchema } from '../lib/cos/cosValidation.js';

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

// ============================================================
// Weekly Digest Routes
// ============================================================

// GET /api/cos/digest - Get current week's digest
router.get('/digest', asyncHandler(async (req, res) => {
  const digest = await weeklyDigest.getWeeklyDigest();
  res.json(digest);
}));

// GET /api/cos/digest/list - List all available weekly digests
router.get('/digest/list', asyncHandler(async (req, res) => {
  const digests = await weeklyDigest.listWeeklyDigests();
  res.json({ digests });
}));

// GET /api/cos/digest/progress - Get current week's progress (live)
router.get('/digest/progress', asyncHandler(async (req, res) => {
  const progress = await weeklyDigest.getCurrentWeekProgress();
  res.json(progress);
}));

// GET /api/cos/digest/:weekId - Get digest for specific week
router.get('/digest/:weekId', asyncHandler(async (req, res) => {
  const { weekId } = req.params;

  // Validate weekId format (YYYY-WXX)
  if (!/^\d{4}-W\d{2}$/.test(weekId)) {
    throw new ServerError('Invalid weekId format. Use YYYY-WXX (e.g., 2026-W02)', { status: 400, code: 'VALIDATION_ERROR' });
  }

  const digest = await weeklyDigest.getWeeklyDigest(weekId);
  if (!digest) {
    throw new ServerError('Digest not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(digest);
}));

// POST /api/cos/digest/generate - Force generate digest for a week
router.post('/digest/generate', asyncHandler(async (req, res) => {
  const parsedDigest = generateWeeklyDigestSchema.safeParse(req.body || {});
  if (!parsedDigest.success) failValidation(parsedDigest);
  const { weekId } = parsedDigest.data;
  const digest = await weeklyDigest.generateWeeklyDigest(weekId || null);
  if (!digest) {
    throw new ServerError('Digest not found', { status: 404, code: 'NOT_FOUND' });
  }
  res.json(digest);
}));

export default router;
