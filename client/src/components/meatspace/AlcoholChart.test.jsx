import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../hooks/useUserTimezone.js', () => ({ default: () => 'UTC' }));
vi.mock('../../services/apiMeatspace.js', () => ({
  getDailyAlcohol: vi.fn(),
}));
vi.mock('../../hooks/useChartColors.js', () => ({ default: () => ({ grid: '#000', axis: '#000' }) }));
vi.mock('../ui/charts', () => {
  return {
    ResponsiveContainer: ({ children }) => <div data-testid="chart">{children}</div>,
    BarChart: ({ data }) => <div data-testid="bars" data-n={data.length} />, Bar: () => null, XAxis: () => null, YAxis: () => null,
    CartesianGrid: () => null, Tooltip: () => null, ReferenceLine: () => null
  };
});
import AlcoholChart from './AlcoholChart';
import { getDailyAlcohol } from '../../services/apiMeatspace.js';

afterEach(cleanup);

describe('AlcoholChart load failure vs empty', () => {
  it('hides the chart (no zero-filled days) when the read rejects, and redraws on retry', async () => {
    getDailyAlcohol.mockRejectedValueOnce(new Error('boom'));
    render(<AlcoholChart />);
    expect(await screen.findByText(/Could not load daily alcohol\./)).toBeInTheDocument();
    expect(screen.queryByTestId('chart')).not.toBeInTheDocument();
    expect(getDailyAlcohol.mock.calls.at(-1)[2]).toEqual({ silent: true });
    getDailyAlcohol.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('chart')).toBeInTheDocument();
  });

  it('draws the chart for a successful empty payload', async () => {
    getDailyAlcohol.mockResolvedValueOnce([]);
    render(<AlcoholChart />);
    expect(await screen.findByTestId('chart')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load daily alcohol/)).not.toBeInTheDocument();
  });
});

describe('AlcoholChart superseded loads (#12951)', () => {
  it('draws the selected range when an earlier range resolves last', async () => {
    let resolveMonth;
    getDailyAlcohol.mockImplementationOnce(() => new Promise((resolve) => { resolveMonth = resolve; }));
    getDailyAlcohol.mockResolvedValueOnce([]);
    render(<AlcoholChart />);
    fireEvent.click(screen.getByRole('button', { name: '7 Days' }));
    const bars = await screen.findByTestId('bars');
    expect(bars).toHaveAttribute('data-n', '8');

    resolveMonth([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('bars')).toHaveAttribute('data-n', '8');
  });
});
