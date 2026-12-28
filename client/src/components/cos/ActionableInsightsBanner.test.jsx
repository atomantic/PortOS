import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import { insightProvenance } from './ActionableInsightsBanner';

// The banner stamps each surfaced insight with a provenance chip. The honesty
// distinction the feature exists to enforce is that a *counted fact* (N tasks
// awaiting approval, N blocked, N health issues) must read as data-backed, while
// only the success-rate-modeled types (auto-skipped task types, peak-hour
// suggestion) read as inferred. These tests pin that mapping so it can't silently
// regress back to a single hardcoded level.
describe('ActionableInsightsBanner insightProvenance', () => {
  it('marks direct-count insight types as data-backed', () => {
    for (const type of ['approval', 'blocked', 'health', 'tasks']) {
      expect(insightProvenance(type).level).toBe('data-backed');
    }
  });

  it('marks the success-rate-modeled insight type as inferred', () => {
    expect(insightProvenance('learning').level).toBe('inferred');
  });

  it('defaults an unknown insight type to data-backed (a count, not a model)', () => {
    // New insight types are far more likely to be counts than statistical models,
    // so the safe default is data-backed — an over-claim of "inferred" is the one
    // mislabel this feature must avoid.
    expect(insightProvenance('some-future-type').level).toBe('data-backed');
  });
});

// The banner is now presentational (#2654): ChiefOfStaff.fetchData owns the
// actionable-insights fetch and passes the result down as `insights`, so every
// parent trigger that refetches CoS data refreshes the banner for free. These
// tests pin the prop-driven render, the null/empty gating, and the unblock path
// calling `onRefresh` up instead of owning its own poll.
const api = vi.hoisted(() => ({ updateCosTask: vi.fn(), approveCosTask: vi.fn(), triggerCosOnDemandTask: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => ({
  updateCosTask: api.updateCosTask,
  approveCosTask: api.approveCosTask,
  triggerCosOnDemandTask: api.triggerCosOnDemandTask,
}));
vi.mock('../ui/Toast');
const systemApi = vi.hoisted(() => ({ recoverSpace: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => systemApi);

const ActionableInsightsBanner = (await import('./ActionableInsightsBanner')).default;

const LocationDisplay = () => {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

const renderBanner = (props, { withLocation = false } = {}) =>
  render(
    <MemoryRouter>
      <ActionableInsightsBanner {...props} />
      {withLocation && <LocationDisplay />}
    </MemoryRouter>,
  );

describe('ActionableInsightsBanner (presentational)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing before the first parent fetch resolves (null insights)', () => {
    const { container } = renderBanner({ insights: null });
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when insights is a legitimately-empty array', () => {
    // Empty (all-clear) must render nothing — distinct from null (not-yet-fetched)
    // but visually identical, and never re-hitting the API to find that out.
    const { container } = renderBanner({ insights: [] });
    expect(container).toBeEmptyDOMElement();
  });

  it('renders the primary insight passed as a prop (no fetch of its own)', () => {
    renderBanner({
      insights: [
        { type: 'approval', priority: 'high', icon: 'AlertCircle', title: '3 approvals waiting', action: { label: 'Review', route: '/cos/tasks' } },
      ],
    });
    expect(screen.getByText('3 approvals waiting')).toBeInTheDocument();
    // The banner never calls the API directly anymore — the parent owns fetching.
    expect(api.updateCosTask).not.toHaveBeenCalled();
  });

  it('opens the dashboard from the remaining actions link', () => {
    renderBanner({ insights: [
      { type: 'approval', priority: 'high', title: 'Approval waiting' },
      { type: 'blocked', priority: 'high', title: 'Blocked task' },
    ] }, { withLocation: true });

    fireEvent.click(screen.getByRole('link', { name: '+1 more action available' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/cos/dashboard');
  });

  it('gives the primary CTA and expanded inline actions coarse-pointer touch targets', () => {
    const { container, rerender } = renderBanner({
      insights: [{ type: 'approval', priority: 'high', icon: 'AlertCircle', title: '1 approval waiting', action: { label: 'Review', route: '/cos/tasks' } }],
    });
    expect(screen.getByRole('button', { name: 'Review' }).className)
      .toContain('pointer-coarse:min-h-11 pointer-coarse:px-3');

    rerender(
      <MemoryRouter>
        <ActionableInsightsBanner insights={[{
          type: 'blocked', priority: 'high', icon: 'AlertTriangle', title: '1 blocked task', action: {},
          tasks: [{ id: 't1', description: 'stuck task', taskType: 'user' }],
        }]} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('View Tasks'));
    expect(screen.getByRole('button', { name: 'Unblock' }).className)
      .toContain('pointer-coarse:min-h-11 pointer-coarse:px-3');

    rerender(
      <MemoryRouter>
        <ActionableInsightsBanner insights={[leftoverInsight([
          { appId: 'app-acme', appName: 'Acme', leftoverCount: 4, states: { NEEDS_PR: 4 }, branches: [], lastUserReconcileAt: null },
          { appId: 'app-beta', appName: 'Beta', leftoverCount: 1, states: { WIP: 1 }, branches: [], lastUserReconcileAt: null },
        ])]} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByText('View 2 Apps'));
    expect(within(screen.getByText('Acme').closest('div')).getByRole('button', { name: /Run Now/ }).className)
      .toContain('pointer-coarse:min-h-11 pointer-coarse:px-3');
    expect(container).toBeTruthy();
  });

  it('navigates to a URL-backed insight route', () => {
    renderBanner({
      insights: [{
        type: 'leftover-branches', priority: 'medium', icon: 'AlertTriangle', title: '1 leftover branch on Acme',
        action: { label: 'Run Now', route: '/cos/schedule?task=branch-reconcile' },
      }],
    }, { withLocation: true });

    fireEvent.click(screen.getByRole('button', { name: 'Run Now' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/cos/schedule?task=branch-reconcile');
  });

  it('renders unavailable health as an observation failure with a Health retry link', () => {
    renderBanner({ insights: [{
      type: 'health-unavailable', priority: 'high', icon: 'AlertTriangle', title: 'CoS health unavailable',
      description: 'Could not observe system health.', action: { label: 'Check Health', route: '/system-resources/overview' },
    }] }, { withLocation: true });
    expect(screen.getByText('Observation failed')).toBeInTheDocument();
    expect(screen.queryByText('Data-backed')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check Health' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/system-resources/overview');
  });

  it('hides insights the user dismisses', () => {
    renderBanner({
      insights: [
        { type: 'approval', priority: 'high', icon: 'AlertCircle', title: '3 approvals waiting', action: { label: 'Review', route: '/cos/tasks' } },
      ],
    });
    fireEvent.click(screen.getByTitle('Dismiss'));
    expect(screen.queryByText('3 approvals waiting')).not.toBeInTheDocument();
  });

  it('approves the surfaced task directly from the banner', async () => {
    api.approveCosTask.mockResolvedValue({ id: 'a1' });
    const onRefresh = vi.fn();
    renderBanner({
      insights: [{
        type: 'approval', priority: 'high', icon: 'AlertCircle', title: '1 approval waiting',
        action: { label: 'Approve' }, tasks: [{ id: 'a1', description: 'Investigate a failure' }],
      }],
      onRefresh,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.approveCosTask).toHaveBeenCalledWith('a1', { silent: true }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('unblocks a task and calls onRefresh + onTaskUnblocked up (no self-poll)', async () => {
    const { promise, resolve } = Promise.withResolvers();
    api.updateCosTask.mockReturnValueOnce(promise);
    const onRefresh = vi.fn();
    const onTaskUnblocked = vi.fn();
    renderBanner({
      insights: [
        {
          type: 'blocked', priority: 'warning', icon: 'AlertTriangle', title: '1 blocked task',
          action: {}, tasks: [{ id: 't1', description: 'stuck task', taskType: 'user' }],
        },
      ],
      onRefresh,
      onTaskUnblocked,
    });
    const toggle = screen.getByRole('button', { name: 'View Tasks' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByText('Unblock'));

    const unblocking = screen.getByRole('button', { name: 'Unblocking…' });
    expect(unblocking).toBeDisabled();
    fireEvent.click(unblocking);
    expect(api.updateCosTask).toHaveBeenCalledTimes(1);
    resolve({ id: 't1' });

    await waitFor(() =>
      expect(api.updateCosTask).toHaveBeenCalledWith('t1', { status: 'pending', type: 'user' }, { silent: true }),
    );
    // The parent refetch (fetchData re-pulls insights) is how the unblocked task
    // drops out of the banner — the banner no longer owns a refetch.
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(onTaskUnblocked).toHaveBeenCalledWith('t1');
  });
  // The card used to report a bare total and send "Run Now" to the schedule page,
  // which left the operator to guess WHICH app was holding the branches. These
  // pin the per-app breakdown and the per-app trigger that replaced that guess.
  const leftoverInsight = (apps) => ({
    type: 'leftover-branches', priority: 'medium', icon: 'AlertTriangle',
    title: `${apps.reduce((n, a) => n + a.leftoverCount, 0)} leftover branches across ${apps.length} apps, agents idle. Run branch-reconcile?`,
    action: { label: 'Run Now', route: '/cos/schedule?task=branch-reconcile' },
    apps,
    count: apps.reduce((n, a) => n + a.leftoverCount, 0),
  });

  it('expands leftover branches into per-app rows and reconciles one named app', async () => {
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true, request: { id: 'r1' } });
    renderBanner({
      insights: [leftoverInsight([
        { appId: 'app-acme', appName: 'Acme', leftoverCount: 4, states: { NEEDS_PR: 3, MERGED: 1 }, branches: ['claim/one'], lastUserReconcileAt: null },
        { appId: 'app-beta', appName: 'Beta', leftoverCount: 2, states: { WIP: 2 }, branches: [], lastUserReconcileAt: null },
      ])],
    });

    fireEvent.click(screen.getByText('View 2 Apps'));
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText('4 branches · 3 NEEDS_PR · 1 MERGED')).toBeInTheDocument();

    // Scope the click to Beta's row — an index into a text-matched list would
    // silently assert against the wrong app.
    const betaRow = screen.getByText('Beta').closest('div');
    fireEvent.click(within(betaRow).getByRole('button', { name: /Run Now/ }));
    await waitFor(() =>
      expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('branch-reconcile', 'app-beta', { silent: true }),
    );
    // The card outlives the request (the insight only clears once reconcile
    // actually runs), so the sent request has to stay visible or the operator
    // queues the same app again on every glance.
    await waitFor(() => expect(within(betaRow).getByRole('button', { name: 'Queued' })).toBeDisabled());
    expect(within(screen.getByText('Acme').closest('div')).getByRole('button', { name: /Run Now/ })).toBeEnabled();
  });

  it('runs branch-reconcile straight from the card when a single app is named', async () => {
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true, request: { id: 'r1' } });
    renderBanner({
      insights: [{
        ...leftoverInsight([
          { appId: 'app-acme', appName: 'Acme', leftoverCount: 4, states: { NEEDS_PR: 4 }, branches: [], lastUserReconcileAt: null },
        ]),
        title: '4 leftover branches on Acme, agents idle. Run branch-reconcile?',
      }],
    }, { withLocation: true });

    fireEvent.click(screen.getByRole('button', { name: /Run Now/ }));
    await waitFor(() =>
      expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('branch-reconcile', 'app-acme', { silent: true }),
    );
    // It runs the task rather than navigating away to a page that would not say
    // which app to pick.
    expect(screen.getByTestId('location')).toHaveTextContent('/');
    expect(screen.getByTestId('location')).not.toHaveTextContent('/cos/schedule');
  });
});

describe('low disk space', () => {
  it('clears every recommended cache with one click, then refreshes', async () => {
    systemApi.recoverSpace.mockResolvedValue({ recovery: { results: [{ id: 'cache:uv', label: 'uv package cache', status: 'cleared' }], freeBytesBefore: 1, freeBytesAfter: 2 } });
    const onRefresh = vi.fn();
    renderBanner({ onRefresh, insights: [{
      type: 'space-recovery', priority: 'critical', icon: 'HardDrive', title: 'Low disk space: 2.0 GB free', description: 'Clears uv package cache.',
      action: { label: 'Review storage', route: '/system-resources/storage' }, recovery: { ids: ['cache:uv'], estimatedBytes: 5 * 1024 ** 3 },
    }] });
    expect(screen.getByRole('button', { name: 'Review storage' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Recover 5/ }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(systemApi.recoverSpace).toHaveBeenCalledExactlyOnceWith(['cache:uv'], { silent: true });
  });
});
