/** Exercise research reports in disposable PostgreSQL: one run per question, settling, restart, paging and search. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { deleteReport, insertRunningReport, interruptUnfinishedReports, listReports, readReport, saveSourceChecks, setReportRun, settleReport } from './store.js';

const emit = vi.hoisted(() => vi.fn());
vi.mock('../socketIo.js', () => ({ emitToOperators: emit }));

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('research/store', health.connected, 'disposable PostgreSQL unavailable');
const ask = (question, extra = {}) => insertRunningReport({
  id: randomUUID(), question, depth: 'quick', providerId: 'claude-code', model: 'claude-example-1', effort: null,
  sentPrompt: `${question}\n\nInstructions`, promptAdditions: [{ id: 'research-instructions', label: 'Research instructions', text: 'Instructions' }], ...extra,
});
const SOURCES = [{ number: 1, title: 'Example page', url: 'https://example.com/a', quote: 'They do.' }];

describe.runIf(runDb)('research report store', () => {
  beforeEach(async () => {
    await ensureSchema();
    await query('DELETE FROM research_reports');
    emit.mockClear();
  });
  afterAll(() => close());

  it('keeps a finished report with its numbered sources, and tells open pages', async () => {
    const { id } = await ask('Do otters hold hands?');
    await setReportRun(id, 'run-1');
    await settleReport(id, { status: 'complete', body: 'They do [1].', sources: SOURCES, model: 'claude-example-2' });
    expect(await readReport(id)).toMatchObject({
      status: 'complete', body: 'They do [1].', sources: SOURCES, sourceCount: 1, rawText: null, runId: 'run-1',
      model: 'claude-example-2', sentPrompt: 'Do otters hold hands?\n\nInstructions', finishedAt: expect.any(Date),
    });
    expect(emit.mock.calls.map(([event, { status }]) => [event, status])).toEqual([
      ['brain:research:changed', 'running'], ['brain:research:changed', 'running'], ['brain:research:changed', 'complete'],
    ]);
    // A restart marks only unfinished work.
    expect(await interruptUnfinishedReports()).toEqual([]);
    expect(await settleReport(id, { status: 'failed', problem: 'late' })).toBeNull();
    expect((await readReport(id)).status).toBe('complete');
  });

  it('keeps the raw text of a partial report and no sources, and refuses an empty success', async () => {
    const { id } = await ask('Partial?');
    await expect(settleReport(id, { status: 'complete', body: 'No sources read' })).rejects.toThrow();
    await settleReport(id, { status: 'partial', rawText: 'Just text', problem: 'The answer has no source list.' });
    expect(await readReport(id)).toMatchObject({ status: 'partial', rawText: 'Just text', body: null, sources: null, sourceCount: null });
  });

  it('admits one running report per question, and another once it is settled', async () => {
    const first = await ask('Do otters hold hands?');
    await expect(ask('  do OTTERS   hold hands?')).rejects.toMatchObject({ status: 409, code: 'RESEARCH_RUNNING' });
    await settleReport(first.id, { status: 'cancelled' });
    await expect(ask('Do otters hold hands?')).resolves.toMatchObject({ status: 'running' });
  });

  it('marks unfinished runs as interrupted at boot, and spares the ones a live server owns', async () => {
    const [mine, lost] = [await ask('Mine?'), await ask('Lost?')];
    expect(await interruptUnfinishedReports([mine.id])).toEqual([lost.id]);
    expect(await readReport(lost.id)).toMatchObject({ status: 'interrupted', problem: expect.stringContaining('restarted') });
    expect(await interruptUnfinishedReports()).toEqual([mine.id]);
  });

  it('pages newest first, and searches questions and report text literally', async () => {
    const ids = [];
    for (const question of ['First 100% sure?', 'Second?', 'Third?']) {
      const { id } = await ask(question);
      await settleReport(id, { status: 'complete', body: `About ${question === 'Second?' ? 'otters' : 'birds'} [1].`, sources: SOURCES });
      ids.unshift(id);
    }
    const page = await listReports({ limit: 2, offset: 0 });
    expect(page).toMatchObject({ total: 3, limit: 2, offset: 0 });
    expect(page.items.map((item) => item.id)).toEqual(ids.slice(0, 2));
    expect(page.items[0]).toMatchObject({ sourceCount: 1 });
    expect(page.items[0]).not.toHaveProperty('body');
    expect((await listReports({ limit: 2, offset: 2 })).items.map((item) => item.id)).toEqual(ids.slice(2));
    expect((await listReports({ q: 'OTTERS', limit: 20, offset: 0 })).items.map((item) => item.question)).toEqual(['Second?']);
    expect((await listReports({ q: '0%', limit: 20, offset: 0 })).total).toBe(1);
    expect((await listReports({ q: '_', limit: 20, offset: 0 })).total).toBe(0);
  });

  it('adds source checks to a complete report without touching it, and none to a deleted one', async () => {
    const { id } = await ask('Checked?');
    await settleReport(id, { status: 'complete', body: 'They do [1].', sources: SOURCES });
    const checked = [{ ...SOURCES[0], check: { result: 'found', checkedAt: '2026-01-01T00:00:00.000Z', excerpt: 'They do.' } }];
    expect(await saveSourceChecks(id, checked)).toBe(true);
    expect(await readReport(id)).toMatchObject({ status: 'complete', body: 'They do [1].', sources: checked });
    await deleteReport(id);
    expect(await saveSourceChecks(id, checked)).toBe(false);
  });

  it('deletes a finished report, and refuses a running or missing one', async () => {
    const { id } = await ask('Delete me?');
    await expect(deleteReport(id)).rejects.toMatchObject({ status: 409, code: 'RESEARCH_RUNNING' });
    await settleReport(id, { status: 'failed', problem: 'Example' });
    await deleteReport(id);
    await expect(readReport(id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteReport(id)).rejects.toMatchObject({ status: 404 });
  });
});
