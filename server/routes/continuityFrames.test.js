import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import express from '../lib/http/index.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

vi.mock('../services/continuityAudit/reports.js', () => ({
  getContinuityReport: vi.fn(async () => ({ frames: [{ filename: 'frame-1.png', findings: [] }] })),
  getContinuitySettings: vi.fn(), setContinuitySettings: vi.fn(),
}));
vi.mock('../services/continuityAudit/runAudit.js', () => ({
  continuityFramePath: vi.fn(async () => { throw new ServerError('Continuity asset not found', { status: 404, code: 'NOT_FOUND' }); }),
}));

const { default: router } = await import('./continuity.js');
const app = express();
app.use(express.json());
app.use('/api/continuity', router);
app.use(errorMiddleware);

describe('continuity report frames', () => {
  it('returns structured not found when a referenced frame is missing on disk', async () => {
    const id = randomUUID();
    const res = await request(app).get(`/api/continuity/reports/${id}/frames/${id}-f1.jpg`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});
