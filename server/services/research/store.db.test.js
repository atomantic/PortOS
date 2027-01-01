/** Exercise research reports in disposable PostgreSQL: one run per question, settling, restart, paging, search, versions and schedules. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { claimScheduledRun, listSchedules, readSchedule, recordSkip, saveSchedule } from './scheduleStore.js';
import {
  deleteReport, insertRunningReport, interruptUnfinishedReports, listReports, listVersions, pruneVersions, readPreviousComplete, readReport, saveSourceChecks, setPinned, setReportRun, settleReport,
} from './store.js';

const { emit, erase } = vi.hoisted(() => ({ emit: vi.fn(), erase: vi.fn() }));
vi.mock('../socketIo.js', () => ({ emitToOperators: emit }));
vi.mock('../askConversations.js', () => ({ eraseSourceIds: erase }));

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
    await query('DELETE FROM research_schedules');
    emit.mockClear();
    erase.mockClear();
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
    expect(erase).toHaveBeenCalledWith([`research:${id}`]);
    await expect(readReport(id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteReport(id)).rejects.toMatchObject({ status: 404 });
  });

  describe('versions', () => {
    const settleAs = (id, status, text = 'They do [1].') => settleReport(id, status === 'complete' ? { status, body: text, sources: SOURCES } : { status, problem: 'Example' });
    async function version(seriesId, status = 'complete', text) {
      const { id } = await ask('Do otters hold hands?', { seriesId });
      await settleAs(id, status, text);
      return id;
    }

    it('keeps every version, lists the report once as its newest match, and finds the complete one before', async () => {
      const first = await version(null, 'complete', 'About whales [1].');
      const failed = await version(first, 'failed');
      const last = await version(first);
      const other = await ask('Another?');
      expect((await readReport(first)).seriesId).toBe(first);
      expect((await readReport(last)).seriesId).toBe(first);
      expect(emit).toHaveBeenLastCalledWith('brain:research:changed', { id: other.id, status: 'running', seriesId: other.id });
      expect(await listVersions(first)).toEqual([last, failed, first].map((id) => expect.objectContaining({ id, pinned: false, scheduled: false, sourceCount: id === failed ? null : 1 })));
      expect(await readPreviousComplete(await readReport(last))).toMatchObject({ id: first });
      expect(await readPreviousComplete(await readReport(first))).toBeNull();

      await saveSchedule(first, 'weekly');
      const page = await listReports({ limit: 20, offset: 0 });
      expect(page.total).toBe(2);
      expect(page.items).toMatchObject([{ id: other.id, versionCount: 1, cadence: null }, { id: last, versionCount: 3, cadence: 'weekly' }]);
      expect(await listReports({ q: 'whales', limit: 20, offset: 0 })).toMatchObject({ total: 1, items: [{ id: first, versionCount: 3 }] });
    });

    it('keeps the newest versions of each outcome, and never deletes a pinned or running one', async () => {
      const pinned = await version(null);
      await setPinned(pinned, true);
      const complete = [await version(pinned), await version(pinned), await version(pinned)];
      const failed = [await version(pinned, 'failed'), await version(pinned, 'failed'), await version(pinned, 'failed')];
      const other = await version(null);
      const running = await ask('Do otters hold hands?', { seriesId: pinned });
      expect((await pruneVersions(pinned, 2)).sort()).toEqual([complete[0], failed[0]].sort());
      expect(erase.mock.lastCall[0].sort()).toEqual([complete[0], failed[0]].map((id) => `research:${id}`).sort());
      expect((await listVersions(pinned)).map(({ id }) => id)).toEqual([running.id, failed[2], failed[1], complete[2], complete[1], pinned]);
      expect(await pruneVersions(pinned, 2)).toEqual([]);
      expect(await readReport(other)).toMatchObject({ id: other });
    });

    it('deletes one version or all of them, and the schedule with the last one', async () => {
      const first = await version(null);
      const second = await version(first);
      await saveSchedule(first, 'monthly');
      // The report keeps its identity when its first version goes.
      expect(await deleteReport(first)).toEqual({ ok: true, ids: [first], unscheduled: false });
      const third = await ask('Do otters hold hands?', { seriesId: (await readReport(second)).seriesId });
      await expect(deleteReport(second, { all: true })).rejects.toMatchObject({ code: 'RESEARCH_RUNNING' });
      await settleAs(third.id, 'complete');
      const result = await deleteReport(second, { all: true });
      expect(result).toMatchObject({ ok: true, unscheduled: true });
      expect(result.ids.sort()).toEqual([second, third.id].sort());
      expect(await listSchedules()).toEqual([]);
    });

    it('has no schedule until one is set, and gives each due run out once', async () => {
      const first = await version(null);
      const last = await version(first);
      expect(await listSchedules()).toEqual([]);
      expect(await claimScheduledRun(first)).toBeNull();
      await saveSchedule(first, 'weekly');
      // Two timers, or a restart in the same slot, get one run between them.
      const claims = await Promise.all([claimScheduledRun(first), claimScheduledRun(first)]);
      expect(claims.filter(Boolean)).toEqual([{ id: last, status: 'complete' }]);
      await recordSkip(first, 'Example provider is turned off.');
      expect(await readSchedule(first)).toMatchObject({ cadence: 'weekly', skipReason: 'Example provider is turned off.', skippedAt: expect.any(Date) });
      await query(`UPDATE research_schedules SET claimed_at = NOW() - INTERVAL '7 days'`);
      expect(await claimScheduledRun(first)).toEqual({ id: last, status: 'complete' });
      expect(await readSchedule(first)).toMatchObject({ skippedAt: null, skipReason: null });
      await saveSchedule(first, null);
      expect(await readSchedule(first)).toBeNull();
    });
  });
});
