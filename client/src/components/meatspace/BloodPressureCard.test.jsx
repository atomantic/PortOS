import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { localDateKey } from '../../lib/formatters.js';

vi.mock('../../services/apiMeatspace.js', () => ({
  getBloodPressure: vi.fn(),
  addBloodPressure: vi.fn(),
  removeBloodPressure: vi.fn(),
}));

vi.mock('../ui/charts', () => ({
  LineChart: ({ children }) => <div data-testid="bp-line-chart">{children}</div>,
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }) => <div>{children}</div>,
  Legend: () => null,
  ReferenceLine: () => null,
}));

import { getBloodPressure, addBloodPressure, removeBloodPressure } from '../../services/apiMeatspace.js';
import BloodPressureCard from './BloodPressureCard';

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('BloodPressureCard', () => {
  it('submits via a noValidate form with { silent: true }, updates list, and sets coarse touch targets on buttons', async () => {
    getBloodPressure.mockResolvedValueOnce({ readings: [] });
    addBloodPressure.mockResolvedValueOnce({ date: '2026-05-01', systolic: 118, diastolic: 76 });
    render(<BloodPressureCard />);

    expect(await screen.findByText(/No blood pressure data yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Reading/i }));

    const saveBtn = screen.getByRole('button', { name: /Save Reading/i });
    const cancelBtn = screen.getByRole('button', { name: /Cancel/i });
    const form = saveBtn.closest('form');
    expect(form).not.toBeNull();
    expect(form.noValidate).toBe(true);
    expect(saveBtn.className).toContain('pointer-coarse:min-h-11');
    expect(cancelBtn.className).toContain('pointer-coarse:min-h-11');

    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-05-01' } });
    fireEvent.change(screen.getByLabelText('Systolic'), { target: { value: '118' } });
    fireEvent.change(screen.getByLabelText('Diastolic'), { target: { value: '76' } });
    fireEvent.click(saveBtn);

    expect(await screen.findByText('2026-05-01')).toBeTruthy();
    expect(screen.getByTestId('bp-line-chart')).toBeTruthy();
    expect(getBloodPressure).toHaveBeenCalledTimes(1);
    expect(addBloodPressure).toHaveBeenCalledWith(
      { date: '2026-05-01', systolic: 118, diastolic: 76 },
      { silent: true }
    );
  });

  it('displays structured server validation errors inline and keeps typed values on error', async () => {
    getBloodPressure.mockResolvedValueOnce({
      readings: [{ date: '2026-04-01', systolic: 120, diastolic: 80 }],
    });
    const err = new Error('Validation failed');
    err.context = {
      details: [
        { path: 'systolic', message: 'Number must be greater than or equal to 40' },
        { path: 'diastolic', message: 'Number must be less than or equal to 200' },
      ],
    };
    addBloodPressure.mockRejectedValueOnce(err);
    render(<BloodPressureCard />);

    expect(await screen.findByText('2026-04-01')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Reading/i }));
    fireEvent.change(screen.getByLabelText('Systolic'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Diastolic'), { target: { value: '250' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Reading/i }));

    expect(await screen.findByText('Number must be greater than or equal to 40')).toBeTruthy();
    expect(screen.getByText('Number must be less than or equal to 200')).toBeTruthy();
    expect(screen.getByLabelText('Systolic')).toHaveValue(10);
    expect(screen.getByLabelText('Diastolic')).toHaveValue(250);
  });

  it('shows a form alert when save fails without field-level details', async () => {
    getBloodPressure.mockResolvedValueOnce({ readings: [] });
    addBloodPressure.mockRejectedValueOnce(new Error('Server unavailable'));
    render(<BloodPressureCard />);

    expect(await screen.findByText(/No blood pressure data yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Reading/i }));
    fireEvent.change(screen.getByLabelText('Systolic'), { target: { value: '120' } });
    fireEvent.change(screen.getByLabelText('Diastolic'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Reading/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    expect(screen.getByLabelText('Systolic')).toHaveValue(120);
  });

  it('prevents double-submit while saving a blood pressure reading', async () => {
    getBloodPressure.mockResolvedValueOnce({ readings: [] });
    let resolveAdd;
    addBloodPressure.mockReturnValueOnce(new Promise((resolve) => { resolveAdd = resolve; }));
    render(<BloodPressureCard />);

    expect(await screen.findByText(/No blood pressure data yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Reading/i }));
    fireEvent.change(screen.getByLabelText('Systolic'), { target: { value: '122' } });
    fireEvent.change(screen.getByLabelText('Diastolic'), { target: { value: '78' } });
    const saveBtn = screen.getByRole('button', { name: /Save Reading/i });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn).toBeDisabled());
    fireEvent.click(saveBtn);
    expect(addBloodPressure).toHaveBeenCalledTimes(1);

    resolveAdd({ date: '2026-05-02', systolic: 122, diastolic: 78 });
    expect(await screen.findByText('2026-05-02')).toBeTruthy();
  });

  it('rejects cleared date on Save click without mutating or overwriting today’s existing reading', async () => {
    const today = localDateKey();
    getBloodPressure.mockResolvedValueOnce({
      readings: [{ date: today, systolic: 118, diastolic: 76 }],
    });
    render(<BloodPressureCard />);

    expect(await screen.findByText(today)).toBeTruthy();
    expect(screen.getAllByText('118/76').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /Add Reading/i }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Systolic'), { target: { value: '140' } });
    fireEvent.change(screen.getByLabelText('Diastolic'), { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Reading/i }));

    expect(addBloodPressure).not.toHaveBeenCalled();
    expect(screen.getByText('Date is required')).toBeTruthy();
    expect(screen.getByLabelText('Date')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Systolic')).toHaveValue(140);
    expect(screen.getByLabelText('Diastolic')).toHaveValue(90);
    expect(screen.getByText(today)).toBeTruthy();
    expect(screen.getAllByText('118/76').length).toBeGreaterThan(0);
    expect(screen.queryByText('140/90')).toBeNull();
  });

  it('rejects cleared date on Enter submission without mutating or overwriting today’s existing reading', async () => {
    const user = userEvent.setup();
    const today = localDateKey();
    getBloodPressure.mockResolvedValueOnce({
      readings: [{ date: today, systolic: 118, diastolic: 76 }],
    });
    render(<BloodPressureCard />);

    expect(await screen.findByText(today)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Add Reading/i }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '' } });
    const systolicInput = screen.getByLabelText('Systolic');
    const diastolicInput = screen.getByLabelText('Diastolic');
    await user.type(systolicInput, '140');
    await user.type(diastolicInput, '90{Enter}');

    expect(addBloodPressure).not.toHaveBeenCalled();
    expect(screen.getByText('Date is required')).toBeTruthy();
    expect(screen.getByLabelText('Date')).toHaveAttribute('aria-invalid', 'true');
    expect(systolicInput).toHaveValue(140);
    expect(diastolicInput).toHaveValue(90);
    expect(screen.getByText(today)).toBeTruthy();
    expect(screen.getAllByText('118/76').length).toBeGreaterThan(0);
    expect(screen.queryByText('140/90')).toBeNull();
  });

  it('confirms and removes a blood pressure reading row', async () => {
    getBloodPressure.mockResolvedValueOnce({
      readings: [{ date: '2026-04-01', systolic: 120, diastolic: 80 }],
    });
    removeBloodPressure.mockResolvedValueOnce({ removed: true });
    render(<BloodPressureCard />);

    expect(await screen.findByText('2026-04-01')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete blood pressure 2026-04-01' }));
    expect(screen.getByText('Delete?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(removeBloodPressure).toHaveBeenCalledWith('2026-04-01'));
    await waitFor(() => expect(screen.queryByText('2026-04-01')).toBeNull());
  });
});
