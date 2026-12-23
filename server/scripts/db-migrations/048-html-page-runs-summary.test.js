import { describe, expect, it, vi } from 'vitest';
import { up } from './048-html-page-runs-summary.js';

describe('048-html-page-runs-summary migration', () => {
  it('backfills summary in batches for non-deleted rows with NULL summary and is idempotent', async () => {
    const firstBatch = [
      {
        id: 'htmlpages-001',
        data: {
          id: 'htmlpages-001',
          status: 'complete',
          prompts: ['render prompt'],
          planPrompts: ['plan prompt'],
          pages: [{
            theme: 'One',
            html: '<!doctype html><html><script>window.__MUSIC_CHOICE__ = ["web-audio"];</script></html>',
            plan: 'plan',
            planPrompt: 'plan prompt',
            prompt: 'render prompt',
            passed: 6,
            total: 6,
          }],
        },
      },
    ];
    const secondBatch = [
      {
        id: 'htmlpages-002',
        data: {
          id: 'htmlpages-002',
          status: 'failed',
          pages: [{ theme: 'Two', html: '', error: 'timed out' }],
        },
      },
    ];

    const updates = [];
    const selectCalls = [];
    const client = {
      query: vi.fn(async (sql, params) => {
        if (sql.startsWith('SELECT')) {
          selectCalls.push({ sql, params });
          if (selectCalls.length === 1) return { rows: firstBatch };
          if (selectCalls.length === 2) return { rows: secondBatch };
          return { rows: [] };
        }
        updates.push({ sql, id: params[0], summary: JSON.parse(params[1]) });
        return { rows: [] };
      }),
    };

    await up(client);

    expect(selectCalls).toHaveLength(3);
    expect(selectCalls[0].sql).toContain('WHERE summary IS NULL AND deleted = FALSE');
    expect(selectCalls[0].params).toEqual([null]);
    expect(selectCalls[1].params).toEqual(['htmlpages-001']);
    expect(selectCalls[2].params).toEqual(['htmlpages-002']);

    expect(updates).toHaveLength(2);
    expect(updates[0].id).toBe('htmlpages-001');
    expect(updates[0].summary).toEqual({
      id: 'htmlpages-001',
      status: 'complete',
      pages: [{
        theme: 'One',
        passed: 6,
        total: 6,
        musicChoice: [{ id: 'web-audio', label: 'In-document Web Audio', available: true }],
      }],
    });
    expect(updates[1].id).toBe('htmlpages-002');
    expect(updates[1].summary).toEqual({
      id: 'htmlpages-002',
      status: 'failed',
      pages: [{ theme: 'Two', error: 'timed out' }],
    });
  });
});
