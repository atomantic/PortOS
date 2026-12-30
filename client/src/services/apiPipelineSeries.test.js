// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { listPipelineIssues } from './apiPipelineSeries.js';

afterEach(() => vi.unstubAllGlobals());

describe('listPipelineIssues', () => {
  it('requests ?view=summary by default', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const items = await listPipelineIssues('ser-1', { silent: true });
    expect(items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/pipeline/series/ser-1/issues?view=summary');
  });
});
