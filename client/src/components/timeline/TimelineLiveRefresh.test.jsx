import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('../../services/apiTimeline.js', () => ({
  getTimelineDay: vi.fn(),
  searchTimeline: vi.fn(),
  getTimelineSources: vi.fn(),
  eraseTimelineSource: vi.fn(),
  importSpotifyHistory: vi.fn(),
  importTakeoutLocationHistory: vi.fn(),
  importDiscordHistory: vi.fn(),
  importWhatsappHistory: vi.fn(),
  importBrowserHistory: vi.fn(),
  importYoutubeHistory: vi.fn(),
  importGmailMbox: vi.fn(),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import { getTimelineDay, getTimelineSources, searchTimeline } from '../../services/apiTimeline.js';
import socket from '../../services/socket';
import Timeline from '../../pages/Timeline';
import ManageImportedDataPanel from './ManageImportedDataPanel';
import TimelineSearch from './TimelineSearch';

const day = (date) => ({
  date,
  today: '2026-01-02',
  events: [],
  counts: { total: 0, bySource: {}, byKind: {} },
  histogram: Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 })),
});
const fire = () => {
  const handlers = socket.on.mock.calls.filter(([event]) => event === 'timeline:changed').map(([, handler]) => handler);
  expect(handlers.length).toBeGreaterThan(0);
  act(() => { handlers.forEach((handler) => handler({})); });
};
const renderPage = async (entry) => {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/timeline" element={<Timeline />} />
        <Route path="/timeline/:date" element={<Timeline />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  getTimelineSources.mockResolvedValue({ sources: [] });
  getTimelineDay.mockImplementation(({ date }) => Promise.resolve(day(date || '2026-01-02')));
});

describe('Timeline follows timeline:changed', () => {
  it('re-reads today when events are recorded', async () => {
    await renderPage('/timeline');
    const before = getTimelineDay.mock.calls.length;
    fire();
    await act(async () => {});
    expect(getTimelineDay.mock.calls.length).toBe(before + 1);
  });

  it('leaves another day alone', async () => {
    await renderPage('/timeline/2025-12-31');
    const before = getTimelineDay.mock.calls.length;
    fire();
    await act(async () => {});
    expect(getTimelineDay.mock.calls.length).toBe(before);
  });
});

describe('Timeline panels follow timeline:changed', () => {
  it('re-reads the imported-data counts', async () => {
    render(<ManageImportedDataPanel reloadKey={0} />);
    await act(async () => {});
    expect(getTimelineSources).toHaveBeenCalledTimes(1);
    getTimelineSources.mockResolvedValue({ sources: [{ source: 'browser', eventCount: 3 }] });
    fire();
    expect(await screen.findByText('browser')).toBeTruthy();
    expect(getTimelineSources).toHaveBeenCalledTimes(2);
  });

  it('re-runs an active search', async () => {
    searchTimeline.mockResolvedValue({ events: [], timezone: 'UTC', eventPage: { nextBefore: null } });
    render(<MemoryRouter><TimelineSearch reloadKey={0} /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Search across days'), { target: { value: 'lunch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await act(async () => {});
    expect(searchTimeline).toHaveBeenCalledTimes(1);
    fire();
    await act(async () => {});
    expect(searchTimeline).toHaveBeenCalledTimes(2);
  });

  it('does not search before a query exists', async () => {
    render(<MemoryRouter><TimelineSearch reloadKey={0} /></MemoryRouter>);
    await act(async () => {});
    fire();
    await act(async () => {});
    expect(searchTimeline).not.toHaveBeenCalled();
  });
});
