/** The HTML Pages run store against real PostgreSQL (portos_test); synthetic records only. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as database from '../../lib/db.js';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { toPgJson } from '../../lib/pgJson.js';
import { up as backfillHtmlPageRunSummaries } from '../../scripts/db-migrations/048-html-page-runs-summary.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { createRun, deleteRun, getRun, listRuns, mutateRun } from './db.js';

const health = await checkHealth();
const ready = requireDbOrSkip('htmlPages/db.test', health.connected, health.error);
if (ready) await ensureSchema();

afterAll(async () => {
  if (ready) await query("DELETE FROM html_page_runs WHERE model_id LIKE 'example-%'");
  await close();
});

describe.skipIf(!ready)('html_page_runs store', () => {
  it('round-trips a run with its pages, mirrors status and summary in columns, and signals each persisted change', async () => {
    const seen = [];
    const listener = (payload) => seen.push(payload.id);
    modelLifecycleEvents.on('html-page-run:changed', listener);
    try {
      const run = await createRun({
        backend: 'ollama', modelId: 'example-store-model', pageCount: 2, themes: ['A: one', 'B: two'],
        planPrompts: ['plan prompt 1', 'plan prompt 2'], prompts: ['render prompt 1'],
      });
      const html = '<!doctype html><html><body><script>window.__MUSIC_CHOICE__ = ["web-audio"];</script>🌧 "quoted" \\ back</body></html>';
      await mutateRun(run.id, (c) => ({
        ...c, status: 'complete',
        pages: [{ theme: 'A: one', html, plan: 'detailed plan', planPrompt: 'plan prompt 1', prompt: 'render prompt 1', passed: 6, total: 6 }],
      }));

      const stored = await getRun(run.id);
      expect(stored.pages[0].html).toBe(html);
      expect(stored.status).toBe('complete');

      const { rows } = await query('SELECT status, summary FROM html_page_runs WHERE id = $1', [run.id]);
      expect(rows[0].status).toBe('complete');
      expect(rows[0].summary).not.toHaveProperty('prompts');
      expect(rows[0].summary).not.toHaveProperty('planPrompts');
      expect(rows[0].summary.pages[0]).toEqual({
        theme: 'A: one', passed: 6, total: 6,
        musicChoice: [{ id: 'web-audio', label: 'In-document Web Audio', available: true }],
      });
      expect(seen).toEqual([run.id, run.id]);
    } finally {
      modelLifecycleEvents.off('html-page-run:changed', listener);
    }
  });

  it('lists newest first from summary without reading data, hides deleted runs, handles legacy NULL summaries, and backfills via migration', async () => {
    const first = await createRun({ backend: 'ollama', modelId: 'example-first', pageCount: 1, themes: ['A: one'] });
    // created_at orders the list; two inserts inside one millisecond would tie.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await createRun({ backend: 'ollama', modelId: 'example-second', pageCount: 1, themes: ['A: one'] });

    const legacyId = 'htmlpages-example-legacy-null-summary';
    const legacyRun = {
      id: legacyId,
      backend: 'ollama',
      modelId: 'example-legacy',
      status: 'complete',
      prompts: ['legacy prompt'],
      planPrompts: ['legacy plan prompt'],
      pages: [{
        theme: 'Legacy',
        html: '<!doctype html><html><script>window.__MUSIC_CHOICE__ = "portos-music";</script></html>',
        plan: 'legacy plan',
        planPrompt: 'legacy plan prompt',
        prompt: 'legacy prompt',
        passed: 6,
        total: 6,
      }],
      deleted: false,
    };
    await query('DELETE FROM html_page_runs WHERE id = $1', [legacyId]);
    await query(
      'INSERT INTO html_page_runs (id, backend, model_id, status, data, summary, deleted) VALUES ($1, $2, $3, $4, $5::jsonb, NULL, FALSE)',
      [legacyId, legacyRun.backend, legacyRun.modelId, legacyRun.status, toPgJson(legacyRun)],
    );

    const readSpy = vi.spyOn(database, 'query');
    try {
      const listed = await listRuns();
      const ids = listed.map((r) => r.id);
      expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));

      const rawRows = (await readSpy.mock.results[0].value).rows;
      const populatedRow = rawRows.find((r) => r.summary?.id === second.id);
      expect(populatedRow).toMatchObject({ legacy_data: null });

      const legacySummary = listed.find((r) => r.id === legacyId);
      expect(legacySummary).toBeDefined();
      expect(legacySummary).not.toHaveProperty('prompts');
      expect(legacySummary.pages[0]).toEqual({
        theme: 'Legacy', passed: 6, total: 6,
        musicChoice: [{ id: 'portos-music', label: 'PortOS music tools', available: true }],
      });

      await withTransaction(backfillHtmlPageRunSummaries);
      const backfilled = (await query('SELECT summary FROM html_page_runs WHERE id = $1', [legacyId])).rows[0].summary;
      expect(backfilled).toEqual(legacySummary);
    } finally {
      readSpy.mockRestore();
      await query('DELETE FROM html_page_runs WHERE id = $1', [legacyId]);
    }

    await deleteRun(first.id);
    expect((await listRuns()).map((r) => r.id)).not.toContain(first.id);
    expect(await getRun(first.id)).toBeNull();
    await expect(mutateRun('htmlpages-missing', (c) => c)).rejects.toMatchObject({ status: 404 });
  });
});
