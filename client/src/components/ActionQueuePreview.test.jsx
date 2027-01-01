import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import NotificationDropdown from './NotificationDropdown';
import { Toaster } from './ui/Toast';
import ReviewHubCard from './dashboard/widgets/ReviewHubCard';
import DailyActionsWidget from './dashboard/widgets/DailyActionsWidget';
import DailyPostWidget from './dashboard/widgets/DailyPostWidget';
import ProactiveAlertsWidget from './dashboard/widgets/ProactiveAlertsWidget';
import { __resetActionQueue } from '../hooks/useActionQueue';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { SurfaceVisibilityContext } from '../hooks/useSurfaceVisibility.js';
import { ACTION_QUEUE_CHANGED } from '../constants/events';

const mock = vi.hoisted(() => ({
  getReviewQueue: vi.fn(),
  resolveReviewQueueItem: vi.fn(),
  triageReviewQueueItem: vi.fn(),
  reportPostFunnelStep: vi.fn(),
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  getPostConfig: vi.fn(),
  getPostRecommendations: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
}));
vi.mock('../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: mock.reportPostFunnelStep }));
vi.mock('../services/apiReview.js', () => ({ getReviewQueue: mock.getReviewQueue, resolveReviewQueueItem: mock.resolveReviewQueueItem, triageReviewQueueItem: mock.triageReviewQueueItem }));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: mock.getPostStats,
  getPostConfig: mock.getPostConfig,
  getPostRecommendations: mock.getPostRecommendations,
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: mock.getInstanceFeatures,
}));
vi.mock('../services/socket', () => ({ onSocketReconnect: () => vi.fn(), default: { on: mock.on, off: mock.off } }));

const required = { id: 'health:disk', source: 'health', required: true, title: 'Disk needs attention', reason: 'Free space is low' };
const requiredThread = { id: 'thread:follow-up', source: 'thread', required: true, title: 'Thread needs follow-up', reason: 'A reply is waiting' };
const optional = { id: 'product:daily-post', source: 'product', required: false, isRecommendation: true, title: 'Daily POST', reason: 'Practice today', drillTo: '/post/launcher?start=one&from=review', drillLabel: 'One drill, about a minute' };
const envelope = (items = [required, requiredThread, optional], partial = false) => ({ items, partial, sources: {} });

function Surfaces() {
  const [history, setHistory] = useState([{ id: 'event-1', title: 'An event', read: false, timestamp: '2026-01-01' }]);
  return <>
    <NotificationDropdown notifications={history}
      onMarkAllAsRead={() => setHistory(history.map(n => ({ ...n, read: true })))}
      onRemove={() => setHistory([])} onMarkAsRead={() => {}} />
    <ReviewHubCard /><DailyActionsWidget /><ProactiveAlertsWidget />
  </>;
}
const show = (initialEntries = ['/']) => render(<MemoryRouter initialEntries={initialEntries}><Surfaces /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  __resetActionQueue();
  __resetInstanceFeatureCache();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  mock.getReviewQueue.mockResolvedValue(envelope());
  mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
  mock.getPostStats.mockResolvedValue({ completedToday: false, currentStreak: 2 });
  mock.getPostConfig.mockResolvedValue({});
  mock.getPostRecommendations.mockResolvedValue({ recommendations: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe('canonical action previews', () => {
  it('shows software updates as required actions in the hub and notification bell', async () => {
    const update = { id: 'updates:node', source: 'updates', required: true, severity: 'high', title: 'Node.js security update needed', reason: 'Running v26.0.0; target v26.13.0.' };
    mock.getReviewQueue.mockResolvedValue(envelope([update]));
    show();
    const bell = await screen.findByRole('button', { name: 'Notifications (1 required action)' });
    expect(within(screen.getByRole('region', { name: 'Actions' })).getByText(update.title)).toBeInTheDocument();
    fireEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(panel).getByRole('link', { name: /Node.js security update needed/ })).toHaveAttribute('href', '/review/updates%3Anode?view=today');
  });

  it('counts a routine software update in the bell without making it required', async () => {
    const update = { id: 'updates:software:blender', source: 'updates', required: false, isRecommendation: true, title: 'Blender update available' };
    mock.getReviewQueue.mockResolvedValue(envelope([optional, update]));
    show();

    const bell = await screen.findByRole('button', { name: 'Notifications (1 action item)' });
    fireEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    const updates = within(panel).getByRole('list', { name: 'Software updates' });
    expect(within(updates).getByRole('link', { name: /Blender update available/ })).toHaveAttribute('href', '/review/updates%3Asoftware%3Ablender?view=today');
    expect(within(panel).queryByRole('list', { name: 'Required' })).not.toBeInTheDocument();
  });

  it('answers the Brain question in the bell with one click, without counting it on the badge', async () => {
    const question = {
      id: 'brain-question:project:p1', source: 'brain-question', required: false, isRecommendation: true,
      title: 'Still working on “Harbor”?', summary: 'Untouched for 90 days.', drillTo: '/brain/memory/projects/p1', drillLabel: 'Open it',
      operations: [{ id: 'keep', label: 'Keep', available: true }, { id: 'done', label: 'Done', available: true }],
    };
    mock.getReviewQueue.mockResolvedValue(envelope([question]));
    mock.resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications (no action items)' }));
    const card = await within(screen.getByRole('dialog', { name: 'Notifications' })).findByRole('group', { name: question.title });
    expect(within(card).getByRole('link', { name: 'Open it' })).toHaveAttribute('href', '/brain/memory/projects/p1');
    fireEvent.click(within(card).getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(card).not.toBeInTheDocument());
    expect(mock.resolveReviewQueueItem).toHaveBeenCalledExactlyOnceWith('brain-question:project:p1', { operation: 'keep' });

    // The dashboard's copy of the same question: "Not now" puts it off for four weeks.
    mock.triageReviewQueueItem.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: 'Not now', hidden: true }));
    await waitFor(() => expect(screen.queryByText(question.title)).not.toBeInTheDocument());
    const [id, { operation, snoozedUntil }] = mock.triageReviewQueueItem.mock.calls[0];
    expect([id, operation, Math.round((Date.parse(snoozedUntil) - Date.now()) / 86_400_000)]).toEqual([question.id, 'snooze', 28]);
  });

  it('shows an idea question with the same buttons in the bell and on the dashboard, and offers Undo after Drop', async () => {
    const question = {
      id: 'brain-question:idea:brain.idea:i1', source: 'brain-question', required: false, isRecommendation: true,
      title: 'Make something from “Paper boats”?', summary: '', drillTo: '/brain/ideas/ideas/i1', drillLabel: 'Open it',
      operations: [{ id: 'drop', label: 'Drop', available: true }],
    };
    mock.getReviewQueue.mockResolvedValue(envelope([question]));
    mock.resolveReviewQueueItem.mockResolvedValue({ resolved: true });
    render(<MemoryRouter><Surfaces /><Toaster /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Notifications (no action items)' }));
    const cards = await screen.findAllByRole('group', { name: question.title, hidden: true });
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) {
      const buttons = [...card.querySelectorAll('a, button')];
      expect(buttons.map((button) => button.textContent)).toEqual(['Develop as…', 'Not now', 'Open it', 'Drop']);
      expect(buttons.filter((button) => button.className.includes('port-btn-tint'))).toEqual([buttons[0]]);
    }
    fireEvent.click(within(cards[0]).getByRole('button', { name: 'Drop', hidden: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo', hidden: true }));
    await waitFor(() => expect(mock.resolveReviewQueueItem).toHaveBeenLastCalledWith(question.id, { operation: 'undo-drop' }));
    await waitFor(() => expect(screen.getAllByRole('group', { name: question.title, hidden: true })).toHaveLength(cards.length));
  });

  it('shares IDs and required counts across the bell and saved widgets; history controls cannot complete actions', async () => {
    show();
    const bell = await screen.findByRole('button', { name: 'Notifications (2 required actions)' });
    const daily = screen.getByRole('region', { name: 'Daily recommendations' });
    expect(within(daily).getByRole('heading', { name: 'Daily recommendations', level: 2 })).toBeInTheDocument();
    expect(within(daily).queryByText('Product recommendations only. Required actions from other sources are not shown here.')).not.toBeInTheDocument();
    expect(within(daily).queryByText('0 required in this view')).not.toBeInTheDocument();
    expect(within(daily).queryByText('Disk needs attention')).not.toBeInTheDocument();
    expect(within(daily).queryByText('Thread needs follow-up')).not.toBeInTheDocument();
    expect(within(daily).queryByRole('heading', { name: 'Optional recommendations', level: 3 })).not.toBeInTheDocument();
    expect(within(daily).getByRole('link', { name: 'View all actions' })).toHaveAttribute('href', '/review?view=today');
    const actions = screen.getByRole('region', { name: 'Actions' });
    expect(within(actions).getByRole('heading', { name: 'Actions', level: 2 })).toBeInTheDocument();
    expect(within(actions).getByRole('heading', { name: 'Required', level: 3 })).toBeInTheDocument();
    fireEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(panel).getByRole('heading', { name: 'Required', level: 3 })).toBeInTheDocument();
    expect(mock.getReviewQueue).toHaveBeenCalledTimes(1);
    for (const link of screen.getAllByRole('link', { name: /Disk needs attention/, hidden: true })) {
      expect(link).toHaveAttribute('href', '/review/health%3Adisk?view=today');
      expect(link.closest('li')).toHaveAttribute('data-action-id', 'health:disk');
    }
    expect(screen.getAllByRole('link', { name: /Thread needs follow-up/, hidden: true })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: /Disk needs attention/, hidden: true })).toHaveLength(3);
    const dailyPost = screen.getAllByRole('link', { name: 'Daily POST One drill, about a minute', hidden: true });
    expect(dailyPost.map((link) => link.getAttribute('href'))).toEqual([
      '/post/launcher?start=one&from=dashboard&returnTo=%2F',
      '/post/launcher?start=one&from=dashboard&returnTo=%2F',
      '/post/launcher?start=one&from=dashboard&returnTo=%2F',
      '/post/launcher?start=one&from=review&returnTo=%2F',
    ]);
    const moreOptions = screen.getAllByRole('link', { name: 'More options', hidden: true });
    expect(moreOptions.map((link) => link.getAttribute('href'))).toEqual([
      '/post/launcher?from=dashboard&returnTo=%2F',
      '/post/launcher?from=dashboard&returnTo=%2F',
      '/post/launcher?from=dashboard&returnTo=%2F',
      '/post/launcher?from=review&returnTo=%2F',
    ]);
    await waitFor(() => expect(mock.reportPostFunnelStep.mock.calls).toEqual([
      ['shown', 'dashboard'],
      ['shown', 'dashboard'],
      ['shown', 'dashboard'],
      ['shown', 'review'],
    ]));
    fireEvent.click(within(panel).getByRole('button', { name: 'Mark all notifications as read' }));
    expect(bell).toHaveAccessibleName('Notifications (2 required actions)');
    expect(within(panel).queryByText('An event')).not.toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: /Disk needs attention/ })).toBeInTheDocument();

    mock.getReviewQueue.mockResolvedValue(envelope([optional]));
    act(() => mock.on.mock.calls.find(([event]) => event === 'brain:threads:changed')[1]());
    await waitFor(() => expect(screen.queryByText('Disk needs attention')).not.toBeInTheDocument());
    expect(bell).toHaveAccessibleName('Notifications (no action items)');
    expect(screen.getAllByText('Optional recommendations')).toHaveLength(3);
  });

  it('reports loading, failure, and lower bounds without flashing a healthy empty state', async () => {
    let finish;
    mock.getReviewQueue.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    show();
    expect(screen.queryByText('All caught up!')).not.toBeInTheDocument();
    await act(async () => finish(envelope([required], true)));
    expect(screen.getByRole('button', { name: /at least 1 required action\)/ })).toBeInTheDocument();
    expect(screen.getAllByText(/Action counts are incomplete/)).toHaveLength(3);
    mock.getReviewQueue.mockRejectedValue(new Error('offline'));
    act(() => window.dispatchEvent(new Event(ACTION_QUEUE_CHANGED)));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(3));
    expect(screen.getAllByText('Disk needs attention')).toHaveLength(2);
    expect(screen.queryByText('All caught up!')).not.toBeInTheDocument();
  });

  it('shows incomplete update checks as information without a zero-action alert badge', async () => {
    mock.getReviewQueue.mockResolvedValue({ ...envelope([], true), sources: {
      updates: { label: 'Software updates', availability: 'partial', available: true, incomplete: true },
    } });
    show();
    const bell = await screen.findByRole('button', { name: 'Notifications (action checks incomplete)' });
    expect(within(bell).queryByText('0+')).not.toBeInTheDocument();
    const actions = screen.getByRole('region', { name: 'Actions' });
    expect(within(actions).getByText('Checks incomplete')).toHaveClass('text-port-text-muted');
    expect(within(actions).getByText('Some action checks are unverified; automatic checks will retry.')).toBeInTheDocument();
    expect(within(actions).queryByText(/Software updates/)).not.toBeInTheDocument();
    expect(within(actions).queryByText('All caught up!')).not.toBeInTheDocument();
  });

  it.each([
    [true, [required, requiredThread], 'At least 2 required'],
    [false, [], '0 required'],
  ])('keeps the existing count when the queue is partial (%s) with %j', async (partial, items, label) => {
    mock.getReviewQueue.mockResolvedValue(envelope(items, partial));
    show();
    expect(await within(screen.getByRole('region', { name: 'Actions' })).findByText(label)).toBeInTheDocument();
  });

  it('treats a source preview limit as context and keeps unrelated widgets healthy', async () => {
    mock.getReviewQueue.mockResolvedValue({ ...envelope([required], true), sources: {
      review: { label: 'Stored review obligations', availability: 'available', truncation: true },
      product: { label: 'Product recommendations', availability: 'available', truncation: false },
      health: { label: 'Health anomalies', availability: 'available', truncation: false },
    } });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Notifications/ }));
    // An empty Daily recommendations card hides itself instead of saying so.
    expect(screen.queryByRole('region', { name: 'Daily recommendations', hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByText('No recommendations today.')).not.toBeInTheDocument();
    const notices = screen.getAllByText(/Showing a limited preview of available actions\. Open Actions for source details\./);
    expect(notices).toHaveLength(2);
    for (const notice of notices) expect(notice).not.toHaveClass('text-port-warning');
    expect(screen.queryByText(/Stored review obligations/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Some action sources are unavailable/)).not.toBeInTheDocument();
  });

  it('shows a plain-language unavailable notice without raw source names and offers recovery only in affected previews', async () => {
    mock.getReviewQueue.mockResolvedValue({ ...envelope([], true), sources: {
      review: { label: 'Stored review obligations', availability: 'unavailable', available: false },
      product: { label: 'Product recommendations', availability: 'available', truncation: false },
      health: { label: 'Health anomalies', availability: 'available', truncation: false },
    } });
    show();
    const notice = (await screen.findByText(/Some action sources are unavailable\./)).closest('[role="status"]');
    expect(notice).not.toBeNull();
    expect(screen.queryByText(/Stored review obligations/)).not.toBeInTheDocument();
    expect(within(notice).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(within(notice).getByRole('link', { name: 'View source details' })).toHaveAttribute('href', '/review?view=today');
    expect(screen.queryByRole('region', { name: 'Daily recommendations' })).not.toBeInTheDocument();
  });

  it('pins Open Actions in the header, combines unavailable and unverified notices, and scrolls the card body internally', async () => {
    mock.getReviewQueue.mockResolvedValue({
      ...envelope([required], true),
      sources: {
        review: { label: 'Stored review obligations', availability: 'unavailable', available: false },
        updates: { label: 'Software updates', availability: 'partial', available: true, incomplete: true },
      },
    });
    show();

    const actions = await screen.findByRole('region', { name: 'Actions' });
    expect(actions).toHaveClass('h-full', 'flex', 'flex-col');

    const header = within(actions).getByRole('heading', { name: 'Actions', level: 2 }).parentElement;
    expect(within(header).getByText('At least 1 required')).toBeInTheDocument();
    expect(within(header).getByRole('link', { name: 'Open Actions' })).toHaveAttribute('href', '/review?view=today');

    const statusBlocks = within(actions).getAllByRole('status');
    expect(statusBlocks).toHaveLength(1);
    expect(within(statusBlocks[0]).getByText('Some action sources are unavailable.')).toBeInTheDocument();
    expect(within(statusBlocks[0]).getByText('Some action checks are unverified; automatic checks will retry.')).toBeInTheDocument();
    expect(within(statusBlocks[0]).getByRole('link', { name: 'View source details' })).toHaveAttribute('href', '/review?view=today');

    const scrollBody = statusBlocks[0].parentElement;
    expect(scrollBody).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(within(scrollBody).getByRole('link', { name: /Disk needs attention/ })).toBeInTheDocument();

    fireEvent.click(within(statusBlocks[0]).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mock.getReviewQueue).toHaveBeenCalledTimes(2));
  });

  it('reserves a preview slot for product:daily-post in summary and standard modes when higher-severity optional items fill the queue', async () => {
    const creativeItems = Array.from({ length: 5 }, (_, index) => ({
      id: `product:creative-feedback:c${index + 1}:r${index + 1}`,
      source: 'product',
      required: false,
      isRecommendation: true,
      severity: 'high',
      title: `Creative feedback overdue: Render ${index + 1}`,
      reason: 'Awaiting your rating',
    }));
    mock.getReviewQueue.mockResolvedValue(envelope([required, ...creativeItems, optional]));
    show();

    const daily = await screen.findByRole('region', { name: 'Daily recommendations' });
    const dailyRows = within(daily).getAllByRole('listitem');
    expect(dailyRows).toHaveLength(3);
    expect(dailyRows.map((row) => row.getAttribute('data-action-id'))).toEqual([
      creativeItems[0].id,
      creativeItems[1].id,
      'product:daily-post',
    ]);
    expect(within(daily).getByRole('link', { name: 'Daily POST One drill, about a minute' }))
      .toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');

    const actions = screen.getByRole('region', { name: 'Actions' });
    const lists = within(actions).getAllByRole('list');
    expect(lists.map((list) => list.getAttribute('aria-label'))).toEqual(['Required', 'Optional recommendations']);
    const optionalRows = within(lists[1]).getAllByRole('listitem');
    expect(optionalRows).toHaveLength(5);
    expect(optionalRows.map((row) => row.getAttribute('data-action-id'))).toEqual([
      creativeItems[0].id,
      creativeItems[1].id,
      creativeItems[2].id,
      creativeItems[3].id,
      'product:daily-post',
    ]);
  });

  it('uses all summary and standard optional slots when product:daily-post is absent', async () => {
    const creativeItems = Array.from({ length: 5 }, (_, index) => ({
      id: `product:creative-feedback:c${index + 1}:r${index + 1}`,
      source: 'product',
      required: false,
      isRecommendation: true,
      severity: 'high',
      title: `Creative feedback overdue: Render ${index + 1}`,
      reason: 'Awaiting your rating',
    }));
    mock.getReviewQueue.mockResolvedValue(envelope(creativeItems));
    show();

    const daily = await screen.findByRole('region', { name: 'Daily recommendations' });
    const dailyRows = within(daily).getAllByRole('listitem');
    expect(dailyRows.map((row) => row.getAttribute('data-action-id'))).toEqual(
      creativeItems.slice(0, 3).map((item) => item.id),
    );
    expect(within(daily).queryByText('Daily POST')).not.toBeInTheDocument();

    const actions = screen.getByRole('region', { name: 'Actions' });
    const optionalRows = within(within(actions).getByRole('list', { name: 'Optional recommendations' })).getAllByRole('listitem');
    expect(optionalRows.map((row) => row.getAttribute('data-action-id'))).toEqual(
      creativeItems.map((item) => item.id),
    );
  });

  it('hides Daily recommendations while loading and shows it once recommendations arrive', async () => {
    let finish;
    mock.getReviewQueue.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    show();
    expect(screen.queryByRole('region', { name: 'Daily recommendations' })).not.toBeInTheDocument();
    await act(async () => finish(envelope([optional])));
    expect(await screen.findByRole('region', { name: 'Daily recommendations' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Daily recommendations' })).getByText('Daily POST')).toBeInTheDocument();
  });

  it('keeps Daily recommendations visible when its own source cannot load', async () => {
    mock.getReviewQueue.mockResolvedValue({ ...envelope([], true), sources: {
      product: { label: 'Product recommendations', availability: 'unavailable', available: false },
    } });
    show();
    const daily = await screen.findByRole('region', { name: 'Daily recommendations' });
    expect(within(daily).getByText(/Some action sources are unavailable\./)).toBeInTheDocument();
    expect(within(daily).queryByText(/Product recommendations/)).not.toBeInTheDocument();
  });

  it('drops an older response when completion invalidates a pending read', async () => {
    let finish;
    mock.getReviewQueue.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    show();
    mock.getReviewQueue.mockResolvedValue(envelope([]));
    act(() => mock.on.mock.calls.find(([event]) => event === 'review:queue:changed')[1]());
    await act(async () => finish(envelope()));
    await waitFor(() => expect(screen.getAllByText('All caught up!')).toHaveLength(2));
    expect(screen.queryByRole('region', { name: 'Daily recommendations' })).not.toBeInTheDocument();
    expect(screen.queryByText('Disk needs attention')).not.toBeInTheDocument();
  });

  it('suppresses dashboard POST shown for an occluded ActionQueuePreview until revealed', async () => {
    const { rerender } = render(
      <MemoryRouter initialEntries={['/']}>
        <SurfaceVisibilityContext.Provider value={false}>
          <div hidden>
            <DailyActionsWidget />
          </div>
        </SurfaceVisibilityContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(mock.getReviewQueue).toHaveBeenCalledTimes(1));
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();

    rerender(
      <MemoryRouter initialEntries={['/']}>
        <SurfaceVisibilityContext.Provider value>
          <div>
            <DailyActionsWidget />
          </div>
        </SurfaceVisibilityContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1));
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('reports dashboard POST shown from a visible ActionQueuePreview when DailyPostWidget is inactive or absent', async () => {
    // Inactive DailyPostWidget in a hidden dock tab does not emit shown.
    const { rerender } = render(
      <MemoryRouter initialEntries={['/']}>
        <SurfaceVisibilityContext.Provider value={false}>
          <div hidden>
            <DailyPostWidget />
          </div>
        </SurfaceVisibilityContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(mock.getPostStats).toHaveBeenCalled());
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();

    // Visible DailyActionsWidget alongside the inactive DailyPostWidget supplies the dashboard shown denominator.
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <SurfaceVisibilityContext.Provider value={false}>
          <div hidden>
            <DailyPostWidget />
          </div>
        </SurfaceVisibilityContext.Provider>
        <DailyActionsWidget />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: 'Daily POST One drill, about a minute' }))
      .toHaveAttribute('href', '/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await waitFor(() => expect(mock.reportPostFunnelStep).toHaveBeenCalledTimes(1));
    expect(mock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'dashboard');
  });

  it('shows the Benchmark due link across all four preview surfaces when benchmarkDue is true and closes the dropdown on selection', async () => {
    const duePost = { ...optional, benchmarkDue: true };
    mock.getReviewQueue.mockResolvedValue(envelope([required, duePost]));
    show(['/dashboard?tab=today']);

    const bell = await screen.findByRole('button', { name: 'Notifications (1 required action)' });
    fireEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });

    const benchmarkLinks = screen.getAllByRole('link', { name: 'Benchmark due', hidden: true });
    expect(benchmarkLinks).toHaveLength(4);
    expect(benchmarkLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/post/launcher?start=benchmark&from=dashboard&returnTo=%2Fdashboard%3Ftab%3Dtoday',
      '/post/launcher?start=benchmark&from=dashboard&returnTo=%2Fdashboard%3Ftab%3Dtoday',
      '/post/launcher?start=benchmark&from=dashboard&returnTo=%2Fdashboard%3Ftab%3Dtoday',
      '/post/launcher?start=benchmark&from=review&returnTo=%2Fdashboard%3Ftab%3Dtoday',
    ]);
    for (const link of benchmarkLinks) {
      expect(link).toHaveClass('min-h-[44px]');
      expect(link.closest('li')).toHaveClass('flex-wrap');
    }

    const dropdownBenchmark = within(panel).getByRole('link', { name: 'Benchmark due' });
    expect(dropdownBenchmark).toHaveAttribute('href', '/post/launcher?start=benchmark&from=review&returnTo=%2Fdashboard%3Ftab%3Dtoday');
    fireEvent.click(dropdownBenchmark);
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
  });

  it('omits the Benchmark due link across all four preview surfaces when benchmarkDue is false', async () => {
    const notDuePost = { ...optional, benchmarkDue: false };
    mock.getReviewQueue.mockResolvedValue(envelope([required, notDuePost]));
    show();

    const bell = await screen.findByRole('button', { name: 'Notifications (1 required action)' });
    fireEvent.click(bell);
    expect(screen.getAllByRole('link', { name: 'Daily POST One drill, about a minute', hidden: true })).toHaveLength(4);
    expect(screen.queryAllByRole('link', { name: 'Benchmark due', hidden: true })).toHaveLength(0);
  });
});
