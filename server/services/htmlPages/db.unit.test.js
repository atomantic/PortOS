import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMocks = vi.hoisted(() => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('../../lib/db.js', () => dbMocks);
vi.mock('../modelLifecycleEvents.js', () => ({
  modelLifecycleEvents: { emit: vi.fn() },
}));

import { createRun, getRun, listRuns, mutateRun } from './db.js';
import { summarizeRun } from './summarizeRun.js';

describe('htmlPages/db summary column unit tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes projected summary atomically with data on createRun and mutateRun', async () => {
    dbMocks.query.mockResolvedValueOnce({ rows: [] });
    const created = await createRun({
      backend: 'ollama',
      modelId: 'example-model',
      pageCount: 1,
      themes: ['A lighthouse'],
      planPrompts: ['plan prompt text'],
      prompts: ['render prompt text'],
    });

    const [insertSql, insertParams] = dbMocks.query.mock.calls[0];
    expect(insertSql).toContain('summary');
    expect(insertSql).toContain('summary = EXCLUDED.summary');
    const insertedData = JSON.parse(insertParams[4]);
    const insertedSummary = JSON.parse(insertParams[5]);
    expect(insertedData.prompts).toEqual(['render prompt text']);
    expect(insertedData.planPrompts).toEqual(['plan prompt text']);
    expect(insertedSummary).not.toHaveProperty('prompts');
    expect(insertedSummary).not.toHaveProperty('planPrompts');
    expect(insertedSummary).toEqual(summarizeRun(created));

    const clientQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ data: created }] })
      .mockResolvedValueOnce({ rows: [] });
    dbMocks.withTransaction.mockImplementationOnce(async (fn) => fn({ query: clientQuery }));

    const html = '<!doctype html><html><script>window.__MUSIC_CHOICE__ = ["web-audio", "walzer"];</script><body>ok</body></html>';
    await mutateRun(created.id, (current) => ({
      ...current,
      status: 'complete',
      pages: [{
        theme: 'A lighthouse',
        html,
        plan: 'big plan',
        planPrompt: 'big plan prompt',
        prompt: 'big prompt',
        passed: 6,
        total: 6,
      }],
    }));

    expect(clientQuery.mock.calls[0][0]).toBe('SELECT data FROM html_page_runs WHERE id = $1 FOR UPDATE');
    const [updateSql, updateParams] = clientQuery.mock.calls[1];
    expect(updateSql).toContain('summary = EXCLUDED.summary');
    const updatedSummary = JSON.parse(updateParams[5]);
    expect(updatedSummary.status).toBe('complete');
    expect(updatedSummary).not.toHaveProperty('prompts');
    expect(updatedSummary).not.toHaveProperty('planPrompts');
    expect(updatedSummary.pages[0]).toEqual({
      theme: 'A lighthouse',
      passed: 6,
      total: 6,
      musicChoice: [
        { id: 'web-audio', label: 'In-document Web Audio', available: true },
        { id: 'walzer', label: 'Walzer composer', available: false },
      ],
    });
    for (const omitted of ['html', 'plan', 'planPrompt', 'prompt']) {
      expect(updatedSummary.pages[0]).not.toHaveProperty(omitted);
    }
  });

  it('queries summary instead of unconditionally selecting data in listRuns, with safe fallback for legacy NULL rows', async () => {
    const populatedSummary = {
      id: 'run-new',
      status: 'complete',
      pages: [{
        theme: 'Populated',
        passed: 6,
        total: 6,
        musicChoice: [{ id: 'web-audio', label: 'In-document Web Audio', available: true }],
      }],
    };
    const legacyData = {
      id: 'run-legacy',
      status: 'complete',
      prompts: ['huge prompt'],
      planPrompts: ['huge plan prompt'],
      pages: [{
        theme: 'Legacy',
        html: '<!doctype html><html><script>window.__MUSIC_CHOICE__ = "supercollider";</script></html>',
        plan: 'legacy plan',
        planPrompt: 'legacy plan prompt',
        prompt: 'legacy prompt',
        passed: 6,
        total: 6,
      }],
    };

    dbMocks.query.mockResolvedValueOnce({
      rows: [
        { summary: populatedSummary, legacy_data: null },
        { summary: null, legacy_data: legacyData },
      ],
    });

    const runs = await listRuns();

    const [sql] = dbMocks.query.mock.calls[0];
    expect(sql).toBe(
      'SELECT summary, CASE WHEN summary IS NULL THEN data END AS legacy_data FROM html_page_runs WHERE deleted = FALSE ORDER BY created_at DESC',
    );
    expect(runs).toEqual([
      populatedSummary,
      {
        id: 'run-legacy',
        status: 'complete',
        pages: [{
          theme: 'Legacy',
          passed: 6,
          total: 6,
          musicChoice: [{ id: 'supercollider', label: 'Code synthesis', available: true }],
        }],
      },
    ]);
  });

  it('keeps getRun reading the authoritative full data column', async () => {
    const fullRun = { id: 'run-1', deleted: false, prompts: ['p'], pages: [{ html: '<html></html>' }] };
    dbMocks.query.mockResolvedValueOnce({ rows: [{ data: fullRun }] });

    const run = await getRun('run-1');

    expect(dbMocks.query).toHaveBeenCalledWith('SELECT data FROM html_page_runs WHERE id = $1', ['run-1']);
    expect(run).toEqual(fullRun);
  });
});
