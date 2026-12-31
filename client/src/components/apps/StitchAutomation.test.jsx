import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import StitchAutomation from './StitchAutomation';
import socket from '../../services/socket';
import { deleteStitchBrowserLoop, discoverStitchBrowserRoster, discoverStitchBrowserLoops, findStitchBrowserWorkspaceUrl, switchStitchBrowserNativeMode, getStitchBrowser, runStitchBrowserLoop, saveStitchBrowserLoop, saveStitchEvaluationMode } from '../../services/apiStitchBrowser.js';

vi.mock('../../services/apiStitchBrowser.js', () => ({
  deleteStitchBrowserLoop: vi.fn(), discoverStitchBrowserRoster: vi.fn(), discoverStitchBrowserLoops: vi.fn(), findStitchBrowserWorkspaceUrl: vi.fn(), switchStitchBrowserNativeMode: vi.fn(), getStitchBrowser: vi.fn(), runStitchBrowserLoop: vi.fn(), saveStitchBrowserLoop: vi.fn(), saveStitchEvaluationMode: vi.fn(),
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
const rosterResponse = (workspaces, unavailableApps = []) => ({ workspaces, unavailableApps });
const show = props => render(<MemoryRouter><StitchAutomation {...props} /></MemoryRouter>);
const openCard = async (name = 'Maintenance') => {
  const local = within(await screen.findByRole('article', { name: `Loop ${name}` }));
  fireEvent.click(local.getByRole('button', { name: 'Configure automation' }));
  return local;
};

describe('Stitch automation', () => {
  beforeEach(() => { vi.resetAllMocks(); getStitchBrowser.mockResolvedValue(state); discoverStitchBrowserLoops.mockResolvedValue([]); discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([])); });
  afterEach(cleanup);

  it('requires exact verified paths for all workspaces before saving app-level evaluation, defaults to dry-run and never enables a schedule', async () => {
    const workspaces = [
      { workspaceId: 'w1', label: 'First workspace', repository: entry.repository, repoSlug: 'PortOS', loops: [{ loopId: 'l1', loopName: 'First loop', nativeMode: 'CREATE_SUGGESTIONS' }] },
      { workspaceId: 'w2', label: 'Second workspace', repository: entry.repository, repoSlug: 'PortOS', loops: [{ loopId: 'l2', loopName: 'Second loop', nativeMode: 'CREATE_SUGGESTIONS' }] },
    ];
    discoverStitchBrowserLoops.mockResolvedValue(workspaces);
    findStitchBrowserWorkspaceUrl.mockResolvedValueOnce({ url: 'https://stitch.google.com/loop/team/portos-alias/loops' })
      .mockResolvedValueOnce({ url: 'https://stitch.google.com/loop/other/PortOS/loops' });
    const config = { appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: true, revision: 1,
      bindings: [{ workspaceId: 'w1', workspaceSlug: 'team', repoSlug: 'portos-alias' }, { workspaceId: 'w2', workspaceSlug: 'other', repoSlug: 'PortOS' }] };
    saveStitchEvaluationMode.mockResolvedValue({ ...state, evaluationApps: [config] });
    show({ app });
    await screen.findByRole('article', { name: 'Loop First loop' });
    const mode = within(screen.getByRole('region', { name: 'Stitch mode for PortOS' }));
    fireEvent.click(mode.getByRole('radio', { name: /Agent evaluation/ }));
    expect(mode.getByLabelText('Evaluation dry run only')).toBeChecked();
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.click(mode.getAllByRole('button', { name: 'Verify workspace URL' })[0]);
    await waitFor(() => expect(mode.getByText(/Verified path: team\/portos-alias/)).toBeInTheDocument());
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.click(mode.getByRole('button', { name: 'Verify workspace URL' }));
    await waitFor(() => expect(mode.getByRole('button', { name: 'Save app mode' })).toBeEnabled());
    expect(saveStitchEvaluationMode).not.toHaveBeenCalled();
    fireEvent.click(mode.getByRole('button', { name: 'Save app mode' }));
    await waitFor(() => expect(saveStitchEvaluationMode).toHaveBeenCalledExactlyOnceWith(app.id, { mode: 'evaluate', dryRun: true, policy: 'balanced',
      bindings: [{ workspaceId: 'w1', workspaceSlug: 'team', browserRepoSlug: 'portos-alias' }, { workspaceId: 'w2', workspaceSlug: 'other', browserRepoSlug: 'PortOS' }] }, { silent: true }));
    expect(await mode.findByRole('link', { name: 'Automation' })).toHaveAttribute('href', '/apps/portos-default/automation');
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('saves the chosen Long-term correctness policy explicitly and requires new live authorization on policy change', async () => {
    const saved = { appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: false, policy: 'balanced', revision: 2,
      bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, repoSlug: entry.repoSlug }] };
    getStitchBrowser.mockResolvedValue({ ...state, evaluationApps: [saved] });
    discoverStitchBrowserLoops.mockResolvedValue([{ workspaceId: entry.workspaceId, label: 'Workspace', repository: entry.repository, repoSlug: entry.repoSlug, loops: [] }]);
    saveStitchEvaluationMode.mockResolvedValue({ ...state, evaluationApps: [{ ...saved, policy: 'long-term-correctness', revision: 3 }] });
    show({ app });
    const mode = within(await screen.findByRole('region', { name: 'Stitch mode for PortOS' }));
    const policy = mode.getByLabelText('Evaluation policy');
    expect(policy).toHaveValue('balanced');
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.change(policy, { target: { value: 'conservative' } });
    expect(mode.getByText(/Choose only known low engineering risk/)).toBeInTheDocument();
    fireEvent.click(mode.getByLabelText(/I authorize live agent evaluation/));
    await waitFor(() => expect(mode.getByRole('button', { name: 'Save app mode' })).toBeEnabled());
    fireEvent.change(policy, { target: { value: 'long-term-correctness' } });
    expect(mode.getByText(/known high engineering risk when evidence supports a root-cause fix/)).toBeInTheDocument();
    expect(mode.getByLabelText(/I authorize live agent evaluation/)).not.toBeChecked();
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.click(mode.getByLabelText(/I authorize live agent evaluation/));
    fireEvent.click(mode.getByRole('button', { name: 'Save app mode' }));
    await waitFor(() => expect(saveStitchEvaluationMode).toHaveBeenCalledExactlyOnceWith(app.id, {
      mode: 'evaluate', dryRun: false, policy: 'long-term-correctness',
      bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, browserRepoSlug: entry.repoSlug }]
    }, { silent: true }));
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('holds saved direct settings and Start in evaluation mode, shows decisions, and confirms resume of direct schedules', async () => {
    const live = { ...entry, enabled: true, dryRun: false };
    const evaluated = { appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: true, revision: 3, bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, repoSlug: entry.repoSlug }],
      lastResult: { at: '2026-01-01T00:00:00Z', outcome: 'dry-run', message: 'Compared all options' }, lastDecisions: [{ workspaceId: entry.workspaceId, insightId: 'insight', assessmentId: 'alternative', rationale: 'Safer alternative', insightTitle: 'Improve error handling', solutionTitle: 'Alternative B', outcome: 'dry-run', selection: 'alternative', chosenRank: 2, recommendedTitle: 'Original A', loopId: entry.loopId, loopName: entry.loopName }] };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [live], evaluationApps: [evaluated] });
    discoverStitchBrowserLoops.mockResolvedValue([{ workspaceId: entry.workspaceId, label: 'Workspace', repository: entry.repository, repoSlug: entry.repoSlug, loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }] }]);
    saveStitchEvaluationMode.mockResolvedValue({ ...state, entries: [live], evaluationApps: [{ ...evaluated, mode: 'direct', revision: 4 }] });
    show({ app });
    await screen.findByRole('region', { name: 'Workspace Workspace' });
    const local = await openCard();
    expect(local.getByText('Direct automation held · Agent evaluation')).toBeInTheDocument();
    expect(local.getByLabelText('Enable scheduled checks')).toBeChecked();
    expect(local.getByLabelText('Enable scheduled checks')).toBeDisabled();
    expect(local.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeDisabled();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    const mode = within(screen.getByRole('region', { name: 'Stitch mode for PortOS' }));
    expect(mode.getByText('Compared all options')).toBeInTheDocument();
    expect(mode.getByText('Non-default decisions and exceptions (1)')).toBeInTheDocument();
    expect(mode.getByText('Chosen B: Alternative B')).toBeInTheDocument();
    expect(mode.getByText('Reason: Safer alternative')).toBeInTheDocument();
    expect(mode.getByText('Recommended A: Original A')).toBeInTheDocument();
    expect(mode.getByText('0 Starts confirmed')).toBeInTheDocument();
    fireEvent.click(mode.getByRole('radio', { name: /Direct recommendations/ }));
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.click(mode.getByLabelText(/I understand previously enabled direct/));
    fireEvent.click(mode.getByRole('button', { name: 'Save app mode' }));
    await waitFor(() => expect(saveStitchEvaluationMode).toHaveBeenCalledExactlyOnceWith(app.id, { mode: 'direct', dryRun: true, bindings: [], policy: 'balanced' }, { silent: true }));
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('offers exactly one central mode card per verified matching app, requires explicit live authorization and refuses incomplete discovery', async () => {
    const workspaces = ['one', 'two'].map(workspaceId => ({ workspaceId, label: workspaceId, repository: entry.repository,
      apps: [{ appId: app.id, appName: app.name, repository: entry.repository, repoSlug: entry.repoSlug }], loops: [] }));
    getStitchBrowser.mockResolvedValue({ ...state, evaluationApps: [{ appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: true, revision: 1,
      bindings: workspaces.map(workspace => ({ workspaceId: workspace.workspaceId, workspaceSlug: 'team', repoSlug: entry.repoSlug })) }] });
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse(workspaces));
    show({ apps: [app], appsLoaded: true });
    const mode = within(await screen.findByRole('region', { name: 'Stitch mode for PortOS' }));
    expect(screen.getAllByRole('region', { name: 'Stitch mode for PortOS' })).toHaveLength(1);
    await waitFor(() => expect(mode.getAllByText(/Verified path:/)).toHaveLength(2));
    fireEvent.click(mode.getByLabelText('Evaluation dry run only'));
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled();
    fireEvent.click(mode.getByLabelText(/I authorize live agent evaluation/));
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeEnabled();
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([...workspaces, { workspaceId: 'unknown', label: 'Unknown', loops: null, error: 'Unavailable', apps: [] }]));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh discovered loops' }));
    await waitFor(() => expect(mode.getByRole('button', { name: 'Save app mode' })).toBeDisabled());
    expect(saveStitchEvaluationMode).not.toHaveBeenCalled();
  });

  it.each([{ running: [] }, { running: [{ appId: app.id, loopId: 'evaluation' }] }])('can revoke live evaluation to dry run when unavailable and running state is %j', async ({ running }) => {
    const evaluated = { appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: false, policy: 'long-term-correctness', revision: 1,
      bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, repoSlug: entry.repoSlug }] };
    getStitchBrowser.mockResolvedValue({ ...state, featureEnabled: false, browser: { connected: false }, evaluationApps: [evaluated], running });
    saveStitchEvaluationMode.mockResolvedValue({ ...state, featureEnabled: false, browser: { connected: false }, evaluationApps: [{ ...evaluated, dryRun: true, revision: 2 }], running });
    show({ app });
    const mode = within(await screen.findByRole('region', { name: 'Stitch mode for PortOS' }));
    fireEvent.click(mode.getByLabelText('Evaluation dry run only'));
    expect(mode.getByRole('button', { name: 'Save app mode' })).toBeEnabled();
    fireEvent.click(mode.getByRole('button', { name: 'Save app mode' }));
    await waitFor(() => expect(saveStitchEvaluationMode).toHaveBeenCalledExactlyOnceWith(app.id, { mode: 'evaluate', dryRun: true, policy: 'long-term-correctness',
      bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, browserRepoSlug: entry.repoSlug }] }, { silent: true }));
    expect(findStitchBrowserWorkspaceUrl).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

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

  it.each([{}, { app }])('shows the shared automatic cooldown without disabling user-directed checks: %j', async props => {
    getStitchBrowser.mockResolvedValue({ ...state, automaticRateLimitUntil: new Date(Date.now() + 120 * 60_000).toISOString() });
    show(props);
    expect(await screen.findByText(/Automatic checks paused through/)).toHaveTextContent('Manual checks remain available');
    const local = await openCard();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('shows exact loop settings inline and saves defaults once without registering or starting remotely', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: 'w1', label: 'My workspace', repository: 'atomantic/PortOS', repoSlug: 'PortOS',
      loops: [{ loopId: 'l1', loopName: 'Design', nativeMode: 'CREATE_SUGGESTIONS' }, { loopId: 'l2', loopName: 'Other design', nativeMode: 'CREATE_SUGGESTIONS' }],
    }]);
    const newEntry = { ...entry, workspaceId: 'w1', workspaceSlug: 'team', loopId: 'l1', loopName: 'Design' };
    saveStitchBrowserLoop.mockResolvedValueOnce({ ...state, entries: [newEntry] }).mockResolvedValueOnce({ ...state, entries: [newEntry, { ...newEntry, loopId: 'l2', loopName: 'Other design', enabled: true, intervalMinutes: 90 }] });
    show({ app });
    const design = await openCard('Design');
    expect(screen.getByRole('article', { name: 'Loop Other design' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Workspace')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Loop')).not.toBeInTheDocument();
    expect(design.getByRole('button', { name: 'Run dry check' })).toBeDisabled();
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    const url = screen.getByLabelText('Workspace Loops URL (once)');
    fireEvent.change(url, { target: { value: 'https://evil.example/loop/team/PortOS/loops' } });
    expect(design.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.change(url, { target: { value: 'https://stitch.google.com/loop/team/OtherRepo/loops' } });
    expect(design.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.change(url, { target: { value: 'https://stitch.google.com/loop/team/PortOS/loops' } });
    fireEvent.click(design.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledWith(app.id, 'l1', {
      workspaceId: 'w1', workspaceSlug: 'team', loopName: 'Design', enabled: false, dryRun: true, intervalMinutes: 120,
    }, { silent: true }));
    await waitFor(() => expect(design.getByRole('button', { name: 'Run dry check' })).toBeEnabled());
    const otherDesign = await openCard('Other design');
    expect(screen.queryByLabelText('Workspace Loops URL (once)')).not.toBeInTheDocument();
    fireEvent.click(otherDesign.getByLabelText('Enable scheduled checks'));
    fireEvent.change(otherDesign.getByLabelText('Interval (minutes)'), { target: { value: '90' } });
    fireEvent.click(otherDesign.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenLastCalledWith(app.id, 'l2', {
      workspaceId: 'w1', workspaceSlug: 'team', loopName: 'Other design', enabled: true, dryRun: true, intervalMinutes: 90,
    }, { silent: true }));
    expect(discoverStitchBrowserLoops).toHaveBeenCalledWith(app.id, { silent: true, signal: expect.any(AbortSignal) });
    expect(discoverStitchBrowserLoops).toHaveBeenCalledTimes(1);
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('automatically lists discovered managed and unmanaged loops, joining only exact saved identities', async () => {
    const saved = { ...entry, history: [{ at: '2026-01-01T00:00:00Z', outcome: 'held', message: 'Previously held' }] };
    getStitchBrowser.mockResolvedValue({ ...state, entries: [saved] });
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([
      { workspaceId: entry.workspaceId, label: 'PortOS workspace', repository: entry.repository, repositories: [entry.repository],
        apps: [{ appId: app.id, appName: app.name, repository: entry.repository, repoSlug: entry.repoSlug }], loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_ASSETS' }, { loopId: 'new', loopName: 'Existing design loop', nativeMode: 'CREATE_SUGGESTIONS' }] },
      { workspaceId: 'elsewhere', label: 'Unmanaged workspace', repository: 'example/other', apps: [], loops: [{ loopId: entry.loopId, loopName: 'Unmanaged existing loop', nativeMode: null }] },
    ]));
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('3 discovered')).toBeInTheDocument();
    expect(screen.getByText('1 configured')).toBeInTheDocument();
    expect(screen.getByText('Existing design loop')).toBeInTheDocument();
    expect(screen.getByText('Unmanaged existing loop')).toBeInTheDocument();
    expect(screen.getByText('Not managed on this instance')).toBeInTheDocument();
    expect(screen.getAllByText('Automation off')).toHaveLength(3);
    expect(screen.getByText('Native active · Assets')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Configure automation' })).toHaveLength(2);
    expect(screen.getByText('Previously held')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open PortOS Stitch tab' })).toHaveAttribute('href', '/apps/portos-default/stitch');
    expect(discoverStitchBrowserRoster).toHaveBeenCalledTimes(1);
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('shows a moved checkout warning and keeps verified managed loops usable', async () => {
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([
      { workspaceId: entry.workspaceId, label: 'Healthy workspace', repository: entry.repository,
        apps: [{ appId: app.id, appName: app.name, repository: entry.repository, repoSlug: entry.repoSlug }],
        loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }] },
      { workspaceId: 'moved-workspace', label: 'Moved workspace', repository: 'example/moved', apps: [],
        loops: [{ loopId: 'moved-loop', loopName: 'Moved loop', nativeMode: 'CREATE_SUGGESTIONS' }] },
    ], [{ appId: other.id, appName: other.name }]));
    show({ apps: [app, other], appsLoaded: true });
    expect(await screen.findByText('2 discovered')).toBeInTheDocument();
    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent('Verify their repository paths in Edit app');
    expect(within(warning).getByRole('link', { name: other.name })).toHaveAttribute('href', '/apps/other');
    expect(screen.getByText('No verified local app match')).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Loop Maintenance' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Configure automation' })).toBeEnabled();
    expect(screen.getByText('Moved loop')).toBeInTheDocument();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('configures and dry-checks a managed existing loop directly from the central page, with a shared saved URL', async () => {
    const next = { ...entry, loopId: 'next', loopName: 'Next loop', enabled: true, dryRun: true };
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([{ workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository,
      apps: [{ appId: app.id, appName: app.name, repository: entry.repository, repoSlug: entry.repoSlug }],
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }, { loopId: next.loopId, loopName: next.loopName, nativeMode: 'CREATE_ASSETS' }] }]));
    saveStitchBrowserLoop.mockResolvedValue({ ...state, entries: [entry, next] });
    runStitchBrowserLoop.mockResolvedValue({ ...state, entries: [entry, next] });
    show({ apps: [app], appsLoaded: true });
    const local = await openCard('Next loop');
    expect(local.getByText('Native active · Assets')).toBeInTheDocument();
    expect(screen.queryByLabelText('Workspace Loops URL (once)')).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Loop Maintenance' })).toBeInTheDocument();
    fireEvent.click(local.getByLabelText('Enable scheduled checks'));
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledExactlyOnceWith(app.id, next.loopId, {
      workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, loopName: next.loopName, enabled: true, dryRun: true, intervalMinutes: 120,
    }, { silent: true }));
    await waitFor(() => expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled());
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    await waitFor(() => expect(runStitchBrowserLoop).toHaveBeenCalledExactlyOnceWith(app.id, next.loopId, true, { silent: true }));
  });

  it('finds one verified workspace URL only on click, without saving, then allows a single save', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    discoverStitchBrowserLoops.mockResolvedValue([{ workspaceId: 'w1', label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug, loops: [{ loopId: 'first', loopName: 'First', nativeMode: 'CREATE_SUGGESTIONS' }] }]);
    findStitchBrowserWorkspaceUrl.mockResolvedValue({ url: 'https://stitch.google.com/loop/team/portos-alias/loops' });
    saveStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...entry, workspaceId: 'w1', workspaceSlug: 'team', repoSlug: 'portos-alias', loopId: 'first', loopName: 'First' }] });
    show({ app });
    const local = await openCard('First');
    expect(findStitchBrowserWorkspaceUrl).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Workspace Loops URL (once)'), { target: { value: 'https://stitch.google.com/loop/team/portos-alias/loops' } });
    expect(local.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Find workspace URL in Browser' }));
    await waitFor(() => expect(screen.getByLabelText('Workspace Loops URL (once)')).toHaveValue('https://stitch.google.com/loop/team/portos-alias/loops'));
    expect(findStitchBrowserWorkspaceUrl).toHaveBeenCalledExactlyOnceWith(app.id, 'w1', { silent: true });
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledExactlyOnceWith(app.id, 'first', { workspaceId: 'w1', workspaceSlug: 'team', browserRepoSlug: 'portos-alias', loopName: 'First', enabled: false, dryRun: true, intervalMinutes: 120 }, { silent: true }));
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('requires separate explicit native switch confirmation and never enables or starts automation', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    const at = '2026-01-01T00:01:00Z';
    const remote = { loopId: 'remote', loopName: 'Native loop', nativeMode: 'CREATE_ASSETS', nativeUpdatedAt: at };
    const workspace = { workspaceId: 'w1', label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug, loops: [remote] };
    discoverStitchBrowserLoops.mockResolvedValueOnce([workspace]).mockResolvedValueOnce([{ ...workspace, loops: [{ ...remote, nativeMode: 'CREATE_SUGGESTIONS' }] }]);
    switchStitchBrowserNativeMode.mockResolvedValue({ nativeMode: 'CREATE_SUGGESTIONS' });
    show({ app });
    const local = await openCard('Native loop');
    expect(switchStitchBrowserNativeMode).not.toHaveBeenCalled();
    fireEvent.click(local.getByRole('button', { name: 'Switch native mode to Suggestions' }));
    expect(switchStitchBrowserNativeMode).not.toHaveBeenCalled();
    fireEvent.click(local.getByRole('button', { name: 'Confirm switch to Suggestions' }));
    await waitFor(() => expect(switchStitchBrowserNativeMode).toHaveBeenCalledExactlyOnceWith(app.id, 'remote', { workspaceId: 'w1', loopName: remote.loopName, expectedMode: 'CREATE_ASSETS', expectedUpdatedAt: at, confirmed: true }, { silent: true }));
    expect(await local.findByText('Native: Suggestions')).toBeInTheDocument();
    expect(saveStitchBrowserLoop).not.toHaveBeenCalled();
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });

  it('expires native switch confirmation if the verified remote update time changes', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    const remote = { loopId: 'remote', loopName: 'Native loop', nativeMode: 'CREATE_ASSETS', nativeUpdatedAt: '2026-01-01T00:01:00Z' };
    const workspace = { workspaceId: 'w1', label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug, loops: [remote] };
    discoverStitchBrowserLoops.mockResolvedValueOnce([workspace]).mockResolvedValueOnce([{ ...workspace, loops: [{ ...remote, nativeUpdatedAt: '2026-01-01T00:02:00Z' }] }]);
    show({ app });
    const local = await openCard('Native loop');
    fireEvent.click(local.getByRole('button', { name: 'Switch native mode to Suggestions' }));
    expect(local.getByRole('button', { name: 'Confirm switch to Suggestions' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh discovered loops' }));
    expect(await local.findByRole('button', { name: 'Switch native mode to Suggestions' })).toBeEnabled();
    expect(local.queryByRole('button', { name: 'Confirm switch to Suggestions' })).not.toBeInTheDocument();
    expect(switchStitchBrowserNativeMode).not.toHaveBeenCalled();
  });

  it('shows verified partial results and per-workspace errors rather than empty loops', async () => {
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([
      { workspaceId: 'available', label: 'Available', apps: [], loops: [{ loopId: 'l1', loopName: 'Existing loop', nativeMode: 'CREATE_ASSETS' }] },
      { workspaceId: 'unavailable', label: 'Unavailable', apps: [], loops: null, error: 'Stitch rate-limited this check.' },
    ]));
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
    const local = await openCard();
    expect(local.getByText(/Native automation is active/)).toBeInTheDocument();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Loop Not registered design' })).getByRole('button', { name: 'Configure automation' })).toBeEnabled();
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
    await screen.findByText(/Discovery ·/);
    const local = await openCard();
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
    await screen.findByText(/Discovery ·/);
    const local = await openCard();
    expect(local.getByRole('button', { name: 'Run live' })).toBeEnabled();
    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    await local.findByText(/Last check ·/);
    expect(local.getByText('Native mode: Not verified yet')).toBeInTheDocument();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled();
  });

  it('central roster applies newer socket result mode without refetching discovery', async () => {
    const workspace = { workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, apps: [{ appId: app.id, appName: app.name, repository: entry.repository }], observedAt: '2026-01-01T00:01:00Z',
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_ASSETS' }] };
    discoverStitchBrowserRoster.mockResolvedValue(rosterResponse([workspace]));
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('Native active · Assets')).toBeInTheDocument();
    expect(screen.getByText('Browser Start held')).toBeInTheDocument();
    getStitchBrowser.mockResolvedValue({ ...state, entries: [{ ...entry, nativeMode: 'CREATE_SUGGESTIONS', lastResult: { at: '2026-01-01T00:02:00Z', outcome: 'dry-run', message: 'Checked' } }] });
    await act(async () => { socket.on.mock.calls.find(([event]) => event === 'stitch-browser:changed')[1]({}); });
    expect(await screen.findByText('Native: Suggestions')).toBeInTheDocument();
    expect(screen.queryByText('Browser Start held')).not.toBeInTheDocument();
    expect(discoverStitchBrowserRoster).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Last check ·/)).toBeInTheDocument();
  });

  it('reports discovery errors instead of implying an empty roster, and offers retry', async () => {
    discoverStitchBrowserRoster.mockRejectedValueOnce(new Error('Stitch network unreachable')).mockResolvedValueOnce(rosterResponse([]));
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
    await screen.findByText('No local automation configured.');
    expect(screen.getByRole('button', { name: 'Refresh discovered loops' })).toBeDisabled();
    expect(discoverStitchBrowserLoops).not.toHaveBeenCalled();
  });

  it('limits the app view to its own loops and requires save before dry check', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [entry, { ...entry, appId: other.id, loopName: 'Other loop' }] });
    saveStitchBrowserLoop.mockResolvedValue({ ...state, entries: [{ ...entry, intervalMinutes: 90 }] });
    runStitchBrowserLoop.mockResolvedValue(state);
    show({ app });
    await screen.findByText('No matching workspaces found for this repository.');
    const local = await openCard();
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
    await screen.findByText('No matching workspaces found for this repository.');
    const local = await openCard();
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
    await screen.findByText('No matching workspaces found for this repository.');
    const local = await openCard();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeDisabled();
    fireEvent.click(local.getByLabelText('Enable scheduled checks'));
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(saveStitchBrowserLoop).toHaveBeenCalledWith(app.id, entry.loopId, expect.objectContaining({ enabled: false }), { silent: true }));
    expect(runStitchBrowserLoop).not.toHaveBeenCalled();
  });
  it('holds live Start for active native automation while allowing a dry check', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [{ ...entry, enabled: true, dryRun: false, nativeMode: 'CREATE_ASSETS' }] });
    show({ app });
    await screen.findByText('No matching workspaces found for this repository.');
    const local = await openCard();
    expect(local.queryByRole('button', { name: 'Run live' })).not.toBeInTheDocument();
    expect(local.getByText(/Native automation is active/)).toBeInTheDocument();
    expect(local.getByRole('button', { name: 'Run dry check' })).toBeEnabled();
  });

  it('does not represent a missing status as an empty configuration', async () => {
    getStitchBrowser.mockRejectedValue(new Error('Connection timed out'));
    show({ app });
    expect(await screen.findByText(/Connection timed out/)).toBeInTheDocument();
    expect(screen.queryByText('No local automation configured.')).not.toBeInTheDocument();
  });

  it('removes an unmatched saved loop with inline confirmation, shows busy state, and updates the configured summary pill', async () => {
    let resolveDelete;
    deleteStitchBrowserLoop.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve; }));
    show({ apps: [app], appsLoaded: true });
    expect(await screen.findByText('1 configured (1 unmatched)')).toBeInTheDocument();
    const local = await openCard();
    fireEvent.click(local.getByRole('button', { name: 'Remove saved loop' }));
    expect(deleteStitchBrowserLoop).not.toHaveBeenCalled();
    expect(local.getByText(/Remove saved loop Maintenance\?/)).toBeInTheDocument();
    expect(local.getByText(/does not delete the loop in Google Stitch or disable app-level evaluation/i)).toBeInTheDocument();
    fireEvent.click(local.getByRole('button', { name: 'Remove loop' }));
    expect(await local.findByText('Removing…')).toBeInTheDocument();
    await act(async () => { resolveDelete({ ...state, entries: [] }); });
    expect(deleteStitchBrowserLoop).toHaveBeenCalledExactlyOnceWith(app.id, entry.loopId, { silent: true });
    expect(screen.queryByRole('article', { name: 'Loop Maintenance' })).not.toBeInTheDocument();
    expect(screen.getByText('0 configured')).toBeInTheDocument();
  });

  it('removes a matched saved loop in AppOverview and blocks deletion when running or pending Start', async () => {
    const workspace = {
      workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug,
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }],
    };
    discoverStitchBrowserLoops.mockResolvedValue([workspace]);
    deleteStitchBrowserLoop.mockResolvedValue({ ...state, entries: [] });
    show({ app });
    await screen.findByRole('region', { name: 'Workspace Example' });
    const local = await openCard();
    fireEvent.click(local.getByRole('button', { name: 'Remove saved loop' }));
    fireEvent.click(local.getByRole('button', { name: 'Remove loop' }));
    await waitFor(() => expect(deleteStitchBrowserLoop).toHaveBeenCalledExactlyOnceWith(app.id, entry.loopId, { silent: true }));
    expect(await local.findByText('Saved loop removed')).toBeInTheDocument();
    cleanup();

    getStitchBrowser.mockResolvedValue({
      ...state,
      entries: [{ ...entry, lastStart: { at: '2026-01-01T00:00:00Z', itemId: 'i1', insightId: 'in1', state: 'pending' } }],
    });
    show({ app });
    await screen.findByRole('region', { name: 'Workspace Example' });
    const pendingCard = await openCard();
    expect(pendingCard.getByRole('button', { name: 'Remove saved loop' })).toBeDisabled();
    expect(pendingCard.getByText(/Cannot remove while a Start is awaiting Stitch confirmation/)).toBeInTheDocument();
  });

  it('shows inline busy states, polite success messages, and card-level error feedback on LoopCard and StitchEvaluationMode', async () => {
    let resolveSave;
    let resolveRun;
    let resolveEval;
    saveStitchBrowserLoop.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve; }))
      .mockRejectedValueOnce(new Error('Save rejected by server'));
    runStitchBrowserLoop.mockImplementationOnce(() => new Promise(resolve => { resolveRun = resolve; }));
    saveStitchEvaluationMode.mockImplementationOnce(() => new Promise(resolve => { resolveEval = resolve; }));
    const workspace = {
      workspaceId: entry.workspaceId, label: 'Example', repository: entry.repository, repoSlug: entry.repoSlug,
      loops: [{ loopId: entry.loopId, loopName: entry.loopName, nativeMode: 'CREATE_SUGGESTIONS' }],
    };
    discoverStitchBrowserLoops.mockResolvedValue([workspace]);
    show({ app });
    await screen.findByRole('region', { name: 'Workspace Example' });
    const local = await openCard();
    fireEvent.change(local.getByLabelText('Interval (minutes)'), { target: { value: '90' } });
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    expect(await local.findByText('Saving…')).toBeInTheDocument();
    const savedState = { ...state, entries: [{ ...entry, intervalMinutes: 90 }] };
    getStitchBrowser.mockResolvedValue(savedState);
    resolveSave(savedState);
    await waitFor(() => expect(local.getByRole('status')).toHaveTextContent('Settings saved'));

    fireEvent.click(local.getByRole('button', { name: 'Run dry check' }));
    expect(await local.findByText('Starting dry check…')).toBeInTheDocument();
    resolveRun(savedState);
    await waitFor(() => expect(local.getByRole('status')).toHaveTextContent('Dry check started'));

    fireEvent.change(local.getByLabelText('Interval (minutes)'), { target: { value: '180' } });
    fireEvent.click(local.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(local.getByRole('alert')).toHaveTextContent('Save rejected by server'));

    const evalSaved = { appId: app.id, repository: entry.repository, mode: 'evaluate', dryRun: false, policy: 'balanced', revision: 1,
      bindings: [{ workspaceId: entry.workspaceId, workspaceSlug: entry.workspaceSlug, repoSlug: entry.repoSlug }] };
    getStitchBrowser.mockResolvedValue({ ...state, evaluationApps: [evalSaved] });
    cleanup();
    show({ app });
    const mode2 = within(await screen.findByRole('region', { name: 'Stitch mode for PortOS' }));
    fireEvent.click(mode2.getByLabelText('Evaluation dry run only'));
    fireEvent.click(mode2.getByRole('button', { name: 'Save app mode' }));
    expect(await mode2.findByText('Saving…')).toBeInTheDocument();
    resolveEval({ ...state, evaluationApps: [{ ...evalSaved, dryRun: true, revision: 2 }] });
    await waitFor(() => expect(mode2.getByRole('status')).toHaveTextContent('Automation mode saved'));
  });

  it('marks dirty loop cards with Unsaved edits and confirms before switching away or collapsing', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: 'w1', label: 'My workspace', repository: entry.repository, repoSlug: entry.repoSlug,
      loops: [
        { loopId: 'l1', loopName: 'First loop', nativeMode: 'CREATE_SUGGESTIONS' },
        { loopId: 'l2', loopName: 'Second loop', nativeMode: 'CREATE_SUGGESTIONS' },
      ],
    }]);
    show({ app });
    const first = await openCard('First loop');
    fireEvent.change(first.getByLabelText('Interval (minutes)'), { target: { value: '90' } });
    expect(first.getByText('Unsaved edits')).toBeInTheDocument();

    const second = within(screen.getByRole('article', { name: 'Loop Second loop' }));
    fireEvent.click(second.getByRole('button', { name: 'Configure automation' }));
    expect(first.getByText('Discard unsaved edits?')).toBeInTheDocument();
    expect(first.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();

    fireEvent.click(first.getByRole('button', { name: 'Keep editing' }));
    expect(first.queryByText('Discard unsaved edits?')).not.toBeInTheDocument();
    expect(first.getByLabelText('Interval (minutes)')).toHaveValue(90);

    fireEvent.click(second.getByRole('button', { name: 'Configure automation' }));
    fireEvent.click(first.getByRole('button', { name: 'Discard edits' }));
    await waitFor(() => expect(second.getByLabelText('Interval (minutes)')).toBeInTheDocument());
    expect(first.queryByText('Unsaved edits')).not.toBeInTheDocument();
  });

  it('moves focus to Workspace Loops URL (once) when clicking Jump to Workspace URL', async () => {
    getStitchBrowser.mockResolvedValue({ ...state, entries: [] });
    discoverStitchBrowserLoops.mockResolvedValue([{
      workspaceId: 'w1', label: 'My workspace', repository: entry.repository, repoSlug: entry.repoSlug,
      loops: [{ loopId: 'l1', loopName: 'Lower loop', nativeMode: 'CREATE_SUGGESTIONS' }],
    }]);
    show({ app });
    const local = await openCard('Lower loop');
    const urlInput = screen.getByLabelText('Workspace Loops URL (once)');
    const jumpBtn = local.getByRole('button', { name: 'Jump to Workspace URL' });
    fireEvent.click(jumpBtn);
    expect(document.activeElement).toBe(urlInput);
  });
});
