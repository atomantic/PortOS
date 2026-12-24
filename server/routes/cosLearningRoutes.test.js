import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import learningRoutes from './cosLearningRoutes.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';

vi.mock('../services/taskLearning.js', () => ({
  getAllTaskDurations: vi.fn(),
  backfillFromHistory: vi.fn(),
  resetTaskTypeLearning: vi.fn(),
  getLearningSummary: vi.fn()
}));

vi.mock('../services/taskLearning/store.js', async (importOriginal) => ({
  ...await importOriginal(),
  loadLearningData: vi.fn()
}));
vi.mock('../services/reviewerVerdicts.js', () => ({ getReviewerVerdictStats: vi.fn() }));

import * as taskLearning from '../services/taskLearning.js';

import { loadLearningData } from '../services/taskLearning/store.js';
import { getReviewerVerdictStats } from '../services/reviewerVerdicts.js';

describe('CoS Learning Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/cos', learningRoutes);
    vi.clearAllMocks();
  });

  describe('GET /api/cos/learning/dashboard', () => {
    const task = { completed: 8, succeeded: 1, failed: 7, successRate: 13, avgDurationMs: 60000, totalDurationMs: 480000 };

    beforeEach(() => {
      loadLearningData.mockResolvedValue({
        lastUpdated: '2026-01-03T00:00:00.000Z',
        totals: task,
        byTaskType: { deploy: task },
        errorPatterns: {},
      });
      getReviewerVerdictStats.mockResolvedValue({ runs: 1, reports: 1 });
    });

    it('projects the totals, one row per task type and verdicts from one learning read', async () => {
      const response = await request(app).get('/api/cos/learning/dashboard');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        lastUpdated: '2026-01-03T00:00:00.000Z',
        totals: { completed: 8, succeeded: 1, failed: 7, successRate: 13, avgDurationMin: 1 },
        tasks: [expect.objectContaining({ taskType: 'deploy', completed: 8, successRate: 13, avgDurationMs: 60000, maxDurationMs: null, lastFailure: null })],
        reviewerVerdicts: { runs: 1, reports: 1 },
      });
      expect(loadLearningData).toHaveBeenCalledTimes(1);
      expect(getReviewerVerdictStats).toHaveBeenCalledTimes(1);
    });

    it('keeps the failure message from another device and keeps the rest of the failure', async () => {
      loadLearningData.mockResolvedValue({
        totals: task,
        byTaskType: { deploy: task },
        errorPatterns: {},
        failureSignatures: { timeout: { recent: [{
          taskType: 'deploy', recordedAt: '2026-01-02T00:00:00.000Z', messageSnippet: 'Example raw failure', provider: 'example', model: 'example-model',
        }] } },
      });

      const { device } = await expectHostDetailsHidden(['/api/cos', learningRoutes], '/learning/dashboard', /Example raw failure/);

      expect(device.tasks[0].lastFailure).toEqual({ category: 'timeout', at: '2026-01-02T00:00:00.000Z', provider: 'example', model: 'example-model' });
    });

    it('returns an explicit unavailable verdict section while preserving other analytics', async () => {
      getReviewerVerdictStats.mockRejectedValueOnce(new Error('Synthetic archive read failure'));

      const response = await request(app).get('/api/cos/learning/dashboard');

      expect(response.status).toBe(200);
      expect(response.body.reviewerVerdicts).toBeNull();
      expect(response.body.totals.completed).toBe(8);
    });
  });

  it('has no standalone GET /api/cos/learning route', async () => {
    expect((await request(app).get('/api/cos/learning')).status).toBe(404);
  });

  describe('POST /api/cos/learning/backfill', () => {
    it('should backfill learning data', async () => {
      taskLearning.backfillFromHistory.mockResolvedValue(15);

      const response = await request(app).post('/api/cos/learning/backfill');

      expect(response.status).toBe(200);
      expect(response.body.backfilledCount).toBe(15);
    });
  });

  describe('POST /api/cos/learning/reset/:taskType', () => {
    it('should reset learning data for task type', async () => {
      taskLearning.resetTaskTypeLearning.mockResolvedValue({ reset: true });

      const response = await request(app).post('/api/cos/learning/reset/deploy');

      expect(response.status).toBe(200);
      expect(taskLearning.resetTaskTypeLearning.mock.calls[0][0]).toBe('deploy');
    });

    it('should return 404 if task type not found', async () => {
      taskLearning.resetTaskTypeLearning.mockResolvedValue({ reset: false });

      const response = await request(app).post('/api/cos/learning/reset/unknown');

      expect(response.status).toBe(404);
    });
  });

});
