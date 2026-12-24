import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../hooks/useUserTimezone.js', () => ({ default: () => 'UTC' }));
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../../../services/apiMeatspace.js', async (importOriginal) => ({
  ...await importOriginal(),
  getBloodTests: vi.fn(),
  removeBloodTest: vi.fn(),
  getEyeExams: vi.fn(),
  addEyeExam: vi.fn(),
  updateEyeExam: vi.fn(),
  removeEyeExam: vi.fn(),
  getBodyHistory: vi.fn(),
  addBodyEntry: vi.fn(),
  removeBodyEntry: vi.fn(),
  getBloodPressure: vi.fn(),
  addBloodPressure: vi.fn(),
  removeBloodPressure: vi.fn(),
  getMeatspaceBirthDate: vi.fn(),
  setMeatspaceBirthDate: vi.fn(),
  getEpigeneticTests: vi.fn(),
  removeEpigeneticTest: vi.fn(),
  getAlcoholSummary: vi.fn(),
  getDailyAlcohol: vi.fn(),
  getCustomDrinks: vi.fn(),
  getLifeCalendar: vi.fn(),
  getWorkouts: vi.fn(),
}));
vi.mock('../../../services/apiHealth.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAvailableHealthMetrics: vi.fn(),
  getAppleHealthCorrelation: vi.fn(),
  getAppleHealthMetrics: vi.fn(),
}));
vi.mock('../../../hooks/useChartColors.js', () => ({ default: () => ({}) }));
vi.mock('../../ui/charts', () => ({
  ResponsiveContainer: () => null, LineChart: () => null, Line: () => null,
  XAxis: () => null, YAxis: () => null, CartesianGrid: () => null,
  Tooltip: () => null, Legend: () => null, ReferenceLine: () => null,
}));
vi.mock('../../ui/Toast');
vi.mock('../AlcoholChart', () => ({ default: () => null }));
vi.mock('../AlcoholHrvCorrelation', () => ({ default: ({ data }) => <p>hrv {data.label}</p> }));
vi.mock('../StandardDrinkCalculator', () => ({ default: () => null }));
vi.mock('../ActivityBloodCorrelation', () => ({ default: ({ data }) => <p>activity {data.label}</p> }));
vi.mock('./calendar/LifeGrid', () => ({ default: () => null }));
vi.mock('./calendar/TimeStats', () => ({ default: () => null }));

import socket from '../../../services/socket';
import * as meatspaceApi from '../../../services/apiMeatspace.js';
import * as healthApi from '../../../services/apiHealth.js';
import AgeTab from './AgeTab';
import AlcoholTab from './AlcoholTab';
import BloodTab from './BloodTab';
import BodyTab from './BodyTab';
import CalendarTab from './CalendarTab';
import HealthTab from './HealthTab';

const api = { ...meatspaceApi, ...healthApi };
const EVENTS = ['meatspace:changed', 'meatspace:death-clock:changed'];

const renderTab = (tab) => render(<MemoryRouter>{tab}</MemoryRouter>);
const emit = (event, payload = {}) => act(async () => { socket.emit(event, payload); });
const changed = (...resources) => emit('meatspace:changed', { resources });

const CALENDAR = {
  birthDate: '1990-01-01',
  deathDate: '2070-01-01',
  stats: {
    age: { years: 36, weeks: 1870, days: 13000 },
    remaining: { years: 34, months: 400, weeks: 1800, days: 12000 },
    total: { weeks: 4000 },
  },
  grid: [],
  events: [],
  budgets: [{ id: 'a-coffees', name: 'Coffees', cadence: 'day', frequency: 2, icon: 'coffee', remaining: 60000 }],
};

beforeEach(() => {
  api.getBloodTests.mockResolvedValue({ tests: [{ id: 'b1', date: '2026-01-01' }] });
  api.getEyeExams.mockResolvedValue({ exams: [{ id: 'e1', date: '2025-01-01', leftSphere: -1 }] });
  api.getBodyHistory.mockResolvedValue([{ id: 'w1', date: '2025-02-01', weightLbs: 170 }]);
  api.getBloodPressure.mockResolvedValue({ readings: [{ date: '2025-03-01', systolic: 120, diastolic: 80 }] });
  api.getMeatspaceBirthDate.mockResolvedValue({ birthDate: '1990-05-05' });
  api.getEpigeneticTests.mockResolvedValue({ tests: [{ id: 'p1', date: '2025-04-01', chronologicalAge: 35, biologicalAge: 33, paceOfAging: 0.9 }] });
  api.getAlcoholSummary.mockResolvedValue(null);
  api.getDailyAlcohol.mockResolvedValue([{ date: '2026-03-01', alcohol: { drinks: [] } }]);
  api.getCustomDrinks.mockResolvedValue([]);
  api.getLifeCalendar.mockResolvedValue(structuredClone(CALENDAR));
  api.getWorkouts.mockResolvedValue({ workouts: [] });
  api.getAvailableHealthMetrics.mockResolvedValue([]);
  api.getAppleHealthCorrelation.mockResolvedValue({ label: 'first' });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  for (const event of EVENTS) socket.removeAllListeners(event);
});

const listenerCount = () => EVENTS.reduce((sum, event) => sum + socket.listenerCount(event), 0);

describe('BloodTab', () => {
  it('reloads on a blood invalidation only, keeps loaded tests when a refresh fails, and retries in place', async () => {
    renderTab(<BloodTab />);
    expect(await screen.findByText('2026-01-01')).toBeInTheDocument();

    api.getBloodTests.mockResolvedValue({ tests: [{ id: 'b2', date: '2026-02-02' }] });
    await changed('eyes');
    expect(api.getBloodTests).toHaveBeenCalledTimes(1);
    await changed('blood');
    expect(await screen.findByText('2026-02-02')).toBeInTheDocument();
    expect(screen.queryByText('2026-01-01')).toBeNull();

    api.getBloodTests.mockRejectedValue(new Error('offline'));
    await changed('blood');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh blood tests');
    expect(screen.getByText('2026-02-02')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Blood Tests \(1\)/ })).toBeInTheDocument();

    api.getBloodTests.mockResolvedValue({ tests: [{ id: 'b3', date: '2026-03-03' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('2026-03-03')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the full-card failure notice only when nothing ever loaded', async () => {
    api.getBloodTests.mockRejectedValue(new Error('offline'));
    renderTab(<BloodTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load blood tests. Retry.');
    expect(screen.queryByText('No blood test data.')).toBeNull();
  });

  it('releases every socket listener on unmount', async () => {
    const { unmount } = renderTab(<BloodTab />);
    await screen.findByText('2026-01-01');
    expect(listenerCount()).toBeGreaterThan(0);
    unmount();
    expect(listenerCount()).toBe(0);
  });
});

describe('BodyTab', () => {
  it('refreshes eyes, body composition and blood pressure from their own invalidations', async () => {
    renderTab(<BodyTab />);
    expect(await screen.findByText('2025-01-01')).toBeInTheDocument();
    expect(screen.getByText('2025-02-01')).toBeInTheDocument();
    expect(screen.getByText('2025-03-01')).toBeInTheDocument();

    api.getEyeExams.mockResolvedValue({ exams: [{ id: 'e2', date: '2026-01-11', leftSphere: -2 }] });
    await changed('eyes');
    expect(await screen.findByText('2026-01-11')).toBeInTheDocument();
    expect(api.getBodyHistory).toHaveBeenCalledTimes(1);
    expect(api.getBloodPressure).toHaveBeenCalledTimes(1);

    api.getBodyHistory.mockResolvedValue([{ id: 'w2', date: '2026-02-12', weightLbs: 165 }]);
    api.getBloodPressure.mockResolvedValue({ readings: [{ date: '2026-03-13', systolic: 118, diastolic: 76 }] });
    await changed('healthBody');
    expect(await screen.findByText('2026-02-12')).toBeInTheDocument();
    expect(api.getBloodPressure).toHaveBeenCalledTimes(1);
    await changed('bloodPressure');
    expect(await screen.findByText('2026-03-13')).toBeInTheDocument();
    expect(api.getEyeExams).toHaveBeenCalledTimes(2);
  });

  it('keeps loaded exams, weights and readings when refreshes fail, and keeps an open exam form', async () => {
    renderTab(<BodyTab />);
    expect(await screen.findByText('2025-01-01')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add Exam/ }));
    fireEvent.change(screen.getByLabelText('L SPH'), { target: { value: '-1.5' } });

    api.getEyeExams.mockRejectedValue(new Error('offline'));
    api.getBodyHistory.mockRejectedValue(new Error('offline'));
    api.getBloodPressure.mockRejectedValue(new Error('offline'));
    await changed('eyes', 'body', 'bloodPressure');
    await screen.findByText('Could not refresh eye exams. Showing the last loaded data.');
    expect(screen.getByText('Could not refresh body composition. Showing the last loaded data.')).toBeInTheDocument();
    expect(screen.getByText('Could not refresh blood pressure. Showing the last loaded data.')).toBeInTheDocument();
    expect(screen.getByText('2025-01-01')).toBeInTheDocument();
    expect(screen.getByText('2025-02-01')).toBeInTheDocument();
    expect(screen.getByText('2025-03-01')).toBeInTheDocument();
    expect(screen.getByLabelText('L SPH')).toHaveValue(-1.5);
  });

  it('releases every socket listener on unmount', async () => {
    const { unmount } = renderTab(<BodyTab />);
    await screen.findByText('2025-01-01');
    unmount();
    expect(listenerCount()).toBe(0);
  });
});

describe('AgeTab', () => {
  it('follows death-clock changes for the birth date and epigenetic invalidations for tests', async () => {
    renderTab(<AgeTab />);
    expect(await screen.findByText('1990-05-05')).toBeInTheDocument();

    api.getMeatspaceBirthDate.mockResolvedValue({ birthDate: '1991-06-06' });
    await emit('meatspace:death-clock:changed');
    expect(await screen.findByText('1991-06-06')).toBeInTheDocument();
    expect(api.getEpigeneticTests).toHaveBeenCalledTimes(1);

    api.getEpigeneticTests.mockResolvedValue({ tests: [{ id: 'p2', date: '2026-04-04', chronologicalAge: 36, biologicalAge: 31, paceOfAging: 0.8 }] });
    await changed('epigenetic');
    expect((await screen.findAllByText('2026-04-04')).length).toBeGreaterThan(0);
    expect(api.getMeatspaceBirthDate).toHaveBeenCalledTimes(2);
  });

  it('keeps the birth date and epigenetic result when refreshes fail', async () => {
    renderTab(<AgeTab />);
    expect(await screen.findByText('1990-05-05')).toBeInTheDocument();

    api.getMeatspaceBirthDate.mockRejectedValue(new Error('offline'));
    api.getEpigeneticTests.mockRejectedValue(new Error('offline'));
    await emit('meatspace:death-clock:changed');
    await changed('epigenetic');
    expect(await screen.findByText('Could not refresh the birth date. Showing the last loaded data.')).toBeInTheDocument();
    expect(screen.getByText('Could not refresh epigenetic age. Showing the last loaded data.')).toBeInTheDocument();
    expect(screen.getByText('1990-05-05')).toBeInTheDocument();
    expect(screen.getAllByText('2025-04-01').length).toBeGreaterThan(0);
  });

  it('does not overwrite a birth date being edited', async () => {
    renderTab(<AgeTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit birth date' }));
    fireEvent.change(screen.getByLabelText('Birth date'), { target: { value: '1992-07-07' } });

    api.getMeatspaceBirthDate.mockResolvedValue({ birthDate: '1991-06-06' });
    await emit('meatspace:death-clock:changed');
    expect(api.getMeatspaceBirthDate).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Birth date')).toHaveValue('1992-07-07');
  });
});

describe('AlcoholTab', () => {
  it('reloads history on an alcohol invalidation and keeps it, plus correlation, when a refresh fails', async () => {
    api.getAppleHealthCorrelation.mockResolvedValue({ label: 'before' });
    renderTab(<AlcoholTab />);
    expect(await screen.findByText(/All Drink Entries \(1 day\)/)).toBeInTheDocument();
    expect(screen.getByText('hrv before')).toBeInTheDocument();

    api.getDailyAlcohol.mockResolvedValue([
      { date: '2026-03-01', alcohol: { drinks: [] } },
      { date: '2026-03-02', alcohol: { drinks: [] } },
    ]);
    await changed('body');
    expect(api.getDailyAlcohol).toHaveBeenCalledTimes(1);
    await changed('alcohol');
    expect(await screen.findByText(/All Drink Entries \(2 days\)/)).toBeInTheDocument();

    api.getDailyAlcohol.mockRejectedValue(new Error('offline'));
    api.getAppleHealthCorrelation.mockRejectedValue(new Error('offline'));
    await changed('alcohol', 'healthBody');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load drink history.');
    expect(screen.getByText(/All Drink Entries \(2 days\)/)).toBeInTheDocument();
    expect(screen.getByText('hrv before')).toBeInTheDocument();
  });
});

describe('CalendarTab', () => {
  it('reloads on calendar and death-clock invalidations and keeps the grid when a refresh fails', async () => {
    renderTab(<CalendarTab />);
    expect(await screen.findByText('Coffees')).toBeInTheDocument();

    api.getLifeCalendar.mockResolvedValue({ ...structuredClone(CALENDAR), budgets: [{ ...CALENDAR.budgets[0], name: 'Tea' }] });
    await changed('calendar');
    expect(await screen.findByText('Tea')).toBeInTheDocument();

    api.getLifeCalendar.mockResolvedValue({ ...structuredClone(CALENDAR), budgets: [{ ...CALENDAR.budgets[0], name: 'Water' }] });
    await emit('meatspace:death-clock:changed');
    expect(await screen.findByText('Water')).toBeInTheDocument();

    api.getLifeCalendar.mockRejectedValue(new Error('offline'));
    await changed('calendar');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh the life calendar');
    expect(screen.getByText('Water')).toBeInTheDocument();
    expect(screen.queryByText('Life calendar unavailable')).toBeNull();
  });
});

describe('HealthTab', () => {
  it('shows a workout logged elsewhere, newest first, and keeps the rows when a refresh fails', async () => {
    const older = Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, date: '2026-01-01', type: `Older ${i}` }));
    api.getWorkouts.mockResolvedValue({ workouts: older });
    renderTab(<HealthTab />);
    expect(await screen.findByRole('heading', { name: 'Workouts (8)' })).toBeInTheDocument();

    api.getWorkouts.mockResolvedValue({ workouts: [...older, { id: 'new', date: '2026-02-02', type: 'Rowing' }] });
    await changed('workouts');
    expect(await screen.findByText('Rowing')).toBeInTheDocument();

    api.getWorkouts.mockRejectedValue(new Error('offline'));
    await changed('workouts');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh workouts');
    expect(screen.getByText('Rowing')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Workouts (9)' })).toBeInTheDocument();
  });

  it('reloads the correlation charts on body invalidations and keeps them when a refresh fails', async () => {
    renderTab(<HealthTab />);
    expect(await screen.findByText('activity first')).toBeInTheDocument();

    api.getAppleHealthCorrelation.mockResolvedValue({ label: 'second' });
    await changed('healthBody');
    expect(await screen.findByText('activity second')).toBeInTheDocument();

    api.getAppleHealthCorrelation.mockRejectedValue(new Error('offline'));
    await changed('body');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh the correlation charts');
    expect(screen.getByText('activity second')).toBeInTheDocument();
  });
});
