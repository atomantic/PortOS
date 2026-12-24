import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../hooks/useUserTimezone.js', () => ({ default: () => 'UTC' }));
vi.mock('../../services/apiMeatspace.js', () => ({
  getDailyNicotine: vi.fn(),
}));
vi.mock('../../hooks/useChartColors.js', () => ({ default: () => ({ grid: '#000', axis: '#000' }) }));
vi.mock('../ui/charts', () => ({
  ResponsiveContainer: ({ children }) => <div data-testid="chart">{children}</div>,
  BarChart: ({ data }) => <div data-testid="bars" data-n={data.length} data-mg={data.map(d => d.mg).join(',')} />,
  Bar: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null
}));
import NicotineChart from './NicotineChart';
import { getDailyNicotine } from '../../services/apiMeatspace.js';
import { localDateKey } from '../../lib/formatters';

afterEach(cleanup);

describe('NicotineChart (shared daily chart)', () => {
  it('hides the chart instead of zero-filling when the read rejects, and redraws on retry', async () => {
    getDailyNicotine.mockRejectedValueOnce(new Error('boom'));
    render(<NicotineChart />);
    expect(await screen.findByText(/Could not load daily nicotine\./)).toBeInTheDocument();
    expect(screen.queryByTestId('chart')).not.toBeInTheDocument();
    getDailyNicotine.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('chart')).toBeInTheDocument();
  });

  it('zero-fills the range, places logged mg on its day and reports the view change', async () => {
    getDailyNicotine.mockResolvedValue([{ date: localDateKey(), nicotine: { totalMg: 6 } }]);
    const onViewChange = vi.fn();
    render(<NicotineChart onViewChange={onViewChange} />);
    await screen.findByTestId('chart');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '7 Days' })); });
    expect(onViewChange).toHaveBeenCalledWith('7d');
    expect(screen.getByRole('button', { name: '7 Days' })).toHaveAttribute('aria-pressed', 'true');
    await vi.waitFor(() => expect(screen.getByTestId('bars')).toHaveAttribute('data-n', '8'));
    expect(screen.getByTestId('bars').getAttribute('data-mg')).toBe('0,0,0,0,0,0,0,6');
  });
});
