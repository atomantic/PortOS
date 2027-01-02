import {
  api,
  toast,
  socketStub,
  ChiefOfStaff,
  config,
  withFakeTimers,
  renderPageAt,
  waitForPageShell,
  renderSettled,
  renderSettledAt,
  renderSettledConfigTab,
  installChiefOfStaffHooks,
} from './ChiefOfStaff.test.fixture.jsx';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from '../lib/router/index.js';
import { openGroupedTab, readGroupedTabs } from '../test/groupedTabs.js';

installChiefOfStaffHooks();

const { LAZY_AVATARS, INLINE_RENDERED_AVATAR_STYLES } = await import('../components/cos/CosAgentPanel');

const { AVATAR_STYLE_IDS } = await import('../../../server/lib/avatarStyles.js');

const renderSettledEmptyAgentsTab = async () => {
  // The shell can settle before React.lazy mounts AgentsTab. Mount its resolved
  // module inside act, then await all three independent reads and their React
  // commits rather than guessing how many empty microtask flushes they need.
  await act(async () => { await import('../components/cos/tabs/AgentsTab'); });
  const result = await renderSettledAt('agents');
  const mountReads = [api.getCosLearningDurations, api.getCosCompletedAgents];
  await waitFor(() => {
    for (const read of mountReads) expect(read).toHaveBeenCalled();
  });
  await act(async () => {
    await Promise.all(mountReads.flatMap(read => read.mock.results.map(result => result.value)));
  });
  expect(screen.getByText('No active agents. Start Chief of Staff and add tasks to see agents working.')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: /Completed Agents/ })).toBeNull();
  return result;
};

// #4144 — `/cos` is an `isFullWidth` route, so its `<main>` is a bare
// `relative overflow-hidden`. The old centered `h-64` BrailleSpinner reserved
// none of the loaded two-pane shell, and the whole page jumped into place on
// first paint. jsdom does no layout, so the guard pins the structure that
// reserves those dimensions: the busy region IS the two-pane grid.
describe('ChiefOfStaff loading skeleton', () => {
  it('reserves the two-pane shell instead of a centered spinner while loading', async () => {
    // Hold the first fetch open so the loading branch is what renders.
    api.getCosStatus.mockReturnValue(new Promise(() => {}));
    const { container } = renderPageAt('config');

    const busy = await screen.findByRole('status');
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy).toHaveAttribute('aria-label', 'Loading Chief of Staff');
    expect(busy.className).toContain('cos-wide:grid-cols-[320px_1fr]');
    expect(busy.className).toContain('h-full');
    expect(busy.lastElementChild).toHaveClass('p-3', 'lg:p-4');
    // The old spinner shell — a fixed 16rem box centering its child.
    expect(container.querySelector('.h-64')).toBeNull();
  });

  it('keeps the same grouped navigation DOM node mounted across loading to loaded', async () => {
    let resolveStatus;
    api.getCosStatus.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
    renderPageAt('dashboard');

    const navDuringLoading = await screen.findByRole('navigation', { name: 'Chief of Staff sections' });
    expect(screen.getByRole('status', { name: 'Loading Chief of Staff' })).toBeInTheDocument();

    await act(async () => {
      resolveStatus({ running: false, config, stats: {} });
    });
    await waitForPageShell();

    const navAfterLoading = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    expect(navAfterLoading).toBe(navDuringLoading);
    expect(navDuringLoading.isConnected).toBe(true);
  });

  it('shows the queue before the slow ancillary reads settle', async () => {
    let insightsReleased = false;
    let resolveInsights;
    const insightsPromise = new Promise((resolve) => { resolveInsights = resolve; });
    api.getCosTasks.mockResolvedValue({
      user: { tasks: [{ id: 'task-1', description: 'Example queued task', status: 'pending', metadata: {} }] },
      cos: { tasks: [] },
    });
    api.getCosActionableInsights.mockReturnValue(insightsPromise);

    // Start the real lazy module before the page mounts. A contended worker can
    // spend the whole async assertion budget transforming TasksTab (which pulls
    // in the task editor and drag/drop stack); warming only this module keeps
    // this regression focused on core queue scheduling. The navigation tests
    // below still exercise selecting lazy tab content through the page.
    const tasksTabReady = import('../components/cos/tabs/TasksTab');
    renderPageAt('tasks');

    try {
      await waitFor(() => expect(api.getCosActionableInsights).toHaveBeenCalled());
      // The shell boundary proves queue rendering did not wait for the held
      // insights read. Await the lazy module separately before spending the
      // query budget on the component's own local task-state effect.
      await waitForPageShell();
      await act(async () => {
        await tasksTabReady;
      });
      expect(await screen.findByRole('heading', { name: 'Task queue' })).toBeInTheDocument();
      expect(await screen.findByText('Example queued task')).toBeInTheDocument();
      expect(insightsReleased).toBe(false);
    } finally {
      // Do not strand the intentionally unresolved ancillary read if a boundary
      // assertion fails; React must be able to settle before test cleanup.
      if (!insightsReleased) {
        await act(async () => {
          insightsReleased = true;
          resolveInsights({ insights: [] });
        });
      }
    }
  });
});

// CoS has eight primary tabs, so it is past the compact threshold on
// a phone. It collapses to TabPills' ICON ROW — the same buttons, labels kept
// for assistive tech — rather than the `<select>` #7283 briefly made universal.
// The scroll chevrons that used to be hand-rolled here now live in TabPills.
describe('ChiefOfStaff Schedule app targets', () => {
  it('blocks an app task in both the card and drawer until a retry loads a selectable target', async () => {
    let rejectApps;
    let resolveRetry;
    api.getApps
      .mockReturnValueOnce(new Promise((_, reject) => { rejectApps = reject; }))
      .mockReturnValueOnce(new Promise(resolve => { resolveRetry = resolve; }));
    api.getCosSchedule.mockResolvedValue({
      improvementEnabled: true,
      tasks: {
        review: { type: 'on-demand', enabled: true, displayName: 'Example Review' },
        'universe-bible-describe': { type: 'on-demand', enabled: true, displayName: 'Bible descriptions', programmatic: true },
      },
    });
    api.triggerCosOnDemandTask.mockResolvedValue({ success: true });

    await act(async () => { renderPageAt('schedule'); });
    await waitForPageShell();
    const loading = await screen.findByRole('button', { name: 'Loading apps…' });
    expect(loading).toBeDisabled();
    expect(loading).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(loading);
    expect(api.triggerCosOnDemandTask).not.toHaveBeenCalled();

    // The unrelated task still works while the app list is pending.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run Now' })));
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledWith('universe-bible-describe', null, { silent: true });

    await act(async () => fireEvent.click(screen.getByText('Example Review')));
    const drawer = await screen.findByRole('dialog');
    await act(async () => fireEvent.click(within(drawer).getByRole('button', { name: 'Open schedule controls' })));
    expect(within(drawer).getByRole('button', { name: 'Loading apps…' })).toBeDisabled();
    await act(async () => rejectApps(new Error('Example registry failure')));
    expect(within(drawer).getByRole('button', { name: 'Apps unavailable' })).toBeDisabled();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Apps unavailable' }));
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Close/i }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(await screen.findByRole('button', { name: 'Loading apps…' })).toBeDisabled();
    await act(async () => resolveRetry([{ id: 'real-app', name: 'Example Repo' }]));
    fireEvent.click(await screen.findByRole('button', { name: 'Run on App' }));
    const app = await screen.findByRole('button', { name: 'Example Repo' });
    await act(async () => fireEvent.click(app));
    expect(api.triggerCosOnDemandTask).toHaveBeenCalledTimes(2);
    expect(api.triggerCosOnDemandTask).toHaveBeenLastCalledWith('review', 'real-app', { silent: true });
  });
});

describe('ChiefOfStaff grouped tab navigation', () => {
  it('shows the active group in the row, the others as menus, and a grouped select on phones', async () => {
    await renderSettledAt('tasks');

    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    const navQueries = within(nav);
    expect(navQueries.queryByRole('tablist')).toBeNull();
    expect(readGroupedTabs(nav).map(([name]) => name)).toEqual(['Operations', 'Diagnostics', 'Planning', 'Intelligence']);
    const tasksLink = navQueries.getByRole('link', { name: 'Tasks', current: 'page' });
    expect(tasksLink).toHaveAttribute('href', '/cos/tasks');
    expect(navQueries.getAllByRole('link', { current: 'page' })).toEqual([tasksLink]);
    expect(tasksLink.closest('[role="group"]')).toHaveAccessibleName('Operations');
    const select = screen.getByRole('combobox', { name: 'Chief of Staff sections' });
    expect(select).toHaveClass('min-h-[44px]');
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'Operations', 'Diagnostics', 'Planning', 'Intelligence',
    ]);
    expect(select).toHaveValue('tasks');
  });

  it.each(['tasks', 'config'])('shows every available section while visiting %s', async (page) => {
    api.getInstanceFeatures.mockResolvedValue({ features: [] });
    await (page === 'config' ? renderSettledConfigTab() : renderSettledAt(page));

    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    expect(readGroupedTabs(nav)).toEqual([
      ['Operations', ['Dashboard', 'Tasks', 'Agents', 'System Tasks']],
      ['Diagnostics', ['Runs', 'Run Events', 'Config']],
      ['Planning', ['Schedule', 'Timeline']],
      ['Intelligence', ['Learning', 'Memory', 'Mind']],
    ]);
  });

  it.each([
    ['System Tasks', 'jobs'],
    ['Timeline', 'schedule/timeline'],
    ['Run Events', 'runs/events'],
  ])('navigates straight to %s and marks its link current', async (label, path) => {
    function CurrentPath() {
      const { pathname } = useLocation();
      return <div data-testid="cos-route-path">{pathname}</div>;
    }
    const { container } = await renderSettled(
      <MemoryRouter initialEntries={['/cos/tasks']}>
        <CurrentPath />
        <Routes><Route path="/cos/:tab/:agentId?" element={<ChiefOfStaff />} /></Routes>
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    const tab = openGroupedTab(nav, label);
    await act(async () => fireEvent.click(tab));
    expect(screen.getByTestId('cos-route-path')).toHaveTextContent(`/cos/${path}`);
    expect(within(nav).getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
    const content = container.querySelector('.overflow-y-auto.overflow-x-hidden');
    if (label === 'System Tasks') {
      expect(await within(content).findByRole('heading', { name: 'System Tasks' })).toBeInTheDocument();
      expect(api.getApps).toHaveBeenCalled();
      expect(api.getProviders).toHaveBeenCalled();
    }
    if (label === 'Timeline') {
      expect(await within(content).findByText(/Timeline/)).toBeInTheDocument();
      await waitFor(() => expect(api.getCosWorkflow).toHaveBeenCalled());
      expect(api.getCosWorkflow.mock.results.some(result => result.value)).toBe(true);
    }
  });

  it.each([false, true])('settles lazy child reads after navigation with %s destination preloaded', async (preloadDestination) => {
    if (preloadDestination) {
      await Promise.all([
        import('../components/cos/tabs/JobsTab'),
        import('../components/cos/tabs/WorkflowTab'),
      ]);
    }
    function CurrentPath() {
      const { pathname } = useLocation();
      return <div data-testid="cos-route-path">{pathname}</div>;
    }
    const { container } = await renderSettled(
      <MemoryRouter initialEntries={['/cos/tasks']}>
        <CurrentPath />
        <Routes><Route path="/cos/:tab/:agentId?" element={<ChiefOfStaff />} /></Routes>
      </MemoryRouter>,
    );
    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    const content = container.querySelector('.overflow-y-auto.overflow-x-hidden');
    for (const [label, path, marker] of [
      ['System Tasks', 'jobs', 'System Tasks'],
      ['Timeline', 'schedule/timeline', 'Timeline'],
    ]) {
      const tab = openGroupedTab(nav, label);
      await act(async () => fireEvent.click(tab));
      expect(within(nav).getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByTestId('cos-route-path')).toHaveTextContent(`/cos/${path}`);
      await within(content).findByText(new RegExp(marker));
    }
    expect(api.getApps).toHaveBeenCalled();
    expect(api.getProviders).toHaveBeenCalled();
    await waitFor(() => expect(api.getCosWorkflow).toHaveBeenCalled());
  });

  it('navigates to the tab route when a section link or mobile select is used', async () => {
    await renderSettledAt('tasks');

    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    fireEvent.click(within(nav).getByRole('link', { name: 'Agents' }));
    expect(await within(nav).findByRole('link', { name: 'Agents', current: 'page' })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Chief of Staff sections' }), { target: { value: 'tasks' } });
    expect(await within(nav).findByRole('link', { name: 'Tasks', current: 'page' })).toBeInTheDocument();
  });
});

// #15237 — on a landscape phone the stacked agent panel consumed the whole
// viewport height, so every tab but Tasks showed no content until the chevron
// was found. A short viewport now starts collapsed, tracks rotation, and never
// overrides an explicit toggle.
describe('ChiefOfStaff agent panel on a short viewport (#15237)', () => {
  const stubViewport = (short) => {
    const listeners = new Set();
    const media = {
      get matches() { return short.value; },
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
    };
    vi.stubGlobal('matchMedia', vi.fn((query) => (query === '(max-height: 500px)'
      ? media
      : { matches: false, addEventListener: () => {}, removeEventListener: () => {} })));
    return () => {
      // A change fired before the page subscribes would be silently lost.
      expect(listeners.size).toBeGreaterThan(0);
      act(() => { listeners.forEach((fn) => fn()); });
    };
  };
  const panelToggle = () => document.querySelector('button[aria-controls="cos-agent-panel"]');

  afterEach(() => vi.unstubAllGlobals());

  it('starts collapsed in landscape and stays expanded in portrait', async () => {
    stubViewport({ value: true });
    const { unmount } = await renderSettledEmptyAgentsTab();
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'false');
    unmount();

    stubViewport({ value: false });
    await renderSettledEmptyAgentsTab();
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('collapses on rotation until the user toggles the panel', async () => {
    const short = { value: false };
    const notify = stubViewport(short);
    await renderSettledEmptyAgentsTab();
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'true');

    short.value = true;
    notify();
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(panelToggle());
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'true');
    short.value = false;
    notify();
    short.value = true;
    notify();
    expect(panelToggle()).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('ChiefOfStaff mind tab layout', () => {
  it('fills leftover desktop height so the chat can use the viewport', async () => {
    const { container } = await renderSettledAt('mind');
    const content = container.querySelector('.overflow-y-auto.overflow-x-hidden');
    expect(content.className).toContain('flex-col');
    const panel = content.lastElementChild;
    expect(panel.className).toContain('cos-wide:flex-1');
    expect(panel.className).toContain('min-h-0');
  });
});

describe('ChiefOfStaff config mount readiness (#11548)', () => {
  it('commits the lazy configuration controls before the settled mount returns', async () => {
    await renderSettledConfigTab();

    // Synchronous on purpose: another findBy here would hide an incomplete
    // mount by spending the control query's budget on the Suspense retry.
    expect(screen.getByRole('heading', { name: 'Chief of Staff settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Force Evaluate/i })).toBeEnabled();
  });

  it('requires a confirmed config before editing and retains it when a refresh fails', async () => {
    api.getCosStatus.mockResolvedValue({
      running: false,
      config: {
        ...config,
        domainAutonomy: { cos: 'dry-run' },
        domainBudgets: { cos: { maxActionsPerDay: 7, maxMinutesPerDay: 15 } },
        safetyKindApproval: { enabled: true, alwaysApproveKinds: ['content'] },
      },
    }).mockRejectedValueOnce(new Error('Unavailable'));

    await renderSettledConfigTab();
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Could not load Chief of Staff status.');
    expect(screen.queryByRole('heading', { name: 'Chief of Staff settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^Media publication/ })).not.toBeInTheDocument();
    expect(api.updateCosConfig).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(within(error).getByRole('button', { name: 'Retry Chief of Staff status' }));
    });

    const expectConfirmedValues = () => {
      const mode = screen.getByRole('group', { name: 'Chief of Staff auto-run mode' });
      expect(within(mode).getByRole('button', { name: 'Dry-run' })).toHaveAttribute('aria-pressed', 'true');
      const domain = within(mode.closest('article'));
      expect(domain.getByRole('spinbutton', { name: 'Actions/day' })).toHaveValue(7);
      expect(domain.getByRole('spinbutton', { name: 'Minutes/day' })).toHaveValue(15);
      expect(screen.getByRole('checkbox', { name: /^Public posts/ })).toBeChecked();
      for (const name of [/^Outbound messages/, /^Media publication/, /^Federation/, /^External PR/]) {
        expect(screen.getByRole('checkbox', { name })).not.toBeChecked();
      }
    };
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expectConfirmedValues();

    api.getCosStatus.mockRejectedValueOnce(new Error('Unavailable'));
    await act(async () => { socketStub.receive('cos:config:changed'); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load Chief of Staff status.');
    expectConfirmedValues();
    expect(api.updateCosConfig).not.toHaveBeenCalled();
  });
});

describe('ChiefOfStaff handleForceEvaluate', () => {
  it('does not toast success or advance the status message when the evaluate is refused', async () => {
    const refusal = 'Chief of Staff is stopped. Start it to run tasks.';
    api.forceCosEvaluate.mockRejectedValue(new Error(refusal));
    await renderSettledConfigTab();

    const button = await screen.findByRole('button', { name: /Force Evaluate/i });
    fireEvent.click(button);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(refusal));
    expect(toast.success).not.toHaveBeenCalled();
    // State contract: a failed evaluate must NOT switch the status bubble to the
    // "Evaluating tasks..." (thinking) message — it stays on the idle message.
    expect(screen.queryAllByText('Evaluating tasks...')).toHaveLength(0);
    // Generic idle text renders as the avatar pill, which carries it as its title.
    expect(screen.queryAllByTitle('Idle - waiting for tasks...').length).toBeGreaterThan(0);
  });

  it('says what a paused pass covered and leaves the status message alone', async () => {
    const message = 'Chief of Staff is paused. Only Run Now requests were checked.';
    api.forceCosEvaluate.mockResolvedValue({ success: true, paused: true, message });
    await renderSettledConfigTab();

    fireEvent.click(await screen.findByRole('button', { name: /Force Evaluate/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(message));
    expect(screen.queryAllByText('Evaluating tasks...')).toHaveLength(0);
  });

  it('toasts success and advances the status message after the evaluate resolves', async () => {
    api.forceCosEvaluate.mockResolvedValue({ success: true, paused: false, message: 'Evaluation triggered' });
    await renderSettledConfigTab();

    const button = await screen.findByRole('button', { name: /Force Evaluate/i });
    fireEvent.click(button);

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Evaluation triggered'));
    expect(toast.error).not.toHaveBeenCalled();
    // State contract: success advances the status bubble to the evaluating message.
    await waitFor(() => expect(screen.queryAllByText('Evaluating tasks...').length).toBeGreaterThan(0));
    // Must pass { silent: true } so the custom catch is the only error toast.
    expect(api.forceCosEvaluate).toHaveBeenCalledWith({ silent: true });
  });
});

describe('ChiefOfStaff daemon pause controls', () => {
  it('pauses new CoS scheduling through the persistent pause API', async () => {
    api.getCosStatus.mockResolvedValue({ running: true, paused: false, config, stats: {} });
    await renderSettledConfigTab();

    fireEvent.click((await screen.findAllByRole('button', { name: /pause chief of staff scheduling/i }))[0]);

    await waitFor(() => expect(api.pauseCos).toHaveBeenCalledWith(
      'Paused from Chief of Staff controls',
      { silent: true },
    ));
    expect(toast.success).toHaveBeenCalledWith('Chief of Staff paused');
  });

  it('resumes task dispatch only from an explicit Resume action', async () => {
    api.getCosStatus.mockResolvedValue({
      running: true,
      paused: true,
      pauseReason: 'Supervised maintenance',
      config,
      stats: {},
    });
    await renderSettledConfigTab();

    expect((await screen.findAllByText('Paused')).length).toBeGreaterThan(0);

    fireEvent.click((await screen.findAllByRole('button', { name: /resume chief of staff scheduling/i }))[0]);

    await waitFor(() => expect(api.resumeCos).toHaveBeenCalledWith({ silent: true }));
    expect(toast.success).toHaveBeenCalledWith('Chief of Staff resumed');
  });

  it('uses a smaller font for the resume button so it fits inside the compact card box', async () => {
    api.getCosStatus.mockResolvedValue({
      running: true,
      paused: true,
      pauseReason: 'Supervised maintenance',
      config,
      stats: {},
    });
    await renderSettledConfigTab();

    const resumeButtons = await screen.findAllByRole('button', { name: /resume chief of staff scheduling/i });
    expect(resumeButtons[0].querySelector('.text-xs')).toHaveTextContent('Resume');
    expect(resumeButtons[0].querySelector('.text-sm')).toBeNull();
  });
});

describe('Rigged avatar style', () => {
  it('renders a rigged record on the mini-character stage with its coverage', async () => {
    api.getCosStatus.mockResolvedValue({
      running: true,
      config: { ...config, avatarStyle: 'rigged-image3d-1' },
      stats: {},
    });
    api.getRiggedAvatars.mockResolvedValue({
      records: [{
        id: 'image3d-1',
        name: 'Example Dancer',
        variant: 'rigged-image3d-1',
        clip: 'Dance',
        coverage: { coveredStates: ['ideating'], missingStates: ['coding'], complete: false },
      }],
    });
    await renderSettledAt('tasks');

    // The stage can render before the rigged avatar catalog loads.
    await waitFor(() => {
      const avatar = screen.getByTestId('rigged-avatar');
      expect(avatar).toHaveAttribute('data-variant', 'rigged-image3d-1');
      expect(avatar).toHaveAttribute('data-covered', 'ideating');
    });
  });

  it('still renders the stage when the rigged record is gone', async () => {
    api.getCosStatus.mockResolvedValue({
      running: true,
      config: { ...config, avatarStyle: 'rigged-image3d-gone' },
      stats: {},
    });
    api.getRiggedAvatars.mockResolvedValue({ records: [] });
    await renderSettledAt('tasks');

    // No coverage to hand over (null), but the variant URL still probes —
    // a deleted record shows the stage's missing-model hint, not a crash.
    const avatar = await screen.findByTestId('rigged-avatar');
    expect(avatar).toHaveAttribute('data-variant', 'rigged-image3d-gone');
    expect(avatar).toHaveAttribute('data-covered', '');
  });
});

it('compacts the mobile persona on entering Tasks until the user chooses its size', async () => {
  await renderSettledAt('agents');
  const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
  const toggle = () => document.querySelector('button[aria-controls="cos-agent-panel"]');
  expect(toggle()).toHaveAttribute('aria-expanded', 'true');
  await act(async () => { fireEvent.click(within(nav).getByRole('link', { name: 'Tasks', exact: true })); });
  await waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'false'));
  fireEvent.click(toggle());
  await act(async () => { fireEvent.click(within(nav).getByRole('link', { name: 'Agents', exact: true })); });
  await act(async () => { fireEvent.click(within(nav).getByRole('link', { name: 'Tasks', exact: true })); });
  expect(toggle()).toHaveAttribute('aria-expanded', 'true');
});

it('preserves focus after a keyboard toggle and saves the persona collapse preference', async () => {
  const user = userEvent.setup();
  localStorage.setItem('cos-panel-collapsed', 'true');
  await renderSettledAt('tasks');
  const expand = screen.getByRole('button', { name: 'Expand Chief of Staff panel' });
  expect(expand).not.toHaveFocus();
  expand.focus();
  await user.keyboard('{Enter}');
  expect(localStorage.getItem('cos-panel-collapsed')).toBe('false');
  const collapse = screen.getByRole('button', { name: 'Collapse Chief of Staff panel' });
  expect(collapse).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(localStorage.getItem('cos-panel-collapsed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Expand Chief of Staff panel' })).toHaveFocus();
  localStorage.removeItem('cos-panel-collapsed');
});

describe('ChiefOfStaff narrow-viewport compact panel with desktop rail collapsed', () => {
  it.each(['agents', 'tasks', 'config'])('preserves avatar-free compact layout and controls on /cos/%s when cos-panel-collapsed is true without mutating localStorage', async (tab) => {
    localStorage.setItem('cos-panel-collapsed', 'true');
    api.getCosStatus.mockResolvedValue({ running: false, paused: false, config, stats: {} });
    await (tab === 'config' ? renderSettledConfigTab() : renderSettledAt(tab));

    const toggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    const restore = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    expect(toggle.contains(restore)).toBe(false);

    // No avatar stage initializes while the desktop rail is collapsed.
    expect(screen.queryByTestId('rigged-avatar')).toBeNull();

    // Tasks starts collapsed on mobile yet still exposes Start and Restore immediately in the compact header.
    if (tab === 'tasks') {
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(document.getElementById('cos-agent-panel')).toBeNull();
      expect(screen.getByRole('group', { name: 'Chief of Staff controls' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start Chief of Staff agent' })).toBeInTheDocument();
      fireEvent.click(toggle);
    }

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById('cos-agent-panel');
    expect(panel).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: 'Chief of Staff controls' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Start Chief of Staff agent' })).toBeInTheDocument();
    // Four-stat compact grid without Learning card.
    expect(within(panel).getByRole('group', { name: /^Active:/ })).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: /^Pending:/ })).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: /^Done:/ })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /^Learning:/ })).toBeNull();

    // Toggling the mobile header chevron collapses and re-expands without mutating cos-panel-collapsed.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('true');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('true');

    // Desktop expand bar remains available at cos-wide.
    const expandBar = screen.getByRole('button', { name: 'Expand Chief of Staff panel' }).parentElement;
    expect(expandBar).toHaveClass('hidden', 'cos-wide:flex');
    localStorage.removeItem('cos-panel-collapsed');
  });

  it('triggers Start, Pause, Resume, Stop, disables during pending action, and supports Restore from initially collapsed Tasks', async () => {
    const user = userEvent.setup();
    localStorage.setItem('cos-panel-collapsed', 'true');
    api.getCosStatus.mockResolvedValue({ running: false, paused: false, config, stats: {} });
    await renderSettledAt('tasks');

    const toggle = () => screen.getByRole('button', { name: /^Chief of Staff\b/i });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(within(toggle()).getByText('Stopped')).toBeInTheDocument();

    // Start directly from collapsed header and verify pendingAction disables controls while in flight.
    let resolveStart;
    api.startCos.mockImplementationOnce(() => new Promise((resolve) => { resolveStart = resolve; }));
    api.getCosStatus.mockResolvedValue({ running: true, paused: false, config, stats: {} });
    const startBtn = screen.getByRole('button', { name: 'Start Chief of Staff agent' });
    fireEvent.click(startBtn);
    expect(startBtn).toBeDisabled();
    await act(async () => { resolveStart({ success: true }); });
    await waitFor(() => expect(api.startCos).toHaveBeenCalledWith({ silent: true }));
    await waitFor(() => expect(within(toggle()).getByText('Running')).toBeInTheDocument());

    // Pause from collapsed header
    api.getCosStatus.mockResolvedValue({ running: true, paused: true, pauseReason: 'Paused from Chief of Staff controls', config, stats: {} });
    fireEvent.click(screen.getByRole('button', { name: 'Pause Chief of Staff scheduling' }));
    await waitFor(() => expect(api.pauseCos).toHaveBeenCalledWith('Paused from Chief of Staff controls', { silent: true }));
    await waitFor(() => expect(within(toggle()).getByText('Paused')).toBeInTheDocument());

    // Expand compact layout, then Resume and Stop from shared CosDaemonControls inside #cos-agent-panel.
    fireEvent.click(toggle());
    const panel = () => within(document.getElementById('cos-agent-panel'));

    api.getCosStatus.mockResolvedValue({ running: true, paused: false, config, stats: {} });
    fireEvent.click(panel().getByRole('button', { name: 'Resume Chief of Staff scheduling' }));
    await waitFor(() => expect(api.resumeCos).toHaveBeenCalledWith({ silent: true }));
    await waitFor(() => expect(within(toggle()).getByText('Running')).toBeInTheDocument());

    api.getCosStatus.mockResolvedValue({ running: false, paused: false, config, stats: {} });
    fireEvent.click(panel().getByRole('button', { name: 'Stop Chief of Staff agent' }));
    await waitFor(() => expect(api.stopCos).toHaveBeenCalledWith({ silent: true }));
    await waitFor(() => expect(within(toggle()).getByText('Stopped')).toBeInTheDocument());
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('true');

    // Keyboard-activating Restore full Chief of Staff panel clears cos-panel-collapsed,
    // mounts FullPanel, and moves focus to the visible mobile toggle instead of the hidden wide Collapse button.
    const restore = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    restore.focus();
    await user.keyboard('{Enter}');
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('false');
    const collapse = screen.getByRole('button', { name: 'Collapse Chief of Staff panel' });
    expect(collapse).toHaveClass('hidden', 'cos-wide:flex');
    expect(collapse).not.toHaveFocus();
    const mobileToggle = toggle();
    expect(mobileToggle).toHaveClass('cos-wide:hidden');
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'true');
    expect(mobileToggle).toHaveFocus();
    localStorage.removeItem('cos-panel-collapsed');
  });

  it('expands initially collapsed Tasks on narrow Restore, focuses the visible mobile toggle, and preserves mobile preference semantics', async () => {
    const user = userEvent.setup();
    localStorage.setItem('cos-panel-collapsed', 'true');
    api.getCosStatus.mockResolvedValue({ running: true, paused: false, config, stats: {} });
    await renderSettledAt('tasks');

    const toggle = () => screen.getByRole('button', { name: /^Chief of Staff\b/i });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('cos-agent-panel')).toBeNull();

    // Activate Restore directly while Tasks is still mobile-collapsed.
    const restore = screen.getByRole('button', { name: 'Restore full Chief of Staff panel' });
    restore.focus();
    await user.keyboard('{Enter}');

    expect(localStorage.getItem('cos-panel-collapsed')).toBe('false');
    // Focus lands on FullPanel's visible mobile toggle, never the hidden cos-wide Collapse button.
    const restoredMobileToggle = toggle();
    const desktopCollapse = screen.getByRole('button', { name: 'Collapse Chief of Staff panel' });
    expect(restoredMobileToggle).toHaveClass('cos-wide:hidden');
    expect(restoredMobileToggle).toHaveAttribute('aria-expanded', 'true');
    expect(restoredMobileToggle).toHaveFocus();
    expect(desktopCollapse).toHaveClass('hidden', 'cos-wide:flex');
    expect(desktopCollapse).not.toHaveFocus();

    // Full panel body is revealed rather than remaining hidden behind mobileCollapsed.
    const panel = document.getElementById('cos-agent-panel');
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveClass('flex');
    expect(panel).not.toHaveClass('hidden');

    // Mobile preference semantics are preserved: since the user did not toggle the mobile
    // disclosure, navigating away and back to Tasks still auto-collapses Tasks.
    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    await act(async () => { fireEvent.click(within(nav).getByRole('link', { name: 'Agents', exact: true })); });
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    await act(async () => { fireEvent.click(within(nav).getByRole('link', { name: 'Tasks', exact: true })); });
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'false'));

    localStorage.removeItem('cos-panel-collapsed');
  });
});

describe('CoS agent panel layout sizing', () => {
  it('constrains panel container width with w-full and min-w-0 for non-canvas avatar styles', async () => {
    api.getCosStatus.mockResolvedValue({
      running: true,
      config: { ...config, avatarStyle: 'svg' },
      stats: { tasksCompleted: 5 },
    });
    await renderSettledAt('tasks');

    const panel = document.getElementById('cos-agent-panel');
    expect(panel).toBeInTheDocument();
    expect(panel?.className).toContain('w-full');
    expect(panel?.className).toContain('max-w-full');
    expect(panel?.className).toContain('min-w-0');

    // Inner container holding the avatar, title, and desktop stats grid
    // must retain cos-wide:w-full and min-w-0 when hasCanvasAvatar is false,
    // preventing child content like EventLog or StatCards from expanding
    // beyond the 320px rail.
    const title = screen.getByRole('heading', { level: 2, name: 'Chief of Staff' });
    const innerContainer = title.parentElement;
    expect(innerContainer?.className).toContain('cos-wide:w-full');
    expect(innerContainer?.className).toContain('min-w-0');
  });
});

// #6253 — every avatar style in the shared registry (`lib/avatarStyles.js`)
// must render through either the lazy-load map or the inline-rendered pair,
// or a style added to the registry alone silently falls through to the
// default `CoSCharacter` render instead of failing loudly.
describe('avatar-style registry coverage', () => {
  it('has a render path for every registry id, and no extra map entries', () => {
    const lazyIds = new Set(Object.keys(LAZY_AVATARS));
    for (const id of AVATAR_STYLE_IDS) {
      expect(
        lazyIds.has(id) || INLINE_RENDERED_AVATAR_STYLES.has(id),
        `avatar style "${id}" is missing from both LAZY_AVATARS and INLINE_RENDERED_AVATAR_STYLES`
      ).toBe(true);
    }
    for (const id of lazyIds) {
      expect(AVATAR_STYLE_IDS, `LAZY_AVATARS has an entry for unknown style "${id}"`).toContain(id);
    }
    for (const id of INLINE_RENDERED_AVATAR_STYLES) {
      expect(AVATAR_STYLE_IDS, `INLINE_RENDERED_AVATAR_STYLES has an entry for unknown style "${id}"`).toContain(id);
    }
  });
});

describe('ChiefOfStaff route-scoped data', () => {
  it.each(['config', 'mind'])('does not fetch task or agent collections on %s, including refresh events', async tab => {
    withFakeTimers();
    await renderSettledAt(tab);
    await act(async () => {
      for (const event of ['apps:changed', 'cos:tasks:changed', 'cos:agent:spawned', 'cos:agent:completed']) {
        socketStub.on.mock.calls.find(([name]) => name === event)?.[1]({});
      }
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(api.getCosTasks).not.toHaveBeenCalled();
    expect(api.getCosAgents).not.toHaveBeenCalled();
    expect(api.getProviders).not.toHaveBeenCalled();
    expect(api.getApps).not.toHaveBeenCalled();
    expect(api.getCosActionableInsights).not.toHaveBeenCalled();
  });

  it('stays idle without polling and invalidates apps/providers independently', async () => {
    withFakeTimers();
    await renderSettledAt('agents');
    await waitFor(() => expect(api.getCosCompletedAgents).toHaveBeenCalledTimes(1));
    const reads = [api.getCosAgents, api.getProviders, api.getApps, api.getCosCompletedAgents];
    const before = reads.map(read => read.mock.calls.length);
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
    expect(reads.map(read => read.mock.calls.length)).toEqual(before);
    const latestHandler = name => socketStub.on.mock.calls.filter(([event]) => event === name).at(-1)[1];
    await act(async () => {
      latestHandler('apps:changed')(); latestHandler('apps:changed')();
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(api.getApps).toHaveBeenCalledTimes(before[2] + 1);
    expect(api.getProviders).toHaveBeenCalledTimes(before[1]);
    expect(api.getCosAgents).toHaveBeenCalledTimes(before[0]);
    await act(async () => {
      latestHandler('providers:changed')();
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(api.getProviders).toHaveBeenCalledTimes(before[1] + 1);
    await act(async () => { socketStub.receive('connect'); });
    expect(api.getCosAgents).toHaveBeenCalledTimes(before[0] + 1);
    expect(api.getCosTasks).not.toHaveBeenCalled();
  });

  it('recovers a config invalidation received during an in-flight initial read', async () => {
    let releaseStatus;
    api.getCosStatus.mockReturnValueOnce(new Promise(resolve => { releaseStatus = resolve; }));
    renderPageAt('config');
    await waitFor(() => expect(api.getCosStatus).toHaveBeenCalledTimes(1));
    api.getCosStatus.mockResolvedValue({ running: true, paused: true, config, stats: {} });
    await act(async () => {
      socketStub.on.mock.calls.find(([event]) => event === 'cos:config:changed')[1]();
      releaseStatus({ running: false, config, stats: {} });
    });
    await waitFor(() => expect(api.getCosStatus).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByRole('button', { name: /Resume Chief of Staff scheduling/i })).length).toBeGreaterThan(0);
  });

  it('loads agents when navigating from another CoS tab without waiting for the poll', async () => {
    await renderSettledAt('mind');
    expect(api.getCosAgents).not.toHaveBeenCalled();
    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    fireEvent.click(openGroupedTab(nav, 'Agents'));
    await waitFor(() => expect(api.getCosAgents).toHaveBeenCalledWith(expect.objectContaining({ active: true })));
    expect(api.getCosTasks).not.toHaveBeenCalled();
  });
});

// #18643 — the page used to key every read on the tab id, so each tab switch
// refetched status, health and learning and tore down and re-registered every
// socket listener. Shell data now loads once per visit and each slice (queue +
// insights, active agents, providers, apps) when it first becomes needed.
describe('ChiefOfStaff tab switches', () => {
  const TABS_TO_VISIT = ['run-events', 'config', 'tasks', 'agents', 'mind'];
  function NavProbe() {
    const navigate = useNavigate();
    return TABS_TO_VISIT.map(id => (
      <button key={id} type="button" onClick={() => navigate(`/cos/${id}`)}>{`go ${id}`}</button>
    ));
  }
  const getSocketHandler = (event) => socketStub.on.mock.calls.find(([evt]) => evt === event)?.[1];
  const queueReads = () => api.getCosTasks.mock.calls.filter(([args]) => args?.view === 'queue').length;
  // The page hook registers all its listeners in one effect; these two events
  // have no other client subscriber, so their counts are that effect's runs.
  const HOOK_ONLY_EVENTS = ['cos:log', 'cos:health:check'];
  const hookRegistrations = (fn) => fn.mock.calls.filter(([event]) => HOOK_ONLY_EVENTS.includes(event)).length;
  const shellReads = () => [api.getCosStatus, api.getCosHealth, api.getCosLearningSummary].map(fn => fn.mock.calls.length);
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  const goTo = async (id) => {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `go ${id}` })); });
    await settle();
  };
  const renderWithProbe = async (tab) => {
    await renderSettled(
      <MemoryRouter initialEntries={[`/cos/${tab}`]}>
        <Routes>
          <Route path="/cos/:tab" element={<><ChiefOfStaff /><NavProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );
    await settle();
  };

  it('reads status, health and learning once and registers listeners once across tabs that need no slice', async () => {
    await renderWithProbe('run-events');
    expect(shellReads()).toEqual([1, 1, 1]);
    const registrations = { on: hookRegistrations(socketStub.on), off: hookRegistrations(socketStub.off) };
    expect(registrations).toEqual({ on: HOOK_ONLY_EVENTS.length, off: 0 });

    await goTo('config');

    expect(shellReads()).toEqual([1, 1, 1]);
    expect(hookRegistrations(socketStub.on)).toBe(registrations.on);
    expect(hookRegistrations(socketStub.off)).toBe(registrations.off);
    expect(api.getCosAgents).not.toHaveBeenCalled();
    expect(queueReads()).toBe(0);
  });

  it('does not refetch anything the Agents tab already holds when moving from Tasks', async () => {
    await renderWithProbe('tasks');
    const before = {
      shell: shellReads(), agents: api.getCosAgents.mock.calls.length, queue: queueReads(),
      insights: api.getCosActionableInsights.mock.calls.length, providers: api.getProviders.mock.calls.length,
      apps: api.getApps.mock.calls.length, on: hookRegistrations(socketStub.on), off: hookRegistrations(socketStub.off),
    };
    expect(before.agents).toBe(1);

    await goTo('agents');

    expect(shellReads()).toEqual(before.shell);
    expect(api.getCosAgents.mock.calls.length).toBe(before.agents);
    expect(queueReads()).toBe(before.queue);
    expect(api.getCosActionableInsights.mock.calls.length).toBe(before.insights);
    expect(api.getProviders.mock.calls.length).toBe(before.providers);
    expect(api.getApps.mock.calls.length).toBe(before.apps);
    expect(hookRegistrations(socketStub.on)).toBe(before.on);
    expect(hookRegistrations(socketStub.off)).toBe(before.off);
  });

  it('reads exactly the queue, agents and insights slices when Tasks is first opened, and no shell data', async () => {
    await renderWithProbe('run-events');
    const shell = shellReads();
    expect(api.getCosAgents).not.toHaveBeenCalled();

    await goTo('tasks');

    expect(queueReads()).toBe(1);
    expect(api.getCosAgents).toHaveBeenCalledTimes(1);
    expect(api.getCosActionableInsights).toHaveBeenCalledTimes(1);
    expect(api.getCosActionableInsights).toHaveBeenCalledWith({ cachedHealth: true, silent: true, signal: expect.any(AbortSignal) });
    expect(api.getProviders).toHaveBeenCalledTimes(1);
    expect(shellReads()).toEqual(shell);
  });

  it('retries a failed provider read on the next tab switch that still needs providers', async () => {
    api.getProviders.mockRejectedValueOnce(new Error('offline'));
    await renderWithProbe('tasks');
    expect(api.getProviders).toHaveBeenCalledTimes(1);

    await goTo('agents');
    expect(api.getProviders).toHaveBeenCalledTimes(2);

    await goTo('tasks');
    expect(api.getProviders).toHaveBeenCalledTimes(2);
  });

  it('retries a failed app read on the next tab switch between app-dependent tabs, and keeps a good snapshot', async () => {
    api.getApps.mockRejectedValueOnce(new Error('offline'));
    await renderWithProbe('tasks');
    expect(api.getApps).toHaveBeenCalledTimes(1);

    await goTo('agents');
    expect(api.getApps).toHaveBeenCalledTimes(2);

    await goTo('tasks');
    await goTo('agents');
    expect(api.getApps).toHaveBeenCalledTimes(2);
  });

  it('retries a failed provider invalidation after an earlier good load', async () => {
    withFakeTimers();
    await renderWithProbe('tasks');
    expect(api.getProviders).toHaveBeenCalledTimes(1);

    api.getProviders.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { getSocketHandler('providers:changed')(); await vi.advanceTimersByTimeAsync(450); });
    expect(api.getProviders).toHaveBeenCalledTimes(2);

    await goTo('agents');
    expect(api.getProviders).toHaveBeenCalledTimes(3);
    await goTo('tasks');
    expect(api.getProviders).toHaveBeenCalledTimes(3);
  });

  it('reads agents again when Agents is re-entered, because events were ignored while it was away', async () => {
    await renderWithProbe('agents');
    expect(api.getCosAgents).toHaveBeenCalledTimes(1);
    await goTo('mind');
    expect(api.getCosAgents).toHaveBeenCalledTimes(1);
    await goTo('agents');
    expect(api.getCosAgents).toHaveBeenCalledTimes(2);
    expect(shellReads()).toEqual([1, 1, 1]);
  });

  it('still refreshes the queue for an event received just before a tab switch', async () => {
    withFakeTimers();
    await renderWithProbe('run-events');
    const shell = shellReads();

    await act(async () => { getSocketHandler('cos:tasks:changed')({ type: 'internal', action: 'updated' }); });
    await goTo('tasks');
    expect(queueReads()).toBe(1);

    // The coalesced refresh survives the switch and reads the slices the page
    // needs when it fires: a second queue read plus the status summary, but
    // neither health nor learning.
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    await settle();
    expect(queueReads()).toBe(2);
    expect(api.getCosStatus.mock.calls.length).toBe(shell[0] + 1);
    expect(api.getCosHealth.mock.calls.length).toBe(shell[1]);
    expect(api.getCosLearningSummary.mock.calls.length).toBe(shell[2]);
  });

  it('drops a slice read that a round trip through another tab has superseded', async () => {
    const task = (description) => ({ user: { tasks: [{ id: 'task-1', description, status: 'pending', metadata: {} }] }, cos: { tasks: [] } });
    let releaseStale;
    await renderWithProbe('run-events');
    api.getCosTasks.mockReturnValueOnce(new Promise(resolve => { releaseStale = () => resolve(task('STALE first activation')); }));
    await goTo('tasks');
    await goTo('run-events');
    api.getCosTasks.mockResolvedValue(task('FRESH second activation'));
    await goTo('tasks');
    expect(await screen.findByText('FRESH second activation')).toBeInTheDocument();

    await act(async () => { releaseStale(); await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(screen.queryByText('STALE first activation')).not.toBeInTheDocument();
    expect(screen.getByText('FRESH second activation')).toBeInTheDocument();
  });

  it('applies an agent update that arrives while a newly opened Agents tab is still reading', async () => {
    await renderWithProbe('config');
    const agent = { id: 'agent-example', taskId: 'task-example', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', metadata: { taskDescription: 'Example active work' } };
    let resolveAgents;
    api.getCosAgents.mockReturnValueOnce(new Promise(resolve => { resolveAgents = resolve; }));
    await goTo('agents');
    await act(async () => {
      getSocketHandler('cos:agent:updated')({ ...agent, status: 'paused' });
      resolveAgents([agent]);
    });
    expect(await screen.findByText('Paused Agents')).toBeInTheDocument();
    expect(screen.queryByText('1 running')).toBeNull();
  });

  it('recovers everything the current tab needs on reconnect, including after a switch', async () => {
    await renderWithProbe('run-events');
    await goTo('tasks');
    const before = { shell: shellReads(), agents: api.getCosAgents.mock.calls.length, queue: queueReads() };

    await act(async () => { socketStub.receive('connect'); });
    await settle();

    expect(shellReads()).toEqual(before.shell.map(count => count + 1));
    expect(api.getCosAgents.mock.calls.length).toBe(before.agents + 1);
    expect(queueReads()).toBe(before.queue + 1);
  });

  it('refreshes the learning summary when an agent completes, without a tab switch', async () => {
    withFakeTimers();
    api.getCosLearningSummary.mockResolvedValue({ overallSuccessRate: 40, totalCompleted: 5, status: 'ok' });
    await renderWithProbe('config');
    expect(api.getCosLearningSummary).toHaveBeenCalledTimes(1);
    expect((await screen.findAllByText('40%')).length).toBeGreaterThan(0);

    api.getCosLearningSummary.mockResolvedValue({ overallSuccessRate: 75, totalCompleted: 6, status: 'ok' });
    await act(async () => {
      getSocketHandler('cos:agent:completed')({ id: 'agent-done', result: { success: true } });
      getSocketHandler('cos:agent:completed')({ id: 'agent-done-too', result: { success: true } });
      await vi.advanceTimersByTimeAsync(450);
    });
    await settle();

    expect(api.getCosLearningSummary).toHaveBeenCalledTimes(2);
    expect((await screen.findAllByText('75%')).length).toBeGreaterThan(0);
    expect(screen.queryByText('40%')).toBeNull();
  });

  it('owns the learning durations: one read, refreshed with the summary on cos:learning:changed, none per tab', async () => {
    withFakeTimers();
    await renderWithProbe('config');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(1);

    await goTo('agents');
    await goTo('tasks');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(1);

    await act(async () => {
      getSocketHandler('cos:learning:changed')({});
      getSocketHandler('cos:learning:changed')({});
      await vi.advanceTimersByTimeAsync(450);
    });
    await settle();
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(2);
    expect(api.getCosLearningDurations).toHaveBeenLastCalledWith({ silent: true });
  });

  it('retries a failed durations read on the next tab that shows estimates, and only then', async () => {
    withFakeTimers();
    api.getCosLearningDurations.mockRejectedValueOnce(new Error('offline'));
    await renderWithProbe('config');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(1);

    await goTo('run-events');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(1);

    api.getCosLearningDurations.mockResolvedValue({ 'example-task': { avgDurationMs: 60000 } });
    await goTo('tasks');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(2);
    await goTo('agents');
    expect(api.getCosLearningDurations).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good learning summary when a completion refresh fails', async () => {
    withFakeTimers();
    api.getCosLearningSummary.mockResolvedValue({ overallSuccessRate: 40, totalCompleted: 5, status: 'ok' });
    await renderWithProbe('config');
    expect((await screen.findAllByText('40%')).length).toBeGreaterThan(0);

    api.getCosLearningSummary.mockRejectedValue(new Error('offline'));
    await act(async () => {
      getSocketHandler('cos:agent:completed')({ id: 'agent-done', result: { success: true } });
      await vi.advanceTimersByTimeAsync(450);
    });
    await settle();

    expect(api.getCosLearningSummary).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('40%').length).toBeGreaterThan(0);
  });
});

describe('ChiefOfStaff dashboard decisions', () => {
  it('puts the call rail where the avatar panel sits, which every other tab keeps', async () => {
    const { unmount } = await renderSettledAt('dashboard');
    expect(await screen.findByRole('complementary', { name: /^Call/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Collapse Chief of Staff panel' })).not.toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Chief of Staff status' })).toBeInTheDocument();
    unmount();

    await renderSettledAt('schedule');
    expect(screen.queryByRole('complementary', { name: /^Call/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Collapse Chief of Staff panel' }).length).toBeGreaterThan(0);
  });

  it('reports a failed insights read as a failure and recovers on retry', async () => {
    api.getCosActionableInsights
      .mockRejectedValueOnce(new Error('insights offline'))
      .mockResolvedValue({ insights: [{ type: 'learning', priority: 'medium', icon: 'AlertTriangle', title: 'Skipped task types', action: { label: 'Review', route: '/cos/learning' } }] });
    await renderSettledAt('dashboard');
    const decisions = await screen.findByRole('region', { name: /^Decisions/ });
    const alert = await within(decisions).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load decisions');
    expect(within(decisions).queryByText('Checking what needs you…')).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await within(decisions).findByText('Skipped task types')).toBeInTheDocument();
    expect(within(decisions).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not fetch rigged avatars on /cos/dashboard and fetches them on /cos/config', async () => {
    const { unmount } = await renderSettledAt('dashboard');
    expect(api.getRiggedAvatars).not.toHaveBeenCalled();
    unmount();

    await renderSettledAt('config');
    await waitFor(() => expect(api.getRiggedAvatars).toHaveBeenCalledTimes(1));
  });

  it('surfaces HTTP 200 degraded rigged avatar responses on /cos/config with Retry while keeping built-ins usable', async () => {
    api.getRiggedAvatars
      .mockResolvedValueOnce({ records: [], degraded: true, reason: 'DATABASE_UNAVAILABLE' })
      .mockResolvedValueOnce({ records: [{ id: 'image3d-1', name: 'Recovered Rig', variant: 'rigged-image3d-1', coverage: { availableClips: ['Idle'], coverageByState: { idle: { covered: true, clip: 'Idle' } }, coveredStates: ['idle'] } }] });
    await renderSettledAt('config');

    const notice = (await screen.findByText(/Custom rigged avatars are temporarily unavailable/)).closest('[role="status"]');
    expect(notice).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Default avatar' });
    expect([...select.options].map((option) => option.text)).toContain('Digital (SVG)');

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.getRiggedAvatars).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/Custom rigged avatars are temporarily unavailable/)).not.toBeInTheDocument());
    expect([...select.options].some((option) => option.text.includes('Recovered Rig'))).toBe(true);
  });

  it('supports desktop collapse/expand on CallRail and keeps a consistent 320px rail width across tabs', async () => {
    localStorage.removeItem('cos-panel-collapsed');
    const { container } = await renderSettledAt('dashboard');
    const shell = container.querySelector('.cos-wide\\:grid');
    expect(shell?.className).toContain('cos-wide:grid-cols-[320px_1fr]');
    expect(shell?.className).not.toContain('24rem');

    const collapseBtn = await screen.findByRole('button', { name: 'Collapse Call rail' });
    fireEvent.click(collapseBtn);
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('true');
    expect(shell?.className).toContain('cos-wide:grid-cols-[0px_1fr]');

    const expandBtn = screen.getByRole('button', { name: 'Expand Call rail' });
    fireEvent.click(expandBtn);
    expect(localStorage.getItem('cos-panel-collapsed')).toBe('false');
    expect(shell?.className).toContain('cos-wide:grid-cols-[320px_1fr]');

    const nav = screen.getByRole('navigation', { name: 'Chief of Staff sections' });
    await act(async () => {
      fireEvent.click(within(nav).getByRole('link', { name: 'Tasks', exact: true }));
    });
    expect(shell?.className).toContain('cos-wide:grid-cols-[320px_1fr]');
    localStorage.removeItem('cos-panel-collapsed');
  });

  it('shows RenderPracticeOffer in a new tab while an agent is running and hides it when idle', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    api.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    api.getPostStats.mockResolvedValue({ completedToday: false });

    try {
      const idleView = await renderSettledAt('dashboard');
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
      idleView.unmount();

      api.getCosAgents.mockResolvedValue([{ id: 'agent-1', status: 'running', taskId: 'task-1', startedAt: '2026-12-26T10:00:00.000Z' }]);
      await renderSettledAt('dashboard');
      const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
      expect(offerLink).toHaveAttribute('target', '_blank');
      expect(offerLink).toHaveAttribute('rel', 'noopener noreferrer');
      expect(api.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows RenderPracticeOffer on non-needsAgents tabs when status.activeAgents > 0 and hides it when idle', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    api.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    api.getPostStats.mockResolvedValue({ completedToday: false });
    api.getCosAgents.mockResolvedValue([]);
    // Load the lazy Runs tab up front so it always mounts, and reads its runs,
    // inside this test rather than only when the chunk happens to win.
    await act(async () => { await import('../components/cos/tabs/RunsTab'); });

    try {
      api.getCosStatus.mockResolvedValue({ running: true, activeAgents: 0, config, stats: {} });
      const idleRuns = await renderSettledAt('runs');
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
      await waitFor(() => expect(api.getRuns).toHaveBeenCalled());
      idleRuns.unmount();

      api.getCosStatus.mockResolvedValue({ running: true, activeAgents: 2, config, stats: {} });
      for (const tabId of ['runs', 'schedule', 'config']) {
        const activeView = await renderSettledAt(tabId);
        const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
        expect(offerLink).toHaveAttribute('target', '_blank');
        expect(offerLink).toHaveAttribute('rel', 'noopener noreferrer');
        activeView.unmount();
      }
      expect(api.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
