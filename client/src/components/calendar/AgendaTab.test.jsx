import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { socketMock } = vi.hoisted(() => ({
  socketMock: { on: vi.fn(), off: vi.fn() },
}));

vi.mock('../../services/socket', () => ({ default: socketMock }));
vi.mock('../../services/apiCalendar.js', () => ({
  getCalendarEvents: vi.fn(),
  syncCalendarAccount: vi.fn(),
  apiSyncGoogleCalendar: vi.fn(),
}));
vi.mock('../ui/Toast');

import {
  getCalendarEvents,
  syncCalendarAccount,
  apiSyncGoogleCalendar,
} from '../../services/apiCalendar.js';
import AgendaTab from './AgendaTab';
import { formatWeekdayDate } from '../../lib/formatters';
import toast from '../ui/Toast';

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <span data-testid="pathname">{location.pathname}</span>
    <span data-testid="query">{location.search}</span>
    <button onClick={() => navigate(-1)}>Back</button>
  </>;
}

async function renderAgenda(accounts, entry = '/calendar/agenda') {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="*"
          element={<><AgendaTab accounts={accounts} /><LocationProbe /></>}
        />
      </Routes>
    </MemoryRouter>
  );
  await act(async () => {});
}

describe('AgendaTab empty states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCalendarEvents.mockResolvedValue({ events: [] });
  });

  it('directs users without an enabled account to calendar sync', async () => {
    await renderAgenda([{ id: 'disabled', name: 'Personal', enabled: false }]);

    const connectLink = await screen.findByRole('link', { name: 'Connect a calendar' });
    expect(connectLink.getAttribute('href')).toBe('/calendar/config');
    expect(screen.getByText('No calendar connected')).toBeTruthy();
    expect(screen.queryByText('Sync your calendar accounts to see events here')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync' })).toBeDisabled();

    fireEvent.click(connectLink);
    expect(screen.getByTestId('pathname')).toHaveTextContent('/calendar/config');
  });

  it('offers an enabled in-page sync action when accounts have no events', async () => {
    await renderAgenda([{ id: 'enabled', name: 'Personal', enabled: true }]);

    expect(await screen.findByText('Sync now to pull upcoming events')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync now' })).not.toBeDisabled();
  });

  it('offers to clear active filters instead of suggesting a sync', async () => {
    await renderAgenda([{ id: 'enabled', name: 'Personal', enabled: true }]);

    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search events' }), {
      target: { value: 'missing' },
    });

    expect(await screen.findByText('No matching events')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear filters' })).not.toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull();
  });
});

const accounts = [
  { id: 'personal', name: 'Personal', enabled: true },
  { id: 'work', name: 'Work', enabled: true },
];
const event = (id, startTime, endTime = startTime, extra = {}) => ({
  id, accountId: 'personal', title: `Event ${id}`, startTime, endTime, ...extra,
});

function serveEvents(records) {
  getCalendarEvents.mockImplementation(async ({ startDate, search, accountId, offset, limit }) => {
    const matching = records.filter(record => new Date(record.endTime) >= new Date(startDate)
      && (!search || record.title.includes(search))
      && (!accountId || record.accountId === accountId))
      .sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
    return { events: matching.slice(offset, offset + limit), total: matching.length };
  });
}

describe('AgendaTab date scope and paging', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('groups all-day midnights on the calendar date and sorts them before timed events', async () => {
    const day = new Date(2099, 6, 4);
    const meeting = event('meeting', '2099-07-04T00:30:00');
    const allDay = event('holiday', '2099-07-04T00:00:00Z', '2099-07-05T00:00:00Z', { isAllDay: true });
    const withOffset = event('observance', '2099-07-04T00:00:00+14:00', '2099-07-05T00:00:00+14:00', { isAllDay: true });
    getCalendarEvents.mockResolvedValue({ events: [meeting, allDay, withOffset] });

    await renderAgenda(accounts, '/calendar/agenda?from=2099-07-03');

    const heading = screen.getByRole('heading', { name: formatWeekdayDate(day) });
    expect(screen.getAllByRole('heading', { level: 3 })).toEqual([heading]);
    expect(within(heading.parentElement).getAllByRole('button').map(button => button.textContent))
      .toEqual([
        expect.stringContaining(allDay.title),
        expect.stringContaining(withOffset.title),
        expect.stringContaining(meeting.title),
      ]);
  });

  it('requests only the latest search after 250 ms without typing', async () => {
    vi.useFakeTimers();
    try {
      getCalendarEvents.mockResolvedValue({ events: [] });
      await renderAgenda(accounts);
      expect(getCalendarEvents).toHaveBeenCalledTimes(1);

      const input = screen.getByRole('searchbox', { name: 'Search events' });
      fireEvent.change(input, { target: { value: 'm' } });
      await act(async () => vi.advanceTimersByTimeAsync(200));
      fireEvent.change(input, { target: { value: 'meeting' } });
      expect(input).toHaveValue('meeting');

      await act(async () => vi.advanceTimersByTimeAsync(249));
      expect(getCalendarEvents).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(getCalendarEvents).toHaveBeenCalledTimes(2);
      expect(getCalendarEvents).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'meeting', offset: 0 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts at local midnight, keeps overnight/all-day events, and browses history with URL Back and Today', async () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const history = event('history', yesterday.toISOString());
    serveEvents([
      history,
      event('overnight', yesterday.toISOString(), new Date(today.getTime() + 3600000).toISOString()),
      event('all-day', today.toISOString(), tomorrow.toISOString(), { isAllDay: true }),
      event('future', tomorrow.toISOString()),
    ]);
    await renderAgenda(accounts);
    expect(getCalendarEvents).toHaveBeenLastCalledWith({ startDate: today.toISOString(), limit: 50, offset: 0 });
    expect(screen.queryByText(history.title)).toBeNull();
    expect(screen.getByText('Event overnight')).toBeTruthy();
    expect(screen.getByText('All day')).toBeTruthy();
    expect(screen.getByText('Event future')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2000-01-02' } });
    expect(await screen.findByText(history.title)).toBeTruthy();
    expect(screen.getByTestId('query')).toHaveTextContent('from=2000-01-02');
    expect(getCalendarEvents).toHaveBeenLastCalledWith({
      startDate: new Date(2000, 0, 2).toISOString(), limit: 50, offset: 0,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await act(async () => {});
    expect(screen.queryByText(history.title)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByText(history.title)).toBeTruthy();
    expect(screen.getByLabelText('From date')).toHaveValue('2000-01-02');
  });

  it('recovers history from the upcoming-empty state', async () => {
    serveEvents([event('history', '2000-01-02T12:00:00')]);
    await renderAgenda(accounts);
    expect(screen.getByText('No upcoming events')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2000-01-02' } });
    expect(await screen.findByText('Event history')).toBeTruthy();
  });

  it('reads the selected date from the URL without UTC day shifting and clears back to today', async () => {
    getCalendarEvents.mockResolvedValue({ events: [], total: 0 });
    await renderAgenda(accounts, '/calendar/agenda?from=2026-03-08');
    expect(screen.getByLabelText('From date')).toHaveValue('2026-03-08');
    expect(getCalendarEvents).toHaveBeenLastCalledWith({
      startDate: new Date(2026, 2, 8).toISOString(), limit: 50, offset: 0,
    });
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '' } });
    await act(async () => {});
    expect(screen.getByTestId('query')).not.toHaveTextContent('from=');
  });

  it('takes a typed date when it is complete, and Back skips the days on the way to it', async () => {
    getCalendarEvents.mockResolvedValue({ events: [], total: 0 });
    await renderAgenda(accounts, '/calendar/agenda?from=2026-03-08');
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await act(async () => {});
    const field = screen.getByLabelText('From date');
    fireEvent.change(field, { target: { value: '0002-11-20' } });
    expect(field).toHaveValue('0002-11-20');
    expect(screen.getByTestId('query')).not.toHaveTextContent('from=');
    fireEvent.change(field, { target: { value: '2026-11-20' } });
    await act(async () => {});
    expect(screen.getByTestId('query')).toHaveTextContent('from=2026-11-20');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await act(async () => {});
    expect(screen.getByTestId('query')).toHaveTextContent('from=2026-03-08');
  });

  it('loads every page in order and resets on account, search, date, and completed sync', async () => {
    const records = Array.from({ length: 105 }, (_, i) => event(String(i).padStart(3, '0'),
      new Date(2099, 0, 1, 0, i).toISOString()));
    serveEvents(records);
    await renderAgenda(accounts);
    expect(screen.getByText(/events loaded/)).toHaveTextContent('50 of 105');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await act(async () => {});
    expect(screen.getByText(/events loaded/)).toHaveTextContent('100 of 105');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await act(async () => {});
    expect(screen.getByText(/events loaded/)).toHaveTextContent('105 of 105');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Event / }).map(button => button.textContent.slice(0, 9)))
      .toEqual(records.map(record => record.title));
    expect(getCalendarEvents.mock.calls.map(([params]) => params.offset)).toEqual([0, 50, 100]);

    fireEvent.change(screen.getByLabelText('Filter by account'), { target: { value: 'work' } });
    expect(await screen.findByText('No matching events')).toBeTruthy();
    expect(getCalendarEvents).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'work', offset: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Search events'), { target: { value: '104' } });
    expect(await screen.findByText('Event 104')).toBeTruthy();
    expect(screen.getByText(/events loaded/)).toHaveTextContent('1 of 1');
    expect(getCalendarEvents).toHaveBeenLastCalledWith(expect.objectContaining({ search: '104', offset: 0 }));

    fireEvent.change(screen.getByLabelText('Search events'), { target: { value: '' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2099-01-01' } });
    await act(async () => {});
    expect(screen.getByText(/events loaded/)).toHaveTextContent('50 of 105');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await act(async () => {});
    const syncHandler = socketMock.on.mock.calls.filter(([name]) => name === 'calendar:sync:completed').at(-1)[1];
    await act(async () => syncHandler({ accountId: 'personal', status: 'success' }));
    expect(screen.getByText(/events loaded/)).toHaveTextContent('50 of 105');
    expect(getCalendarEvents).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
  });

  it('ignores a late previous-filter page and retries failed pages without losing loaded events', async () => {
    const first = event('first', '2099-01-01T12:00:00');
    getCalendarEvents.mockResolvedValue({ events: [first], total: 2 });
    await renderAgenda(accounts);
    let finishOldPage;
    getCalendarEvents.mockImplementationOnce(() => new Promise(resolve => { finishOldPage = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    getCalendarEvents.mockResolvedValue({ events: [event('new', '2099-01-02T12:00:00')], total: 2 });
    fireEvent.change(screen.getByLabelText('Search events'), { target: { value: 'new' } });
    expect(await screen.findByText('Event new')).toBeTruthy();
    await act(async () => finishOldPage({ events: [event('stale', '2099-01-01T13:00:00')], total: 2 }));
    expect(screen.queryByText('Event stale')).toBeNull();
    expect(screen.queryByText('Event first')).toBeNull();

    getCalendarEvents.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load events');
    expect(screen.getByText('Event new')).toBeTruthy();
    getCalendarEvents.mockResolvedValueOnce({ events: [event('last', '2099-01-03T12:00:00')], total: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Event last')).toBeTruthy();
    expect(getCalendarEvents).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1 }));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});


describe('Agenda provider sync', () => {
  const syncAccounts = [
    { id: 'outlook', name: 'Example Outlook', enabled: true, type: 'outlook' },
    { id: 'google', name: 'Example Google', enabled: true, type: 'google-calendar', syncMethod: 'google-api' },
    { id: 'mcp', name: 'Example MCP', enabled: true, type: 'google-calendar', syncMethod: 'claude-mcp' },
    { id: 'disabled', enabled: false, type: 'google-calendar', syncMethod: 'google-api' },
  ];
  beforeEach(() => {
    vi.resetAllMocks();
    getCalendarEvents.mockResolvedValue({ events: [] });
    syncCalendarAccount.mockResolvedValue({ status: 'success', newEvents: 2 });
    apiSyncGoogleCalendar.mockResolvedValue({ status: 'success', newEvents: 1 });
  });

  it.each(['Sync', 'Sync now'])('routes %s to each enabled provider and refreshes HTTP-only completions', async action => {
    await renderAgenda(syncAccounts);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: action })));
    expect(syncCalendarAccount).toHaveBeenCalledExactlyOnceWith('outlook', { silent: true });
    expect(apiSyncGoogleCalendar).toHaveBeenCalledExactlyOnceWith('google', { silent: true });
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Google OAuth in Calendar Config'));
    // The completion refreshes arrive in one burst and coalesce into one read.
    expect(getCalendarEvents).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Sync' })).not.toBeDisabled();
    const completed = socketMock.on.mock.calls.find(([name]) => name === 'calendar:sync:completed')[1];
    await act(async () => completed({ accountId: 'google', status: 'success', newEvents: 1 }));
    expect(toast.success).toHaveBeenCalledTimes(2);
    expect(getCalendarEvents).toHaveBeenCalledTimes(2);
  });

  it('keeps a mixed batch busy until HTTP settles and identifies failed and partial accounts', async () => {
    let rejectOutlook;
    syncCalendarAccount.mockImplementation(() => new Promise((_resolve, reject) => { rejectOutlook = reject; }));
    apiSyncGoogleCalendar.mockResolvedValue({ status: 'partial', reason: 'One calendar unavailable' });
    await renderAgenda(syncAccounts);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sync' })));
    expect(screen.getByRole('button', { name: 'Sync' })).toBeDisabled();
    expect(toast.warning).toHaveBeenCalledWith('Example Google: Calendar sync incomplete: One calendar unavailable');
    expect(getCalendarEvents).toHaveBeenCalledTimes(2);
    await act(async () => rejectOutlook(new Error('Provider unavailable')));
    expect(toast.error).toHaveBeenCalledWith('Example Outlook: Calendar sync failed: Provider unavailable');
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sync' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync now' })).not.toBeDisabled();
  });

  it('warns about skipped and push-only outcomes without refreshing or claiming success', async () => {
    syncCalendarAccount.mockResolvedValue({ status: 'skipped' });
    apiSyncGoogleCalendar.mockResolvedValue({ status: 'push-only' });
    await renderAgenda(syncAccounts.slice(0, 2));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sync now' })));
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(toast.warning.mock.calls[0][0]).toContain('Example Outlook: Sync skipped');
    expect(toast.warning.mock.calls[1][0]).toContain('Example Google: This account receives pushed updates');
    expect(toast.success).not.toHaveBeenCalled();
    expect(getCalendarEvents).toHaveBeenCalledTimes(1);
  });
});


it('reconciles configuration and reconnect without resurrecting a superseded event page', async () => {
  vi.clearAllMocks();
  const oldEvent = event('old', new Date().toISOString(), undefined, { title: 'Old meeting' });
  getCalendarEvents.mockResolvedValueOnce({ events: [oldEvent], total: 1 });
  await renderAgenda(accounts);
  expect(screen.getByText('Old meeting')).toBeTruthy();
  let resolveOld;
  getCalendarEvents.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce({ events: [], total: 0 });
  const changed = socketMock.on.mock.calls.find(([name]) => name === 'calendar:changed')[1];
  const reconnect = socketMock.on.mock.calls.find(([name]) => name === 'connect')[1];
  await act(async () => { changed(); });
  expect(screen.getByText('Old meeting')).toBeTruthy();
  await act(async () => { reconnect(); });
  // Reads are single-flight: the newer read runs once the obsolete one settles, and the obsolete result is dropped.
  await act(async () => resolveOld({ events: [oldEvent], total: 1 }));
  await act(async () => {});
  expect(screen.queryByText('Old meeting')).toBeNull();
});

describe('AgendaTab narrow-viewport layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clamps account select and wraps/truncates event card badges and metadata cleanly', async () => {
    const narrowAccounts = [
      { id: 'a1', name: 'A Very Long Calendar Account Name That Exceeds Mobile Width', enabled: true },
      { id: 'a2', name: 'Work', enabled: true },
    ];
    const timedEvent = event('timed', '2099-01-01T10:00:00', '2099-01-01T11:00:00', {
      title: 'Quarterly Planning Review',
      location: 'Building 42, Floor 3, Conference Room Orion with a very long address',
      attendees: ['a@example.com', 'b@example.com'],
      myStatus: 'accepted',
    });
    const allDayEvent = event('allday', '2099-01-02T00:00:00', '2099-01-03T00:00:00', {
      title: 'Company Holiday',
      isAllDay: true,
    });
    getCalendarEvents.mockResolvedValue({ events: [timedEvent, allDayEvent], total: 2 });

    await renderAgenda(narrowAccounts);

    const accountSelect = screen.getByLabelText('Filter by account');
    expect(accountSelect).toHaveClass('max-w-full');

    const allDayPill = screen.getByText('All day');
    expect(allDayPill).toHaveClass('shrink-0');

    const rsvpPill = screen.getByText('Accepted');
    expect(rsvpPill).toHaveClass('shrink-0');

    const locationText = screen.getByText(timedEvent.location);
    expect(locationText).toHaveClass('truncate');
    const locationWrapper = locationText.parentElement;
    expect(locationWrapper).toHaveClass('flex', 'min-w-0', 'max-w-full');
    expect(locationWrapper.querySelector('svg')).toHaveClass('shrink-0');

    const metadataRow = locationWrapper.parentElement;
    expect(metadataRow).toHaveClass('flex', 'flex-wrap', 'gap-x-3', 'gap-y-1');

    const attendeesSpan = screen.getByText('2').closest('span');
    expect(attendeesSpan).toHaveClass('shrink-0');
    expect(attendeesSpan.querySelector('svg')).toHaveClass('shrink-0');

    const timeSpan = metadataRow.querySelector('span');
    expect(timeSpan).toHaveClass('shrink-0');
    expect(timeSpan.querySelector('svg')).toHaveClass('shrink-0');
  });
});
