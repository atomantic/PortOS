import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import StitchAutomation from './StitchAutomation';
import { discoverStitchBrowserLoops, getStitchBrowser, runStitchBrowserLoop, saveStitchBrowserLoop } from '../../services/apiStitchBrowser.js';

vi.mock('../../services/apiStitchBrowser.js', () => ({
  discoverStitchBrowserLoops: vi.fn(), getStitchBrowser: vi.fn(), runStitchBrowserLoop: vi.fn(), saveStitchBrowserLoop: vi.fn(),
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
  beforeEach(() => { vi.resetAllMocks(); getStitchBrowser.mockResolvedValue(state); });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Add loop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching loops' }));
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
    expect(discoverStitchBrowserLoops).toHaveBeenCalledWith(app.id, { silent: true });
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('does not allow discovery while the instance feature is off', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, featureEnabled: false, entries: [] });
    show({ app });
    fireEvent.click(await screen.findByRole('button', { name: 'Add loop' }));
    expect(screen.getByRole('button', { name: 'Find matching loops' })).toBeDisabled();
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
    expect(screen.queryByText('No loops registered for this app.')).not.toBeInTheDocument();
  });
});
