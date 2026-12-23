import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./apiCore.js', () => ({
  request: vi.fn()
}));

import { request } from './apiCore.js';
import { getMemoryGraph } from './apiMemory.js';

describe('apiMemory getMemoryGraph', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls /memory/graph with no query string when no graph params are provided', async () => {
    request.mockResolvedValue({ nodes: [], edges: [], totalActive: 0 });
    await getMemoryGraph({ silent: true });
    expect(request).toHaveBeenCalledWith('/memory/graph', { silent: true });
  });

  it('serializes limit, types, and categories query parameters and forwards request options', async () => {
    const controller = new AbortController();
    request.mockResolvedValue({ nodes: [], edges: [], totalActive: 0 });

    await getMemoryGraph({
      limit: 500,
      types: ['fact', 'learning'],
      categories: ['eng', 'ops'],
      signal: controller.signal,
      silent: true
    });

    expect(request).toHaveBeenCalledWith(
      '/memory/graph?limit=500&types=fact%2Clearning&categories=eng%2Cops',
      { signal: controller.signal, silent: true }
    );
  });
});
