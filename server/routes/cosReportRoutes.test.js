/**
 * Briefing save route: PUT then GET against the real cosReports service, with
 * the reports directory re-rooted at a temp dir.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const reportsDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'portos-briefing-routes-'));
});

vi.mock('../services/cos/cosState.js', async (importOriginal) => ({
  ...(await importOriginal()),
  REPORTS_DIR: reportsDir,
  ensureDirectories: async () => { mkdirSync(reportsDir, { recursive: true }); },
  loadState: vi.fn(),
  isDaemonRunning: vi.fn(),
}));

const { default: router } = await import('./cosReportRoutes.js');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api/cos', router);
app.use(errorMiddleware);

afterAll(() => rmSync(reportsDir, { recursive: true, force: true }));

describe('PUT /api/cos/briefings/:date', () => {
  it('saves a briefing that GET then returns, replacing an earlier save for the date', async () => {
    const content = '# Briefing\n\nIntro with a [link](https://example.com).\n\n## Focus\n- one';
    const put = await request(app).put('/api/cos/briefings/2026-12-13').send({ content });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ date: '2026-12-13', content });

    expect((await request(app).get('/api/cos/briefings/2026-12-13')).body).toEqual({ date: '2026-12-13', content });
    expect((await request(app).get('/api/cos/briefings/latest')).body.date).toBe('2026-12-13');

    await request(app).put('/api/cos/briefings/2026-12-13').send({ content: '# Second' });
    expect((await request(app).get('/api/cos/briefings/2026-12-13')).body.content).toBe('# Second');
    expect(readdirSync(reportsDir)).toEqual(['2026-12-13-briefing.md']);
  });

  it.each(['2026-13-01', '2026-02-30', 'not-a-date', '..%2F..%2Fescape'])('refuses the invalid date %s without writing', async (date) => {
    const res = await request(app).put(`/api/cos/briefings/${date}`).send({ content: '# x' });
    expect(res.status).toBe(400);
    expect(readdirSync(reportsDir)).not.toContain(`${date}-briefing.md`);
  });

  it.each([{}, { content: '' }, { content: '   ' }, { content: 5 }, { content: 'x'.repeat(200_001) }])('refuses an invalid body %#', async (body) => {
    const res = await request(app).put('/api/cos/briefings/2026-12-14').send(body);
    expect(res.status).toBe(400);
    expect(readdirSync(reportsDir)).not.toContain('2026-12-14-briefing.md');
  });
});
