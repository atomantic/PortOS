import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from '../lib/router/index.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));
const api = vi.hoisted(() => ({
  getBrainSummary: vi.fn(),
  getBrainSettings: vi.fn(),
}));

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../services/socket';

vi.mock('../services/apiBrain.js', () => ({
  getBrainSummary: api.getBrainSummary,
  getBrainSettings: api.getBrainSettings,
}));

// Keep this suite scoped to the tab bar itself — each lazy tab body has its
// own real dependencies (sockets, forms, three.js for the graph) that have no
// stake in this regression.
vi.mock('../components/brain/tabs/InboxTab', () => ({ default: () => <div data-testid="inbox-tab" /> }));
vi.mock('../components/brain/tabs/LinksTab', () => ({ default: () => <div data-testid="links-tab" /> }));
vi.mock('../components/brain/tabs/MemoryTab', () => ({ default: () => <div data-testid="memory-tab" /> }));
vi.mock('../components/brain/tabs/IdeasTab', () => ({ default: () => <div data-testid="ideas-tab" /> }));
vi.mock('../components/brain/tabs/QuestionTab', () => ({ default: () => <div data-testid="question-tab" /> }));
vi.mock('../components/brain/tabs/FeedsTab', () => ({ default: () => <div data-testid="feeds-tab" /> }));
vi.mock('../components/brain/tabs/TrustTab', () => ({ default: () => <div data-testid="trust-tab" /> }));
vi.mock('../components/brain/tabs/NotesTab', () => ({ default: () => <div data-testid="notes-tab" /> }));
vi.mock('../components/brain/tabs/DailyLogTab', () => ({ default: () => <div data-testid="daily-log-tab" /> }));
vi.mock('../components/brain/tabs/ConfigTab', () => ({ default: () => <div data-testid="config-tab" /> }));
vi.mock('../components/brain/tabs/ImportTab', () => ({ default: () => <div data-testid="import-tab" /> }));
vi.mock('../components/brain/tabs/BrainGraph', () => ({ default: () => <div data-testid="graph-tab" /> }));
vi.mock('../components/brain/tabs/SpotifyTab', () => ({ default: () => <div data-testid="spotify-tab" /> }));
vi.mock('../components/brain/tabs/YoutubeTab', () => ({ default: () => <div data-testid="youtube-tab" /> }));

const { default: Brain } = await import('./Brain');

beforeEach(() => {
  vi.clearAllMocks();
  api.getBrainSummary.mockResolvedValue({ counts: {}, needsReview: 0 });
  api.getBrainSettings.mockResolvedValue({});
});

const renderPageAt = (tab) => render(
  <MemoryRouter initialEntries={[`/brain/${tab}`]}>
    <Routes>
      <Route path="/brain/:tab" element={<Brain />} />
    </Routes>
  </MemoryRouter>,
);

const renderSettledAt = async (tab) => {
  const result = await renderPageAt(tab);
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await act(async () => {});
  return result;
};

describe('Brain grouped tab navigation', () => {
  it('renders labeled desktop link groups and a grouped select on phones', async () => {
    await renderSettledAt('links');

    const nav = screen.getByRole('navigation', { name: 'Brain sections' });
    const navQueries = within(nav);
    expect(navQueries.queryByRole('tablist')).toBeNull();
    const groups = [...nav.querySelectorAll('[role="group"]')];
    expect(groups).toHaveLength(4);
    expect(groups[0]).toHaveAccessibleName('Capture');
    expect(groups[1]).toHaveAccessibleName('Knowledge');
    expect(groups[2]).toHaveAccessibleName('Sources');
    expect(groups[3]).toHaveAccessibleName('System');
    const linksTab = navQueries.getByRole('link', { name: 'Links', current: 'page' });
    expect(linksTab).toHaveAttribute('href', '/brain/links');
    expect(navQueries.getAllByRole('link', { current: 'page' })).toEqual([linksTab]);
    const select = screen.getByRole('combobox', { name: 'Brain sections' });
    expect(select).toHaveClass('min-h-[44px]');
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'Capture', 'Knowledge', 'Sources', 'System',
    ]);
    expect(select).toHaveValue('links');
  });

  it('navigates to the tab route when a section link or mobile select option is chosen', async () => {
    await renderSettledAt('inbox');
    expect(await screen.findByTestId('inbox-tab')).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: 'Brain sections' });
    fireEvent.click(within(nav).getByRole('link', { name: 'Memory' }));
    expect(await screen.findByTestId('memory-tab')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Brain sections' }), { target: { value: 'links' } });
    expect(await screen.findByTestId('links-tab')).toBeInTheDocument();
  });
});

it('updates its summary from events without polling and reconciles once on reconnect', async () => {
  await renderSettledAt('links');
  vi.useFakeTimers();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(api.getBrainSummary).toHaveBeenCalledTimes(1);
    api.getBrainSummary.mockResolvedValue({ counts: { links: 7 }, needsReview: 2 });
    await act(async () => { socket.emit('brain:changed', { type: 'links', id: 'example' }); });
    expect(screen.getByText('7 links')).toBeInTheDocument();
    expect(screen.getByText('2 needs review')).toBeInTheDocument();
    await act(async () => { socket.emit('connect'); });
    expect(api.getBrainSummary).toHaveBeenCalledTimes(3);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.getBrainSummary).toHaveBeenCalledTimes(4);
    visibility.mockRestore();
  } finally {
    vi.useRealTimers();
  }
});

it('renders Inbox while summary and settings are pending, then updates metadata', async () => {
  let resolveSummary;
  let resolveSettings;
  api.getBrainSummary.mockReturnValue(new Promise(resolve => { resolveSummary = resolve; }));
  api.getBrainSettings.mockReturnValue(new Promise(resolve => { resolveSettings = resolve; }));
  renderPageAt('inbox');

  expect(await screen.findByTestId('inbox-tab')).toBeInTheDocument();
  expect(screen.getByText('Loading Brain summary')).toBeInTheDocument();
  await act(async () => {
    resolveSummary({ counts: { links: 7 }, needsReview: 2 });
    resolveSettings({ defaultProvider: 'example-provider' });
  });
  expect(await screen.findByText('7 links')).toBeInTheDocument();
  expect(screen.queryByText('Loading Brain summary')).toBeNull();
  expect(screen.getByTestId('inbox-tab')).toBeInTheDocument();
});

it('normalizes an unknown tab URL to Inbox with aria-current="page"', async () => {
  await renderSettledAt('unknown-tab');
  const nav = screen.getByRole('navigation', { name: 'Brain sections' });
  const inbox = within(nav).getByRole('link', { name: 'Inbox', current: 'page' });
  expect(inbox).toHaveAttribute('href', '/brain/inbox');
  expect(await screen.findByTestId('inbox-tab')).toBeInTheDocument();
});

it('shows an unavailable status on load failure and recovers via Retry', async () => {
  api.getBrainSummary.mockRejectedValue(new Error('boom'));
  renderPageAt('inbox');
  expect(await screen.findByText('Brain summary unavailable')).toBeInTheDocument();
  api.getBrainSummary.mockResolvedValue({ counts: { links: 3 }, needsReview: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('3 links')).toBeInTheDocument();
  expect(screen.queryByText('Brain summary unavailable')).toBeNull();
});
