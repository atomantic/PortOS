import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: socket, onSocketReconnect: () => () => {} }));
vi.mock('../ThemeContext', () => ({ useThemeContext: () => ({ theme: { mode: 'night' } }) }));
vi.mock('../../services/apiCalendar.js', () => ({ getCalendarEvents: vi.fn() }));
vi.mock('../../services/apiGoals.js', () => ({ getChronotypeEnergySchedule: vi.fn().mockResolvedValue(null) }));

import { getCalendarEvents } from '../../services/apiCalendar.js';
import DayView from './DayView';
import WeekView from './WeekView';
import { PX_PER_HOUR } from './calendarTimeGrid';

const VIEW_HEIGHT = 600;
const MARGIN = 12;
const topOf = (hour) => hour * PX_PER_HOUR - MARGIN;
// 12 March 2026 is a Thursday; its week starts on 8 March, the day the clocks change in the USA.
const at = (day, hour, minute = 0) => new Date(2026, 2, day, hour, minute).toISOString();
const timed = (id, start, end) => ({ id, accountId: 'a1', title: `Example ${id}`, startTime: start, endTime: end });
const allDay = { ...timed('holiday', '2026-03-12T00:00:00Z', '2026-03-13T00:00:00Z'), isAllDay: true };
const answer = (events) => ({ events, total: events.length });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 1, 1, 12));
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEW_HEIGHT);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(24 * PX_PER_HOUR);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let visits = 0;
async function open(View, search) {
  const router = createMemoryRouter([{
    path: '*',
    element: <div data-testid="pane" style={{ overflowY: 'auto' }}><View accounts={[{ id: 'a1' }]} /></div>,
  }], { initialEntries: [{ pathname: '/', search, key: `visit-${visits += 1}` }] });
  render(<RouterProvider router={router} />);
  await act(async () => {});
  return { router, pane: screen.getByTestId('pane') };
}

it.each([
  ['an empty day', [], 7],
  ['a day with only all-day events', [allDay], 7],
  ['a first event at 9:00', [timed('nine', at(12, 9), at(12, 10))], 7],
  ['a first event at 5:30', [timed('nine', at(12, 9), at(12, 10)), timed('early', at(12, 5, 30), at(12, 6))], 5.5],
  ['an event that began the evening before', [timed('night', at(11, 23), at(12, 1))], 7],
])('opens %s at the right hour', async (_name, events, hour) => {
  getCalendarEvents.mockResolvedValue(answer(events));
  const { pane } = await open(DayView, '?date=2026-03-12');
  expect(pane.scrollTop).toBe(topOf(hour));
});

it('opens a week at its first event before 7:00', async () => {
  getCalendarEvents.mockResolvedValue(answer([timed('early', at(8, 6), at(8, 7)), timed('nine', at(12, 9), at(12, 10))]));
  const { pane } = await open(WeekView, '?week=2026-03-12');
  expect(pane.scrollTop).toBe(topOf(6));
});

it('opens the current day with the present time in the upper third', async () => {
  vi.setSystemTime(new Date(2026, 2, 12, 15));
  getCalendarEvents.mockResolvedValue(answer([]));
  const { pane } = await open(DayView, '?date=2026-03-12');
  const fromTop = 15 * PX_PER_HOUR - pane.scrollTop;
  expect(fromTop).toBeGreaterThan(0);
  expect(fromTop).toBeLessThan(VIEW_HEIGHT / 3);
});

it('keeps the grid and its position through an update, and opens the next day by its own events', async () => {
  getCalendarEvents.mockResolvedValue(answer([timed('early', at(12, 5, 30), at(12, 6))]));
  const { router, pane } = await open(DayView, '?date=2026-03-12');
  pane.scrollTop = 900;

  const update = Promise.withResolvers();
  getCalendarEvents.mockReturnValueOnce(update.promise);
  await act(async () => socket.on.mock.calls.filter(([event]) => event === 'calendar:changed').forEach(([, handler]) => handler()));
  expect(screen.getByRole('button', { name: 'Example early' })).toBeInTheDocument();
  await act(async () => update.resolve(answer([timed('earlier', at(12, 4), at(12, 5))])));
  expect(screen.getByRole('button', { name: 'Example earlier' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Example early' })).not.toBeInTheDocument();
  expect(pane.scrollTop).toBe(900);

  // The router starts a new entry at the top.
  pane.scrollTop = 0;
  getCalendarEvents.mockResolvedValue(answer([]));
  await act(async () => router.navigate('/?date=2026-03-13'));
  expect(pane.scrollTop).toBe(topOf(7));
});
