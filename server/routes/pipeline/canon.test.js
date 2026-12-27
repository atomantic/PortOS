import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';

const getSeries = vi.fn();
vi.mock('../../services/pipeline/series.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSeries: (...a) => getSeries(...a),
}));

const checkSeriesCanonReadiness = vi.fn();
vi.mock('../../services/pipeline/canonReadiness.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkSeriesCanonReadiness: (...a) => checkSeriesCanonReadiness(...a),
}));

const canonRoutes = (await import('./canon.js')).default;

const app = express();
app.use(express.json());
app.use('/api/pipeline', canonRoutes);
app.use(errorMiddleware);

describe('GET /api/pipeline/series/:id/canon-readiness', () => {
  beforeEach(() => {
    getSeries.mockReset();
    checkSeriesCanonReadiness.mockReset();
  });

  it('fetches the series once and passes it to checkSeriesCanonReadiness', async () => {
    const series = { id: 'ser-1', name: 'Test Series', targetFormat: 'comic' };
    const report = { seriesId: 'ser-1', ready: true, issues: [], blockingIssues: [], undescribed: [] };
    getSeries.mockResolvedValue(series);
    checkSeriesCanonReadiness.mockResolvedValue(report);

    const res = await request(app).get('/api/pipeline/series/ser-1/canon-readiness');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(report);
    expect(getSeries).toHaveBeenCalledTimes(1);
    expect(getSeries).toHaveBeenCalledWith('ser-1');
    expect(checkSeriesCanonReadiness).toHaveBeenCalledTimes(1);
    expect(checkSeriesCanonReadiness).toHaveBeenCalledWith('ser-1', { series });
  });

  it('maps getSeries service errors via mapServiceError', async () => {
    const err = Object.assign(new Error('Series not found: ser-missing'), {
      code: 'PIPELINE_SERIES_NOT_FOUND',
      status: 404,
    });
    getSeries.mockRejectedValue(err);

    const res = await request(app).get('/api/pipeline/series/ser-missing/canon-readiness');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('PIPELINE_SERIES_NOT_FOUND');
    expect(checkSeriesCanonReadiness).not.toHaveBeenCalled();
  });
});
