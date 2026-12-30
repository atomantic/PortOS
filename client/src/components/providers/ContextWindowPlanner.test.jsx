import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { getContextPlans } from '../../services/apiLocalLlm';
import ContextWindowPlanner, { withRecommendedWindows } from './ContextWindowPlanner';

vi.mock('../../services/apiLocalLlm', () => ({ getContextPlans: vi.fn() }));

describe('withRecommendedWindows', () => {
  it('fills each planned model with its best fit and keeps other lines', () => {
    const text = 'custom-model = 4096\nold = 8192';
    const plans = [{ modelId: 'old', recommended: 262144 }, { modelId: 'long', recommended: 1048576 }, { modelId: 'none', recommended: null }];
    expect(withRecommendedWindows(text, plans)).toBe('custom-model = 4096\nold = 262144\nlong = 1048576');
  });
});

describe('ContextWindowPlanner over-budget marking', () => {
  it('marks an over-budget cell with visible text and screen-reader text, not color alone', async () => {
    getContextPlans.mockResolvedValue({
      budgetBytes: 8 * 1024 ** 3,
      cacheType: 'f16',
      cacheTypeSource: 'default',
      plans: [{
        modelId: 'big-model',
        nativeContext: 2097152,
        weightsBytes: 1024 ** 3,
        recommended: 32768,
        rows: [
          { tokens: 32768, fits: true, kvBytes: 1024 ** 2, totalBytes: 2 * 1024 ** 3 },
          { tokens: 1048576, fits: false, kvBytes: 1024 ** 3, totalBytes: 12 * 1024 ** 3 },
        ],
      }],
    });
    render(<ContextWindowPlanner modelNumCtxText="" onChange={() => {}} />);

    const overMarker = await screen.findByText('(exceeds memory budget)');
    const overCell = overMarker.closest('td');
    expect(overCell).toHaveTextContent('over');
    expect(overCell).toHaveClass('text-port-error');
    expect(screen.getAllByText('(exceeds memory budget)')).toHaveLength(1);
    expect(screen.getByText(/cells marked “over” need more than that/)).toBeInTheDocument();
    expect(screen.queryByText(/red needs/)).toBeNull();
  });
});
