import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import StitchAutomation from './StitchAutomation';
import socket from '../../services/socket';
import { discoverStitchBrowserRoster, discoverStitchBrowserLoops, getStitchBrowser, runStitchBrowserLoop, saveStitchBrowserLoop } from '../../services/apiStitchBrowser.js';

vi.mock('../../services/apiStitchBrowser.js', () => ({
  discoverStitchBrowserRoster: vi.fn(), discoverStitchBrowserLoops: vi.fn(), getStitchBrowser: vi.fn(), runStitchBrowserLoop: vi.fn(), saveStitchBrowserLoop: vi.fn(),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true } }));

const app = { id: 'portos-default', name: 'PortOS' };
const other = { id: 'other', name: 'Other app' };
const entry = {
  appId: app.id, workspaceSlug: 'workspace', workspaceId: 'workspace-id', repoSlug: 'PortOS', repository: 'atomantic/PortOS',
  loopId: 'loop-id', loopName: 'Maintenance', enabled: false, dryRun: true, intervalMinutes: 120, history: [], nativeMode: 'CREATE_SUGGESTIONS',
};
const state = {
  featureEnabled: true, browser: { connected: true }, cli: { signedIn: true, runtimeReady: true }, entries: [entry], running: [],
};
const show = props => render(<MemoryRouter><StitchAutomation {...props} /></MemoryRouter>);
const card = () => screen.findByRole('article', { name: 'Loop Maintenance' });

describe('Stitch automation', () => {
  beforeEach(() => { vi.resetAllMocks(); getStitchBrowser.mockResolvedValue(state); discoverStitchBrowserLoops.mockResolvedValue([]); discoverStitchBrowserRoster.mockResolvedValue([]); });
  afterEach(cleanup);

  it('shows global health and scoped app links without a loop mutation', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, featureEnabled: false, browser: { connected: false }, cli: { signedIn: false, runtimeReady: false } });
    show({ apps: [app, other], appsLoaded: true });
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
    expect(screen.getByText('No credential configured')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: app.name })[0]).toHaveAttribute('href', '/apps/portos-default/stitch');
    expect(screen.getByRole('link', { name: other.name })).toHaveAttribute('href', '/apps/other/stitch');
    expect(screen.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
  });

  it('discovers an exact loop for the selected app and registers it disabled, dry-run only', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: 'w1', label: 'My workspace', repository: 'atomantic/PortOS', repoSlug: 'PortOS',
      loops: [{ loopId: 'l1', loopName: 'Design', nativeMode: 'CREATE_SUGGESTIONS' }],
    }]);
    saveStitchBrowserLoop.mockResolvedValue(state);
    show({ app });
    fireEvent.click(await screen.findByRole('button', { name: 'Configure loop' }));
    fireEvent.change(await screen.findByLabelText('Workspace'), { target: { value: 'w1' } });
    fireEvent.change(screen.getByLabelText('Loop'), { target: { value: 'l1' } });
    const url = screen.getByLabelText('Stitch repository URL');
    fireEvent.change(url, { target: { value: 'https://evil.example/loop/team/PortOS/loops' } });
    expect(screen.getByRole('button', { name: 'Register loop' })).toBeDisabled();
    fireEvent.change(url, { target: { value: 'https://stitch.google.com/loop/team/OtherRepo/loops' } });
    expect(screen.getByRole('button', { name: 'Register loop' })).toBeDisabled();
    fireEvent.change(url, { target: { value: 'https://stitch.google.com/loop/team/PortOS/loops' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register loop' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledWith(app.id, 'l1', {
      workspaceId: 'w1', workspaceSlug: 'team', loopName: 'Design', enabled: false, dryRun: true, intervalMinutes: 120,
    }, { silent: true }));
    expect(discoverStitchBrowserLoops).toHaveBeenCalledWith(app.id, { silent: true, signal: expect.any(AbortSignal) });
    expect(discoverStitchBrowserLoops).toHaveBeenCalledTimes(1);
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('automatically lists discovered managed and unmanaged loops, joining only exact saved identities', async () => {
    const saved = { ...entry, history: [{ at: '2026-01-01T00:00:00Z', outcome: 'held', message: 'Previously held' }] };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [saved] });
    discoverStitchBrowserRoster.mockResolvedValue([
      { workspaceId: entry.workspaceId, label: 'PortOS workspace', repository: entry.repository, repositories: [entry.repository],
        apps: [{ appId: app.id, appName: app.name, repository: entry.repository }], loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_ASSETS' }, { loopId: 'new', loopName: 'Existing design loop', nativeMode: 'CREATE_SUGGESTIONS' }] },
      { workspaceId: 'elsewhere', label: 'Unmanaged workspace', repository: 'example/other', apps: [], loops: [{ loopId: entry.loopId, loopName: 'Unmanaged existing loop', nativeMode: null }] },
    ]);
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('3 discovered')).toBeInTheDocument();
    expect(screen.getByText('1 configured')).toBeInTheDocument();
    expect(screen.getByText('Existing design loop')).toBeInTheDocument();
    expect(screen.getByText('Unmanaged existing loop')).toBeInTheDocument();
    expect(screen.getByText('Not managed on this instance')).toBeInTheDocument();
    expect(screen.getAllByText('Not registered')).toHaveLength(2);
    expect(screen.getByText('Schedule off')).toBeInTheDocument();
    expect(screen.getByText('Native: Assets')).toBeInTheDocument();
    expect(screen.getByText('Previously held')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configure PortOS' })).toHaveAttribute('href', '/apps/portos-default/stitch');
    expect(discoverStitchBrowserRoster).toHaveBeenCalledTimes(1);
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('shows verified partial results and per-workspace errors rather than empty loops', async () => {
    discoverStitchBrowserRoster.mockResolvedValue([
      { workspaceId: 'available', label: 'Available', apps: [], loops: [{ loopId: 'l1', loopName: 'Existing loop', nativeMode: 'CREATE_ASSETS' }] },
      { workspaceId: 'unavailable', label: 'Unavailable', apps: [], loops: null, error: 'Stitch rate-limited this check.' },
    ]);
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('1 discovered (partial)')).toBeInTheDocument();
    expect(screen.getByText('Existing loop')).toBeInTheDocument();
    expect(screen.getByText('Stitch rate-limited this check.')).toBeInTheDocument();
    expect(screen.queryByText('No loops in this workspace.')).not.toBeInTheDocument();
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('automatically shows unregistered app loops and uses current remote mode on the single saved card', async () => {
    const live = { ...entry, enabled: true, dryRun: false };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [live] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug,
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_ASSETS' }, { loopId: 'new', loopName: 'Not registered design', nativeMode: 'CREATE_SUGGESTIONS' }],
    }]);
    show({ app });
    expect(await screen.findByText('Not registered design')).toBeInTheDocument();
    expect(screen.getAllByText('Maintenance')).toHaveLength(1);
    expect(within(await card()).getByText(/Native automation is active/)).toBeInTheDocument();
    expect(within(await card()).queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Configure loop' })).toBeEnabled();
    expect(discoverStitchBrowserLoops).toHaveBeenCalledTimes(1);
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('uses a newer dry-check result over the original discovery until a newer refresh observes the mode', async () => {
    const live = { ...entry, enabled: true, dryRun: false };
    const modeResult = { ...live, nativeMode: 'CREATE_ASSETS', lastResult: { at: '2026-01-01T00:02:00Z', outcome: 'held', message: 'Native autonomy is active' } };
    const workspace = { workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug, observedAt: '2026-01-01T00:01:00Z',
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }] };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [live] });
    discoverStitchBrowserLoops.mockResolvedValueOnce([workspace]).mockResolvedValueOnce([{ ...workspace, observedAt: '2026-01-01T00:03:00Z' }]).mockRejectedValueOnce(new Error('Discovery unavailable'));
    runStitchBrowserLoop.mockResolvedValue({ ...state, entries: [modeResult] });
    show({ app });
    const local = within(await card());
    await local.findByText(/Discovery ·/);
    expect(local.getByRole('button', { name: 'Run live' })).toBeEnabled();
    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    await local.findByText(/Last check ·/);
    expect(local.getByText(/Native automation is active/)).toBeInTheDocument();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(discoverStitchBrowserLoops).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh discovered loops' }));
    await waitFor(() => expect(local.getByRole('button', { name: 'Run live' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh discovered loops' }));
    expect(await screen.findByText(/Discovery unavailable/)).toBeInTheDocument();
    expect(local.getByText(/Last loaded discovery ·/)).toBeInTheDocument();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
  });

  it('holds Start after a newer failed mode verification preserves a previous Suggestions value', async () => {
    const live = { ...entry, enabled: true, dryRun: false };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [live] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, observedAt: '2026-01-01T00:01:00Z',
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }],
    }]);
    runStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...live, lastResult: {
      at: '2026-01-01T00:02:00Z', outcome: 'held', message: 'Stitch did not return a recognized native autonomy mode.',
    } }] });
    show({ app });
    const local = within(await card());
    await local.findByText(/Discovery ·/);
    expect(local.getByRole('button', { name: 'Run live' })).toBeEnabled();
    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    await local.findByText(/Last check ·/);
    expect(local.getByText('Not verified yet')).toBeInTheDocument();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled();
  });

  it('central roster applies newer socket result mode without refetching discovery', async () => {
    const workspace = { workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, apps: [{ appId: app.id, appName: app.name, repository: entry.repository }], observedAt: '2026-01-01T00:01:00Z',
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_ASSETS' }] };
    discoverStitchBrowserRoster.mockResolvedValue([workspace]);
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('Native: Assets')).toBeInTheDocument();
    expect(screen.getByText('Browser Start held')).toBeInTheDocument();
    getStitchBrowser.mockResolvedValue({ ...state, entries: [{ ...entry, nativeMode: 'CREATE_SUGGESTIONS', lastResult: { at: '2026-01-01T00:02:00Z', outcome: 'dry-run', message: 'Checked' } }] });
    await act(async () => { socket.on.mock.calls.find(([event]) => event === 'stitch-browser:changed')[1]({}); });
    expect(await screen.findByText('Native: Suggestions')).toBeInTheDocument();
    expect(screen.queryByText('Browser Start held')).not.toBeInTheDocument();
    expect(discoverStitchBrowserRoster).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Last check ·/)).toBeInTheDocument();
  });

  it('reports discovery errors instead of implying an empty roster, and offers retry', async () => {
    discoverStitchBrowserRoster.mockRejectedValueOnce(new Error('Stitch network unreachable')).mockResolvedValueOnce([]);
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('Stitch network unreachable')).toBeInTheDocument();
    expect(screen.queryByText('No Stitch workspaces found for this credential.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh discovered loops' }));
    expect(await screen.findByText('No Stitch workspaces found for this credential.')).toBeInTheDocument();
    expect(discoverStitchBrowserRoster).toHaveBeenCalledTimes(2);
  });

  it('does not allow discovery while the instance feature is off', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, featureEnabled: false, entries: [] });
    show({ app });
    fireEvent.click(await screen.findByRole('button', { name: 'Add loop' }));
    expect(screen.getByRole('button', { name: 'Refresh discovered loops' })).toBeDisabled();
    expect(discoverStitchBrowserLoops).not.toHaveBeenCalled();
  });

  it('limits the app view to its own loops and requires save before dry check', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [entry, { ...entry, appId: other.id, loopName: 'Other loop' }] });
    saveStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...entry, intervalMinutes: 90 }] });
    runStitchBrowserLoop.mockResolvedValue(state);
    show({ app });
    const local = within(await card());
    expect(screen.queryByText('Other loop')).not.toBeInTheDocument();
    fireEvent.change(local.getByLabelText('Interval (minutes)'), { target: { value: '90' } });
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeDisabled();
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled());
    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    await waitFor(() => expect(runStitchBrowserLoop).toHaveBeenCalledWith(app.id, entry.loopId, true, { silent: true }));
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
  });

  it('requires an explicit second live action and blocks concurrent cohort runs', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [{ ...entry, enabled: true, dryRun: false }] });
    runStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...entry, enabled: true, dryRun: false }], running: [{ appId: other.id, loopId: 'elsewhere' }] });
    show({ app });
    const local = within(await card());
    fireEvent.click(local.getByRole('button', { name: 'Run live' }));
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
    fireEvent.click(local.getByRole('button', { name: 'Start pending recommendations' }));
    await waitFor(() => expect(runStitchBrowserLoop).toHaveBeenCalledWith(app.id, entry.loopId, false, { silent: true }));
    await waitFor(() => expect(local.getByRole('button', { name: 'Run dry check' })).toBeDisabled());
  });

  it('allows disabling a running loop without admitting another run', async () => {
    const live = { ...entry, enabled: true, dryRun: false };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [live], running: [{ appId: app.id, loopId: entry.loopId }] });
    saveStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...live, enabled: false }], running: [{ appId: app.id, loopId: entry.loopId }] });
    show({ app });
    const local = within(await card());
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeDisabled();
    fireEvent.click(local.getByLabelText('Enable scheduled checks'));
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledWith(app.id, entry.loopId, expect.objectContaining({ enabled: false }), { silent: true }));
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });
  it('holds live Start for active native automation while allowing a dry check', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [{ ...entry, enabled: true, dryRun: false, nativeMode: 'CREATE_ASSETS' }] });
    show({ app });
    const local = within(await card());
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(local.getByText(/Native automation is active/)).toBeInTheDocument();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled();
  });

  it('does not represent a missing status as an empty configuration', async () => {
    getStitchBrowser.mockRejectedValue(new Error('Connection timed out'));
    show({ app });
    expect(await screen.findByText(/Connection timed out/)).toBeInTheDocument();
    expect(screen.queryByText('No local automation registered for this app.')).not.toBeInTheDocument();
  });
});
