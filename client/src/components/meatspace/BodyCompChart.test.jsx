import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiMeatspace.js', () => ({
  getBodyHistory: vi.fn(),
  addBodyEntry: vi.fn(),
  removeBodyEntry: vi.fn().mockResolvedValue({}),
}));

vi.mock('../ui/charts', () => ({
  LineChart: ({ children }) => <div data-testid="line-chart">{children}</div>,
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }) => <div>{children}</div>,
  Legend: () => null,
}));

import { getBodyHistory, addBodyEntry } from '../../services/apiMeatspace.js';
import BodyCompChart from './BodyCompChart';

const renderChart = () => render(
  <MemoryRouter>
    <BodyCompChart />
  </MemoryRouter>
);

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('BodyCompChart inline add', () => {
  it('adds a weight entry inline and updates the list without refetching', async () => {
    getBodyHistory.mockResolvedValueOnce([]);
    addBodyEntry.mockResolvedValueOnce({ id: 'b1', date: '2026-05-01', weightLbs: 175 });
    renderChart();

    expect(await screen.findByText('No body composition data yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Entry/i }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-05-01' } });
    fireEvent.change(screen.getByLabelText('Weight (lbs)'), { target: { value: '175' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Entry/i }));

    expect(await screen.findByText('2026-05-01')).toBeTruthy();
    expect(screen.getByTestId('line-chart')).toBeTruthy();
    expect(getBodyHistory).toHaveBeenCalledTimes(1);
    expect(addBodyEntry).toHaveBeenCalledWith(
      { date: '2026-05-01', weightLbs: 175 },
      { silent: true }
    );
  });

  it('shows schema validation errors beside the field and keeps typed input', async () => {
    getBodyHistory.mockResolvedValueOnce([{ id: 'b0', date: '2026-04-01', weightLbs: 180 }]);
    const err = new Error('Validation failed');
    err.context = { details: [{ path: 'weightLbs', message: 'Number must be greater than or equal to 50' }] };
    addBodyEntry.mockRejectedValueOnce(err);
    renderChart();

    expect(await screen.findByText('2026-04-01')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Entry/i }));
    fireEvent.change(screen.getByLabelText('Weight (lbs)'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Entry/i }));

    expect(await screen.findByText('Number must be greater than or equal to 50')).toBeTruthy();
    expect(screen.getByLabelText('Weight (lbs)')).toHaveValue(10);
  });

  it('prevents double-submit while saving a body entry', async () => {
    getBodyHistory.mockResolvedValueOnce([{ id: 'b0', date: '2026-04-01', weightLbs: 180 }]);
    let resolveAdd;
    addBodyEntry.mockReturnValueOnce(new Promise(resolve => { resolveAdd = resolve; }));
    renderChart();

    expect(await screen.findByText('2026-04-01')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Entry/i }));
    fireEvent.change(screen.getByLabelText('Weight (lbs)'), { target: { value: '176' } });
    const saveBtn = screen.getByRole('button', { name: /Save Entry/i });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn).toBeDisabled());
    fireEvent.click(saveBtn);
    expect(addBodyEntry).toHaveBeenCalledTimes(1);

    resolveAdd({ id: 'b1', date: '2026-05-01', weightLbs: 176 });
    expect(await screen.findByText('2026-05-01')).toBeTruthy();
  });

  it('moves keyboard focus to #body-date on open and returns it to Add Entry on close and save', async () => {
    getBodyHistory.mockResolvedValueOnce([{ id: 'b0', date: '2026-04-01', weightLbs: 180 }]);
    addBodyEntry.mockResolvedValueOnce({ id: 'b1', date: '2026-05-01', weightLbs: 174 });
    renderChart();

    expect(await screen.findByText('2026-04-01')).toBeTruthy();
    const addBtn = screen.getByRole('button', { name: /Add Entry/i });
    addBtn.focus();
    fireEvent.keyDown(addBtn, { key: 'Enter' });
    fireEvent.click(addBtn, { detail: 0 });

    const dateInput = screen.getByLabelText('Date');
    expect(dateInput.id).toBe('body-date');
    expect(document.activeElement).toBe(dateInput);

    const cancelBtn = screen.getByRole('button', { name: /Cancel/i });
    cancelBtn.focus();
    fireEvent.keyDown(cancelBtn, { key: 'Enter' });
    fireEvent.click(cancelBtn, { detail: 0 });

    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Add Entry/i }));

    const reopenedAddBtn = screen.getByRole('button', { name: /Add Entry/i });
    fireEvent.keyDown(reopenedAddBtn, { key: 'Enter' });
    fireEvent.click(reopenedAddBtn, { detail: 0 });
    expect(document.activeElement).toBe(screen.getByLabelText('Date'));

    fireEvent.change(screen.getByLabelText('Weight (lbs)'), { target: { value: '174' } });
    const saveBtn = screen.getByRole('button', { name: /Save Entry/i });
    saveBtn.focus();
    fireEvent.keyDown(saveBtn, { key: 'Enter' });
    fireEvent.click(saveBtn, { detail: 0 });

    expect(await screen.findByText('2026-05-01')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Add Entry/i }));
  });
});
