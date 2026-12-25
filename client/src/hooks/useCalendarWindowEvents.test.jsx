import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const socketMock = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../services/socket', () => ({ default: socketMock }));
vi.mock('../services/apiCalendar.js', () => ({
  getCalendarEvents: vi.fn(),
}));

import { getCalendarEvents } from '../services/apiCalendar.js';
import { useCalendarWindowEvents } from './useCalendarWindowEvents';

const START = '2026-03-01T00:00:00.000Z';
const END = '2026-04-12T00:00:00.000Z';

describe('useCalendarWindowEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the events array referentially stable across unrelated re-renders', async () => {
    const firstEvent = { id: 'ev-1', accountId: 'acct-1', title: 'Standup', startTime: START, endTime: END, isAllDay: false };
    getCalendarEvents.mockResolvedValue({ events: [firstEvent], total: 1 });

    const { result, rerender } = renderHook(
      ({ startDate, endDate }) => useCalendarWindowEvents(startDate, endDate),
      { initialProps: { startDate: START, endDate: END } },
    );
    await act(async () => {});

    expect(result.current.complete).toBe(true);
    expect(result.current.events).toEqual([firstEvent]);
    const stableEventsRef = result.current.events;

    // Re-render with identical window props (simulating live ticks, modal toggles, or parent updates)
    rerender({ startDate: START, endDate: END });
    expect(result.current.events).toBe(stableEventsRef);

    rerender({ startDate: START, endDate: END });
    expect(result.current.events).toBe(stableEventsRef);
  });

  it('preserves the cached events reference during a same-window background reload and updates once complete', async () => {
    const initialEvent = { id: 'ev-1', accountId: 'acct-1', title: 'Initial', startTime: START, endTime: END, isAllDay: false };
    const updatedEvent = { id: 'ev-2', accountId: 'acct-1', title: 'Updated', startTime: START, endTime: END, isAllDay: false };
    let resolveReload;
    getCalendarEvents
      .mockResolvedValueOnce({ events: [initialEvent], total: 1 })
      .mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve; }));

    const { result } = renderHook(() => useCalendarWindowEvents(START, END));
    await act(async () => {});

    const initialRef = result.current.events;
    expect(initialRef).toEqual([initialEvent]);

    const onChanged = socketMock.on.mock.calls.find(([event]) => event === 'calendar:changed')[1];
    await act(async () => { onChanged(); });

    // While reloading the same window, lastComplete keeps returning the cached array reference
    expect(result.current.events).toBe(initialRef);
    expect(result.current.loading).toBe(false);

    await act(async () => {
      resolveReload({ events: [updatedEvent], total: 1 });
    });

    expect(result.current.events).not.toBe(initialRef);
    expect(result.current.events).toEqual([updatedEvent]);
  });
});
