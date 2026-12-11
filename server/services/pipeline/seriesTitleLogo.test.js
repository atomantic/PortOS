import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./series.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSeries: vi.fn(),
  updateSeries: vi.fn(async (_id, patch) => patch),
}));
vi.mock('../universeBuilder.js', () => ({
  getUniverse: vi.fn(),
  joinInfluenceList: (list) => (Array.isArray(list) ? list.join(', ') : ''),
}));
vi.mock('./refineHelpers.js', () => ({ runPromptRefine: vi.fn() }));

import { generateSeriesTitleLogo } from './seriesTitleLogo.js';
import { getSeries } from './series.js';
import { getUniverse } from '../universeBuilder.js';
import { runPromptRefine } from './refineHelpers.js';

describe('generateSeriesTitleLogo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runPromptRefine.mockResolvedValue({ refined: 'Bold slab serif', rationale: 'r' });
  });

  it('sends a 12,000-character universe premise to the prompt whole', async () => {
    const premise = 'p'.repeat(12_000);
    getSeries.mockResolvedValue({ id: 'ser-1', name: 'Salt Run', universeId: 'uni-1' });
    getUniverse.mockResolvedValue({ id: 'uni-1', premise, influences: {} });
    await generateSeriesTitleLogo('ser-1');
    expect(runPromptRefine.mock.calls[0][0].variables.universe.premise).toBe(premise);
  });
});
