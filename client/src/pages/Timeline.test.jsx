import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from '../lib/router/index.js';

vi.mock('../services/apiTimeline.js', () => ({
  getTimelineDay: vi.fn(() => Promise.resolve({
    date: '2026-01-02',
    today: '2026-01-02',
    events: [],
    counts: { total: 0, bySource: {}, byKind: {} },
    histogram: Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 })),
  })),
  searchTimeline: vi.fn(),
  getTimelineSources: vi.fn(() => Promise.resolve({ sources: [] })),
  eraseTimelineSource: vi.fn(),
  importSpotifyHistory: vi.fn(),
  importTakeoutLocationHistory: vi.fn(),
  importDiscordHistory: vi.fn(),
  importWhatsappHistory: vi.fn(),
  importBrowserHistory: vi.fn(),
  importYoutubeHistory: vi.fn(),
  importGmailMbox: vi.fn(),
}));

import { getTimelineDay, searchTimeline, getTimelineSources, eraseTimelineSource } from '../services/apiTimeline.js';
import Timeline from './Timeline';
import { IMPORT_SOURCE_COUNT } from '../components/timeline/TimelineImportPanels';

function TestHistory() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <div data-testid="location">{pathname}{search}</div>
      <button type="button" onClick={() => navigate(-1)}>Back</button>
    </>
  );
}

const renderPage = async (entry = '/timeline') => {
  const result = render(
    <MemoryRouter initialEntries={[entry]}>
      <TestHistory />
      <Routes>
        <Route path="/timeline" element={<Timeline />} />
        <Route path="/timeline/:date" element={<Timeline />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
};

const event = (id, extras = {}) => ({
  id, source: 'gmail', kind: 'message.received', happenedAt: '2026-01-02T08:00:00Z',
  title: id, ...extras,
});
const dayPage = (events, nextBefore = null) => ({
  date: '2026-01-02', today: '2026-01-02', timezone: 'UTC', events,
  eventPage: { total: 2001, returned: events.length, hasMore: Boolean(nextBefore), nextBefore },
  counts: { total: 2001, bySource: { gmail: 2000, calendar: 1 }, byKind: {} },
  histogram: Array.from({ length: 24 }, (_, hour) => ({ hour, count: hour === 8 ? 1 : 0 })),
});

const panelRegion = () => document.getElementById('timeline-import-panels');

describe('Timeline import-history disclosure (#3789)', () => {
  it('keeps the backfill importers collapsed so the day view stays above the fold', async () => {
    await renderPage();
    await screen.findByText('No recorded activity on this day.');
    const toggle = screen.getByRole('button', { name: `Import history (${IMPORT_SOURCE_COUNT})` });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(panelRegion().hidden).toBe(true);
    // Hidden, but still MOUNTED — collapsing mid-upload must not discard a
    // picked file or an in-flight import.
    expect(screen.getByText('Import Spotify history')).toBeTruthy();
    // The day's own content still renders without expanding anything.
    expect(screen.getByLabelText('Hourly activity histogram')).toBeTruthy();
  });

  it('reveals every source panel when the disclosure is opened', async () => {
    await renderPage();
    await screen.findByText('No recorded activity on this day.');
    fireEvent.click(screen.getByRole('button', { name: `Import history (${IMPORT_SOURCE_COUNT})` }));
    expect(panelRegion().hidden).toBe(false);
    // Every registered connector renders one collapsed panel header.
    expect(screen.getAllByText('Backfill')).toHaveLength(IMPORT_SOURCE_COUNT);
  });

  it('offers the backfill affordance from the empty-day state and scrolls the panels into view', async () => {
    const scrollIntoView = vi.fn();
    await renderPage();
    const backfill = await screen.findByRole('button', { name: 'Backfill from an export' });
    panelRegion().scrollIntoView = scrollIntoView;
    fireEvent.click(backfill);
    expect(panelRegion().hidden).toBe(false);
    expect(scrollIntoView).toHaveBeenCalled();
    // The shortcut stays put (it must not vanish under the cursor) and keeps
    // scrolling to the already-open panels.
    fireEvent.click(screen.getByRole('button', { name: 'Backfill from an export' }));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });
});

describe('Timeline bounded event page (#11151)', () => {
  it('retains the populated day while a confirmed source deletion refreshes the day and active search', async () => {
    const empty = {
      date: '2026-01-02', today: '2026-01-02', events: [],
      counts: { total: 0, bySource: {}, byKind: {} }, histogram: [],
    };
    let finishRefresh;
    getTimelineDay.mockResolvedValueOnce({
      ...empty,
      events: [{ id: 'imported', source: 'browser', kind: 'web.visit', happenedAt: '2026-01-02T12:00:00Z', title: 'Imported event' }],
      counts: { total: 1, bySource: { browser: 1 }, byKind: { 'web.visit': 1 } },
    }).mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    searchTimeline.mockResolvedValueOnce({
      timezone: 'UTC',
      events: [event('Imported search match', { date: '2026-01-02', source: 'browser' })],
      eventPage: { nextBefore: null },
    }).mockResolvedValueOnce({ timezone: 'UTC', events: [], eventPage: { nextBefore: null } });
    getTimelineSources.mockResolvedValueOnce({ sources: [{ source: 'browser', eventCount: 1 }] });
    eraseTimelineSource.mockResolvedValueOnce({ deleted: 1 });
    await renderPage();
    await screen.findByText('Imported event');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search across days' }), { target: { value: 'Imported' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('Imported search match')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: `Import history (${IMPORT_SOURCE_COUNT})` }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'browser' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    expect(await screen.findByText('No matching events.')).toBeInTheDocument();
    expect(screen.queryByText('Imported search match')).toBeNull();
    expect(screen.getByText('Imported event')).toBeInTheDocument();
    expect(screen.queryByLabelText('Loading timeline')).not.toBeInTheDocument();
    await act(async () => { finishRefresh(empty); });
    expect(await screen.findByText('No recorded activity on this day.')).toBeInTheDocument();
  });

  it('loads earlier pages, retains loaded rows after an error, and retries the same cursor', async () => {
    getTimelineDay.mockResolvedValueOnce(dayPage([event('Newest')], 'older-cursor'))
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce(dayPage([event('Earlier')]));
    await renderPage();
    expect(await screen.findByText('2,001 events')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier events' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update timeline events');
    expect(screen.getByText('Newest')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Earlier')).toBeInTheDocument();
    expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({
      date: '2026-01-02', before: 'older-cursor', limit: 300,
    }));
    const rows = screen.getAllByRole('button', { name: /Show details for/ });
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Show details for Earlier', 'Show details for Newest']);
    expect(screen.getByText('2,001 events')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load earlier events' })).toBeNull();
  });

  it('discards a late earlier page after the user changes the source filter', async () => {
    let finishOldPage;
    getTimelineDay.mockResolvedValueOnce(dayPage([event('Original')], 'older-cursor'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishOldPage = resolve; }))
      .mockResolvedValueOnce(dayPage([event('Filtered calendar', { source: 'calendar' })]));
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier events' }));
    expect(screen.getByRole('button', { name: 'Loading earlier events…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'calendar: 1' }));
    expect(await screen.findByText('Filtered calendar')).toBeInTheDocument();
    await act(async () => { finishOldPage(dayPage([event('Stale earlier event')])); });
    expect(screen.queryByText('Stale earlier event')).toBeNull();
  });

});

describe('Timeline failed day read', () => {
  it('shows a Retry instead of the empty-day copy, and recovers on Retry', async () => {
    getTimelineDay.mockRejectedValueOnce(new Error('503 down'));
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the timeline');
    expect(screen.queryByText('No recorded activity on this day.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('No recorded activity on this day.');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});


describe('Timeline exploration', () => {
  it('reads URL filters and syncs changes, browser Back, and clearing filters', async () => {
    const page = dayPage([event('Matching event')]);
    getTimelineDay.mockResolvedValueOnce(page).mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page).mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    await renderPage('/timeline/2026-01-02?sources=gmail');
    expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({ date: '2026-01-02', sources: 'gmail', hour: null }));
    expect(screen.getByRole('button', { name: 'gmail: 2,000' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'calendar: 1' }));
    await waitFor(() => expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({ sources: 'gmail,calendar' })));
    const hour = () => screen.getByRole('button', { name: '8:00 — 1 event(s)' });
    fireEvent.click(hour());
    await waitFor(() => expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({ sources: 'gmail,calendar', hour: 8 })));
    expect(screen.getByTestId('location')).toHaveTextContent('hour=8');
    expect(hour()).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(hour()).toHaveAttribute('aria-pressed', 'false'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({ sources: '', hour: null })));
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/timeline\/2026-01-02$/);
  });

  it('takes a typed day when it is complete, and Back skips the days on the way to it', async () => {
    getTimelineDay.mockImplementation(async ({ date }) => ({ ...dayPage([]), date }));
    await renderPage('/timeline/2026-01-01');
    fireEvent.click(screen.getByRole('button', { name: 'Previous day' }));
    await act(async () => {});
    const field = screen.getByLabelText('Select day');
    fireEvent.change(field, { target: { value: '0002-11-20' } });
    expect(field).toHaveValue('0002-11-20');
    expect(screen.getByTestId('location')).toHaveTextContent('/timeline/2025-12-31');
    fireEvent.change(field, { target: { value: '2025-11-20' } });
    await act(async () => {});
    expect(screen.getByTestId('location')).toHaveTextContent('/timeline/2025-11-20');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await act(async () => {});
    expect(screen.getByTestId('location')).toHaveTextContent('/timeline/2026-01-01');
    getTimelineDay.mockReset();
  });

  it('keeps the server\'s today as the last day of the field while another day loads', async () => {
    getTimelineDay.mockImplementation(({ date }) => (date === '2025-12-31' ? new Promise(() => {}) : Promise.resolve({ ...dayPage([]), date })));
    await renderPage('/timeline/2026-01-01');
    const field = screen.getByLabelText('Select day');
    expect(field).toHaveAttribute('max', '2026-01-02');
    fireEvent.change(field, { target: { value: '2025-12-31' } });
    await act(async () => {});
    expect(screen.getByTestId('location')).toHaveTextContent('/timeline/2025-12-31');
    expect(field).toHaveAttribute('max', '2026-01-02');
    getTimelineDay.mockReset();
  });

  it('expands stored details and renders only safe event links alongside Tribe links', async () => {
    const summary = 'The full stored description appears in the expanded row.';
    const people = Array.from({ length: 5 }, (_, i) => ({ name: `Person ${i + 1}` }));
    people[4].personId = 'contact?id=5';
    getTimelineDay.mockResolvedValueOnce(dayPage([
      event('Safe event', { summary, participants: people, url: 'https://example.com/event', metadata: { setting: 'Example metadata' } }),
      event('Unsafe event', { url: 'javascript:void(0)' }),
    ]));
    await renderPage();
    expect(screen.getByText(summary)).toHaveClass('truncate');
    expect(screen.queryByText('Person 5')).toBeNull();
    const expand = screen.getByRole('button', { name: 'Show details for Safe event' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(summary)).not.toHaveClass('truncate');
    expect(screen.getByText(/Example metadata/)).toBeVisible();
    const contact = screen.getByRole('link', { name: 'Person 5' });
    expect(contact).toHaveAttribute('href', '/tribe?person=contact%3Fid%3D5');
    expect(expand).not.toContainElement(contact);
    const external = screen.getByRole('link', { name: 'Open event link' });
    expect(external).toHaveAttribute('href', 'https://example.com/event');
    expect(external).toHaveAttribute('target', '_blank');
    expect(external).toHaveAttribute('rel', 'noopener noreferrer');

    fireEvent.click(screen.getByRole('button', { name: 'Show details for Unsafe event' }));
    expect(screen.getAllByRole('link', { name: 'Open event link' })).toEqual([external]);
    fireEvent.click(expand);
    expect(contact).not.toBeInTheDocument();
  });

  it('searches across dates and jumps to an explicit day route', async () => {
    searchTimeline.mockResolvedValueOnce({
      timezone: 'UTC',
      events: [
        event('Later match', { date: '2026-01-02' }),
        event('Older match', { date: '2025-12-31', happenedAt: '2025-12-31T08:00:00Z' }),
      ],
      eventPage: { nextBefore: null },
    });
    await renderPage();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search across days' }), { target: { value: '  match  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('Older match')).toBeVisible();
    expect(searchTimeline).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'match' }));
    expect(screen.getByRole('link', { name: '2026-01-02' })).toHaveAttribute('href', '/timeline/2026-01-02');
    fireEvent.click(screen.getByRole('link', { name: '2025-12-31' }));
    await waitFor(() => expect(getTimelineDay).toHaveBeenLastCalledWith(expect.objectContaining({ date: '2025-12-31' })));
    expect(screen.queryByText('Older match')).toBeNull();
  });
});
