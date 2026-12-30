import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentsPage } from './AgentsPage';
import { MemoryRouter } from '../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../components/meatspace/post/RenderPracticeOffer.jsx';

const DEFAULT_ROWS = [
  { pid: 4242, agentName: 'agent', cpu: 1, memory: 2, command: 'node x' },
  { pid: 4243, agentName: 'agent', cpu: 1, memory: 2, command: 'node y' },
];

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
  getPostStats: vi.fn(() => Promise.resolve({ completedToday: true })),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

const mocks = vi.hoisted(() => ({
  killAgent: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  updateData: vi.fn(),
  rows: null,
}));

vi.mock('../services/apiAgents.js', () => ({ getAgents: vi.fn(), killAgent: mocks.killAgent }));
vi.mock('../components/ui/Toast', () => ({ default: mocks.toast }));
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../hooks/useSocketResource', () => ({
  useSocketResource: () => ({
    data: mocks.rows ?? DEFAULT_ROWS,
    loading: false, error: null, refetch: vi.fn(), updateData: mocks.updateData,
  }),
}));

const desktop = () => within(screen.getByRole('table', { name: 'Running AI agents' }));
const mobileList = () => within(screen.getByTestId('mobile-agents-list'));
const kill = 'Kill agent process 4242';
const confirm = 'Confirm kill agent process 4242';

async function confirmDesktopKill() {
  await userEvent.click(desktop().getByRole('button', { name: kill }));
  await userEvent.click(desktop().getByRole('button', { name: confirm }));
}

describe('AgentsPage kill feedback', () => {
  beforeEach(() => vi.resetAllMocks());

  it('labels Kill by PID and exposes cancellation and mobile disclosure state', async () => {
    mocks.killAgent.mockResolvedValue({ success: true });
    render(<AgentsPage />);

    expect(desktop().getByRole('button', { name: 'Kill agent process 4243' })).toBeEnabled();
    await userEvent.click(desktop().getByRole('button', { name: kill }));
    expect(mocks.killAgent).not.toHaveBeenCalled();
    await userEvent.click(desktop().getByRole('button', { name: 'Cancel' }));
    expect(mocks.killAgent).not.toHaveBeenCalled();

    const mobile = within(screen.getAllByRole('button', { name: kill })[0].parentElement.parentElement);
    const details = mobile.getByRole('button', { name: 'Show details' });
    expect(details).toHaveAttribute('type', 'button');
    expect(details).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(details);
    expect(mobile.getByRole('button', { name: 'Hide details' })).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(mobile.getByRole('button', { name: kill }));
    expect(mocks.killAgent).not.toHaveBeenCalled();
    await userEvent.click(mobile.getByRole('button', { name: confirm }));
    expect(mocks.killAgent).toHaveBeenCalledExactlyOnceWith(4242, { silent: true });
  });

  it('toasts one clear error when the server reports success:false', async () => {
    mocks.killAgent.mockResolvedValue({ success: false, error: 'Permission denied' });
    render(<AgentsPage />);
    await confirmDesktopKill();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Permission denied'));
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
    expect(mocks.killAgent).toHaveBeenCalledWith(4242, { silent: true });
    expect(mocks.updateData).not.toHaveBeenCalled();
  });

  it('toasts the rejection message when the request fails', async () => {
    mocks.killAgent.mockRejectedValue(new Error('Network down'));
    render(<AgentsPage />);
    await confirmDesktopKill();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Network down'));
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
  });

  it('toasts success and removes the row', async () => {
    mocks.killAgent.mockResolvedValue({ success: true });
    render(<AgentsPage />);
    await confirmDesktopKill();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Agent process stopped'));
    expect(mocks.updateData).toHaveBeenCalled();
  });
});

describe('AgentsPage CoS-started process and mobile parity', () => {
  afterEach(() => { mocks.rows = null; });

  it('links to the CoS run instead of repeating task fields in both mobile and desktop views', async () => {
    mocks.rows = [{
      pid: 4242,
      ppid: 100,
      agentName: 'Claude',
      source: 'cos',
      cpu: 1,
      memory: 2,
      runtime: 5000,
      runtimeFormatted: '5s',
      startTime: '2026-04-01T12:00:00.000Z',
      command: 'node x --very-long-command',
      agentId: 'agent-abc',
      taskId: 'task-1',
      prompt: 'Ship the thing',
      workspacePath: '/repos/my-repo',
    }];
    render(<MemoryRouter><AgentsPage /></MemoryRouter>);

    await userEvent.click(mobileList().getByRole('button', { name: 'Show details' }));

    for (const view of [mobileList(), desktop()]) {
      expect(view.getByRole('link', { name: 'Open Chief of Staff run' })).toHaveAttribute('href', '/cos/agents/agent-abc');
      expect(view.getByText('Started At')).toBeInTheDocument();
      expect(view.getByText('Workspace')).toBeInTheDocument();
      expect(view.getByText('my-repo')).toBeInTheDocument();
      expect(view.getByText('Full Command')).toBeInTheDocument();
      expect(view.getByText('node x --very-long-command')).toBeInTheDocument();
      expect(view.queryByText('Task ID')).toBeNull();
      expect(view.queryByText('task-1')).toBeNull();
      expect(view.queryByText('Task Prompt')).toBeNull();
      expect(view.queryByText('Task')).toBeNull();
      expect(view.queryByText('Ship the thing')).toBeNull();
    }
  });

  it('shows task ID and prompt when agentId is absent in both mobile and desktop views', async () => {
    mocks.rows = [{
      pid: 4243,
      ppid: 101,
      agentName: 'Codex',
      cpu: 3,
      memory: 4,
      runtime: 12000,
      runtimeFormatted: '12s',
      startTime: '2026-04-01T12:00:00.000Z',
      command: 'node y',
      taskId: 'task-2',
      prompt: 'Fix the layout',
      workspacePath: '/repos/other-repo/',
    }];
    render(<MemoryRouter><AgentsPage /></MemoryRouter>);

    await userEvent.click(mobileList().getByRole('button', { name: 'Show details' }));

    for (const view of [mobileList(), desktop()]) {
      expect(view.queryByRole('link', { name: 'Open Chief of Staff run' })).toBeNull();
      expect(view.getByText('Task ID')).toBeInTheDocument();
      expect(view.getByText('task-2')).toBeInTheDocument();
      expect(view.getByText('Task Prompt')).toBeInTheDocument();
      expect(view.getByText('Fix the layout')).toBeInTheDocument();
      expect(view.getByText('Started At')).toBeInTheDocument();
      expect(view.getByText('other-repo')).toBeInTheDocument();
      expect(view.getByText('node y')).toBeInTheDocument();
    }
  });

  it('separates mobile header identity from metadata so runtime cannot overlap Kill', () => {
    mocks.rows = [{
      pid: 4242,
      agentName: 'Claude',
      source: 'cos',
      cpu: 1,
      memory: 2,
      runtimeFormatted: '12m 34s',
      command: 'node x',
    }];
    render(<MemoryRouter><AgentsPage /></MemoryRouter>);

    const mobile = mobileList();
    const nameEl = mobile.getByText('claude');
    const badgeEl = mobile.getByText('Chief of Staff');
    const pidEl = mobile.getByText('#4242');
    const runtimeEl = mobile.getByText('12m 34s');
    const killBtn = mobile.getByRole('button', { name: 'Kill Claude process 4242' });

    const identityRow = nameEl.parentElement;
    const metadataRow = pidEl.parentElement;
    const leftColumn = identityRow.parentElement;

    expect(identityRow).toContainElement(badgeEl);
    expect(identityRow).not.toContainElement(runtimeEl);
    expect(metadataRow).toContainElement(runtimeEl);
    expect(leftColumn).toHaveClass('min-w-0', 'flex-1', 'overflow-hidden');
    expect(leftColumn).not.toContainElement(killBtn);
  });
});

describe('AgentsPage — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    mocks.rows = null;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    mocks.rows = null;
    vi.unstubAllGlobals();
  });

  it('displays RenderPracticeOffer when agents are running and hides it when idle', async () => {
    const view = render(<MemoryRouter><AgentsPage /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    mocks.rows = [];
    view.rerender(<MemoryRouter><AgentsPage /></MemoryRouter>);
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    render(<MemoryRouter><AgentsPage /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
