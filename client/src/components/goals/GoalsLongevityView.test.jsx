import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiGoals.js', () => ({
  getGoals: vi.fn(),
  getLongevity: vi.fn(),
  deriveLongevity: vi.fn(),
  setBirthDate: vi.fn(),
}));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, handler) => socketHandlers.set(event, handler),
    off: (event) => socketHandlers.delete(event),
    emit: vi.fn(),
  },
}));

import { getGoals, getLongevity, deriveLongevity, setBirthDate } from '../../services/apiGoals.js';
import GoalsLongevityView from './GoalsLongevityView.jsx';
import { pressControl } from '../../test/pressControl.js';

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <span data-testid="location">{pathname + search}</span>;
}

const renderView = () => render(
  <MemoryRouter initialEntries={['/goals/longevity']}>
    <Routes>
      <Route path="/goals/longevity" element={<GoalsLongevityView />} />
      <Route path="/goals/list" element={<span>goals list</span>} />
    </Routes>
    <LocationProbe />
  </MemoryRouter>,
);

const currentLocation = () => screen.getByTestId('location').textContent;

const SAMPLE_LONGEVITY = {
  derivedAt: '2026-08-01T12:00:00.000Z',
  confidence: 0.85,
  lifeExpectancy: {
    adjusted: 88,
    baseline: 82,
    longevityAdjustment: 4,
    cardiovascularAdjustment: 2,
  },
  timeHorizons: {
    ageYears: 36,
    yearsRemaining: 52,
    healthyYearsRemaining: 44,
    percentLifeComplete: 41,
  },
  longevityMarkers: {
    FOXO3: { gene: 'FOXO3', rsid: 'rs2802292', genotype: 'GG', status: 'beneficial' },
  },
  cardiovascularMarkers: {},
};

describe('GoalsLongevityView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getGoals.mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    getLongevity.mockResolvedValue(null);
  });

  it('re-enables longevity derivation after the request fails', async () => {
    deriveLongevity.mockRejectedValueOnce(new Error('derive unavailable'));

    renderView();
    const derive = await screen.findByRole('button', { name: 'Re-derive' });

    await act(async () => { fireEvent.click(derive); });

    expect(derive).toBeEnabled();
    expect(derive).toHaveTextContent('Re-derive');
  });

  it('shows LoadFailedState on a failed read and recovers on Retry', async () => {
    getGoals.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ birthDate: '1990-01-01', goals: [] });
    renderView();

    expect(await screen.findByText('Could not load longevity data.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('distinguishes a successful null longevity read from a rejected read', async () => {
    renderView();

    expect(await screen.findByText(/Click "Re-derive" to calculate life expectancy/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reports an initial longevity read failure without prompting to Re-derive, keeps birth date usable, and retries read-only', async () => {
    getLongevity
      .mockRejectedValueOnce(new Error('longevity offline'))
      .mockResolvedValueOnce(SAMPLE_LONGEVITY);

    renderView();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Could not load life expectancy estimate/);
    expect(alert).toHaveTextContent(/longevity offline/);
    expect(screen.queryByRole('button', { name: 'Re-derive' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Click "Re-derive"/)).not.toBeInTheDocument();

    // Birth date controls stay usable because getGoals succeeded.
    fireEvent.click(screen.getByRole('button', { name: 'Update Birth Date' }));
    expect(screen.getByLabelText('Birth date')).toHaveValue('1990-01-01');

    // Retry only re-reads longevity and never calls deriveLongevity or getGoals.
    const goalsCallsBeforeRetry = getGoals.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });

    expect(deriveLongevity).not.toHaveBeenCalled();
    expect(getGoals).toHaveBeenCalledTimes(goalsCallsBeforeRetry);
    expect(getLongevity).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByText('88')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('keeps the birth date form usable when no birth date is set and getLongevity rejects', async () => {
    getGoals.mockResolvedValueOnce({ goals: [] }).mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    getLongevity.mockRejectedValueOnce(new Error('longevity offline')).mockResolvedValue(null);
    setBirthDate.mockResolvedValueOnce({});

    renderView();

    const input = await screen.findByLabelText('Birth date');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load life expectancy estimate/);

    fireEvent.change(input, { target: { value: '1990-01-01' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

    expect(setBirthDate).toHaveBeenCalledWith('1990-01-01');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('preserves last-good longevity values with a stale notice on failed refresh and recovers on read-only Retry', async () => {
    const updatedLongevity = {
      ...SAMPLE_LONGEVITY,
      lifeExpectancy: { ...SAMPLE_LONGEVITY.lifeExpectancy, adjusted: 91 },
    };
    getLongevity
      .mockResolvedValueOnce(SAMPLE_LONGEVITY)
      .mockRejectedValueOnce(new Error('refresh timed out'))
      .mockResolvedValueOnce(updatedLongevity);

    renderView();

    expect(await screen.findByText('88')).toBeInTheDocument();
    expect(screen.getByText('36')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Background refresh fails for longevity while goals refresh succeeds.
    await act(async () => { await socketHandlers.get('goals:changed')(); });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Could not refresh life expectancy estimate; showing last loaded values/);
    expect(alert).toHaveTextContent(/refresh timed out/);
    // Last-good figures stay visible and Re-derive is not offered as the fix.
    expect(screen.getByText('88')).toBeInTheDocument();
    expect(screen.getByText('36')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-derive' })).not.toBeInTheDocument();

    const goalsCallsBeforeRetry = getGoals.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });

    expect(deriveLongevity).not.toHaveBeenCalled();
    expect(getGoals).toHaveBeenCalledTimes(goalsCallsBeforeRetry);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByText('91')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('loads and saves a birth date', async () => {
    getGoals.mockResolvedValueOnce({ goals: [] }).mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    setBirthDate.mockResolvedValueOnce({});
    renderView();

    const input = await screen.findByLabelText('Birth date');
    fireEvent.change(input, { target: { value: '1990-01-01' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

    expect(setBirthDate).toHaveBeenCalledWith('1990-01-01');
    expect(await screen.findByRole('button', { name: 'Re-derive' })).toBeInTheDocument();
  });

  it('reports an unreadable synced birth date instead of asking for one', async () => {
    getGoals.mockResolvedValue({ birthDate: null, birthDateUnreadable: true, goals: [] });
    renderView();

    expect(await screen.findByText(/could not be read/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Birth date')).not.toBeInTheDocument();
  });

  it('refreshes on goals:changed, keeping a typed draft until the stored date changes', async () => {
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'Update Birth Date' }));
    const input = screen.getByLabelText('Birth date');
    fireEvent.change(input, { target: { value: '1985-02-02' } });

    await act(async () => { socketHandlers.get('goals:changed')(); });
    expect(input).toHaveValue('1985-02-02');

    getGoals.mockResolvedValue({ birthDate: '1975-05-05', goals: [] });
    await act(async () => { socketHandlers.get('goals:changed')(); });
    expect(input).toHaveValue('1975-05-05');
  });

  it('the add link opens the Goals list ready to create', async () => {
    renderView();
    fireEvent.click(await screen.findByRole('link', { name: /Add Goal/ }));
    expect(currentLocation()).toBe('/goals/list?new=1');
  });
});

describe('GoalsLongevityView keyboard focus', () => {
  it('goes to Update Birth Date after a save and stays on Save when it fails', async () => {
    getGoals.mockResolvedValue({ birthDate: '1990-01-01', goals: [] });
    getLongevity.mockResolvedValue(null);
    const user = userEvent.setup();
    renderView();
    await pressControl(user, await screen.findByRole('button', { name: 'Update Birth Date' }));
    setBirthDate.mockRejectedValueOnce(new Error('offline'));
    await pressControl(user, screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
    setBirthDate.mockResolvedValueOnce({});
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Update Birth Date' })).toHaveFocus();
  });
});
