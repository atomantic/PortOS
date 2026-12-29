import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    handlers,
    emit: vi.fn(),
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    fire: (event, data) => { for (const handler of handlers.get(event) || []) handler(data); },
  };
});
vi.mock('../../services/socket', () => ({ default: socket }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AppQualityRunner from './AppQualityRunner';
import AppQuality from './AppQuality';
import { awaitEnabled, findEnabledByLabelText, findEnabledByRole } from '../../test/enabledBarrier.js';
vi.mock('./AppQualityHistory', () => ({ default: () => null }));
vi.mock('./AppLaneHealth', () => ({ default: () => null }));
import { getMaintenanceRuns, startMaintenanceRun, stopMaintenanceRun, setMaintenanceRunArchived } from '../../services/apiAgents';
import useProviderModels from '../../hooks/useProviderModels';
vi.mock('../../services/apiAgents', () => ({ getMaintenanceRuns: vi.fn(), startMaintenanceRun: vi.fn(), stopMaintenanceRun: vi.fn(), setMaintenanceRunArchived: vi.fn() }));
vi.mock('../../hooks/useProviderModels', () => ({ default: vi.fn(() => ({ providers: [], selectedProviderId: 'codex', selectedModel: 'gpt-5', availableModels: [], loading: false })) }));
vi.mock('../ProviderModelSelector', () => ({ default: ({ onEffortChange }) => <button onClick={() => onEffortChange('high')}>Use high effort</button> }));
const app = { id: 'app-1', quality: { categories: [
  { id: 'security', label: 'Security', score: null },
  { id: 'performance', label: 'Performance', score: 80, coverage: 'broad', confidence: 'high' },
  { id: 'ux', label: 'UX', score: 70, coverage: 'broad', confidence: 'high', stale: true },
] } };
beforeEach(() => { vi.clearAllMocks(); getMaintenanceRuns.mockResolvedValue({ runs: [] }); });
it('launches missing checks with visible mode and effort, then exposes held runner status', async () => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-1', status: 'running', reason: 'Enable security in Schedule', steps: [] } });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  const button = screen.getByRole('button', { name: 'Run 2 checks now' });
  await awaitEnabled(button);
  expect(screen.getByLabelText('Audit depth')).toHaveValue('deep');
  fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'fix' } });
  fireEvent.click(screen.getByText('Use high effort'));
  fireEvent.click(button);
  await screen.findByRole('link', { name: 'Open runner settings' });
  expect(startMaintenanceRun).toHaveBeenCalledWith({ appId: 'app-1', providerId: 'codex', model: 'gpt-5', effort: 'high', mode: 'fix', auditDepth: 'deep', prCompletion: 'inherit', claimBetweenAudits: false, taskTypes: ['security', 'ux'] }, { silent: true });
  expect(button).toBeEnabled();
});

it('runs only applicable scored categories below the overall composite as a batch', async () => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-below-score', status: 'running', steps: [] } });
  const categories = [
    { id: 'security', label: 'Security', score: 60, coverage: 'broad', confidence: 'high' },
    { id: 'performance', label: 'Performance', score: 74, coverage: 'partial' },
    { id: 'ux', label: 'UX', score: 75, coverage: 'broad', confidence: 'high' },
    { id: 'privacy', label: 'Privacy', score: 90, coverage: 'broad', confidence: 'high' },
    { id: 'unavailable', label: 'Unavailable', score: null, coverage: 'unavailable' },
    { id: 'inapplicable', label: 'Inapplicable', score: 20, coverage: 'broad', applicable: false },
    { id: 'not-applicable', label: 'Not applicable', score: 20, coverage: 'not-applicable' },
  ];
  render(<MemoryRouter initialEntries={['/apps/example/quality?qualityCheck=below-composite']}>
    <AppQualityRunner app={{ ...app, quality: { score: 75, categories } }} />
  </MemoryRouter>);

  const button = await findEnabledByRole('button', { name: 'Run 2 checks now' });
  fireEvent.click(button);
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenCalledWith(expect.objectContaining({
    taskTypes: ['security', 'performance'],
  }), { silent: true }));
  expect(startMaintenanceRun.mock.lastCall[0]).not.toHaveProperty('explicitCheck');
});

it('excludes categories already at the healthy target from the below-target batch', async () => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-target', status: 'running', steps: [] } });
  const categories = [
    { id: 'security', label: 'Security', score: 80, coverage: 'broad', confidence: 'high' },
    { id: 'ux', label: 'UX', score: 90, coverage: 'broad', confidence: 'high' },
  ];
  render(<MemoryRouter initialEntries={['/apps/example/quality?qualityCheck=below-composite']}>
    <AppQualityRunner app={{ ...app, quality: { score: 95, categories } }} />
  </MemoryRouter>);
  fireEvent.click(await findEnabledByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenCalledWith(expect.objectContaining({ taskTypes: ['security'] }), { silent: true }));
});

it('explains when the composite score is unavailable for below-score selection', async () => {
  render(<MemoryRouter initialEntries={['/apps/example/quality?qualityCheck=below-composite']}>
    <AppQualityRunner app={{ ...app, quality: { score: null, categories: app.quality.categories } }} />
  </MemoryRouter>);

  await waitFor(() => expect(screen.queryByText('Loading runner status…')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  fireEvent.click(screen.getByText('Selected checks (0)'));
  expect(screen.getAllByText(/No overall composite score is available/)).not.toHaveLength(0);
});

it('allows one category and recovers from launch failure without reporting a run', async () => {
  startMaintenanceRun.mockRejectedValue(new Error('Provider unavailable'));
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'performance' } });
  const button = screen.getByRole('button', { name: 'Run now' });
  await awaitEnabled(button);
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable');
  expect(button).toBeEnabled();
  expect(startMaintenanceRun.mock.calls[0][0]).toMatchObject({ mode: 'file-issues', auditDepth: 'deep', taskTypes: ['performance'] });
});

it('preserves run overrides when reopening the drawer for one category', async () => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-2', status: 'running', steps: [] } });
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'Run checks' }));
  await findEnabledByRole('button', { name: 'Run 2 checks now' });
  fireEvent.change(screen.getByLabelText('Audit depth'), { target: { value: 'quick' } });
  fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'fix' } });
  fireEvent.click(screen.getByText('Use high effort'));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  // A category's own Run shortcut sits beside its details once its tile is selected.
  fireEvent.click(within(screen.getByRole('list', { name: 'Categories' })).getByRole('button', { name: /^Security/ }));
  fireEvent.click(screen.getByRole('link', { name: 'Run Security check' }));
  expect(screen.getByLabelText('Checks')).toHaveValue('security');
  expect(screen.getByLabelText('Mode')).toHaveValue('fix');
  expect(screen.getByLabelText('Audit depth')).toHaveValue('quick');
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenCalledWith(
    { appId: 'app-1', providerId: 'codex', model: 'gpt-5', effort: 'high', mode: 'fix', auditDepth: 'quick', prCompletion: 'inherit', claimBetweenAudits: false, taskTypes: ['security'], explicitCheck: true },
    { silent: true }
  ));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(within(screen.getByRole('region', { name: 'Quality status' })).getByRole('button', { name: 'Stop remaining checks' })).toBeInTheDocument();
});

it('launches alongside pending runners and stops each run independently', async () => {
  getMaintenanceRuns.mockResolvedValue({ runs: [{ id: 'pending', appId: app.id, status: 'running', steps: [], reason: 'Waiting for capacity' }] });
  startMaintenanceRun.mockResolvedValue({ run: { id: 'new', appId: app.id, status: 'running', steps: [] } });
  stopMaintenanceRun.mockResolvedValue({ run: { id: 'pending', appId: app.id, status: 'stopped', steps: [] } });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await screen.findByText(/Waiting for capacity/, { selector: 'p.break-words' });
  const button = screen.getByRole('button', { name: 'Run 2 checks now' });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Stop remaining checks' })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Stop remaining checks' })[1]);
  await waitFor(() => expect(stopMaintenanceRun).toHaveBeenCalledWith('pending', { silent: true }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Stop remaining checks' })).toHaveLength(1));
  expect(button).toBeEnabled();
});

it('excludes known unavailable and N/A assessments from suggestions while allowing explicit reruns', async () => {
  const categories = [
    { id: 'typing', label: 'Typing', score: null, coverage: 'not-applicable', stale: false },
    { id: 'console-errors', label: 'Console errors', score: null, coverage: 'unavailable', assessedAt: '2026-09-01T00:00:00Z' },
  ];
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-3', status: 'running', steps: [] } });
  const { rerender } = render(<MemoryRouter><AppQualityRunner app={{ ...app, quality: { categories } }} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Loading runner status…')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  expect(screen.getAllByText(/No checks need evidence/)).not.toHaveLength(0);

  // The same unavailable coverage without an assessment means it has never run.
  rerender(<MemoryRouter><AppQualityRunner app={{ ...app, quality: { categories: [...categories,
    { id: 'security', label: 'Security', score: null, coverage: 'unavailable', assessedAt: null },
  ] } }} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['security'] }), { silent: true }));
  await findEnabledByLabelText('Checks');
  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'typing' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['typing'] }), { silent: true }));
  await findEnabledByLabelText('Checks');
  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'all' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run 3 checks now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['typing', 'console-errors', 'security'] }), { silent: true }));
});

it.each(['not-applicable', 'unavailable'])('re-offers stale %s evidence without forcing inapplicable checks', async coverage => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-5', status: 'running', steps: [] } });
  const categories = [
    { id: 'accessibility', label: 'Accessibility', score: null, coverage, stale: true, assessedAt: '2026-07-01T00:00:00Z' },
    { id: 'mobile-responsive', label: 'Mobile', score: null, coverage, stale: true, applicable: false, assessedAt: '2026-07-01T00:00:00Z' },
  ];
  render(<MemoryRouter><AppQualityRunner app={{ ...app, quality: { categories } }} /></MemoryRouter>);
  fireEvent.click(await findEnabledByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['accessibility'] }), { silent: true }));
  expect(startMaintenanceRun.mock.lastCall[0]).not.toHaveProperty('explicitCheck');
});

it('leaves audits that cannot apply to this repository out of batch runs, but runs one on request', async () => {
  const categories = [
    { id: 'security', label: 'Security', score: null, applicable: true },
    { id: 'accessibility', label: 'Accessibility', score: null, applicable: false, inapplicableReason: 'no user interface found in this repository' },
  ];
  startMaintenanceRun.mockResolvedValue({ run: { id: 'run-4', status: 'running', steps: [] } });
  render(<MemoryRouter><AppQualityRunner app={{ ...app, quality: { categories } }} /></MemoryRouter>);
  const missing = await findEnabledByRole('button', { name: 'Run now' });
  fireEvent.click(missing);
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['security'] }), { silent: true }));
  // A batch selection is never an explicit override.
  expect(startMaintenanceRun.mock.lastCall[0]).not.toHaveProperty('explicitCheck');
  await findEnabledByLabelText('Checks');
  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'all' } });
  expect(screen.getByRole('button', { name: 'Run now' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'accessibility' } });
  fireEvent.click(await findEnabledByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ taskTypes: ['accessibility'], explicitCheck: true }), { silent: true }));
});

it('leaves checks a running batch has not finished out of a new batch', async () => {
  const quality = { categories: ['security', 'ux', 'performance'].map(id => ({ id, label: id.toUpperCase(), score: null })) };
  getMaintenanceRuns.mockResolvedValue({ runs: [{ id: 'busy', appId: app.id, status: 'running',
    steps: ['security', 'ux'].map(id => ({ id, taskRef: { taskType: id } })), completed: { security: '2026-10-01T00:00:00Z' } }] });
  startMaintenanceRun.mockResolvedValue({ run: { id: 'next', appId: app.id, status: 'running',
    steps: ['security', 'performance'].map(id => ({ id, taskRef: { taskType: id } })) } });
  render(<MemoryRouter><AppQualityRunner app={{ ...app, quality }} /></MemoryRouter>);
  await screen.findByText('Left out: 1 already in another batch.');

  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'ux' } });
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  expect(screen.getByText('This check is already running or queued.')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Checks'), { target: { value: 'all' } });
  fireEvent.click(await findEnabledByRole('button', { name: 'Run 2 checks now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenCalledWith(expect.objectContaining({ taskTypes: ['security', 'performance'] }), { silent: true }));
  // The new batch now holds the rest, so nothing matching is left to start.
  expect((await screen.findAllByText('Every matching check is already in another batch.')).length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
});

it('explains a blocked check, and lets it run again once its batch is stopped', async () => {
  const held = { id: 'held', appId: app.id, status: 'running', steps: [{ id: 'step', taskRef: { taskType: 'security' } }],
    active: { stepId: 'step', taskType: 'security', status: 'blocked', taskId: 'task-example' }, reason: 'waiting for blocked task task-example' };
  getMaintenanceRuns.mockResolvedValue({ runs: [held] });
  stopMaintenanceRun.mockResolvedValue({ run: { ...held, status: 'stopped', reason: 'stopped by the user' } });
  render(<MemoryRouter initialEntries={['/apps/example/quality?qualityCheck=security']}><AppQualityRunner app={app} /></MemoryRouter>);
  expect(await screen.findByText(/This check is blocked in another batch/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Stop remaining checks' }));
  await findEnabledByRole('button', { name: 'Run now' });
});

it('does not start checks before it knows which ones other batches hold', async () => {
  getMaintenanceRuns.mockRejectedValueOnce(new Error('Offline'));
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: 'Run 2 checks now' })).toBeDisabled();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await findEnabledByRole('button', { name: 'Run 2 checks now' });
});

it('shows active, queued and held checks on the status card and stops only the selected batch', async () => {
  const running = { id: 'active', appId: app.id, status: 'running',
    steps: ['done', 'security', 'ux'].map(id => ({ id, taskRef: { taskType: id } })),
    completed: { done: '2026-10-01T00:00:00Z' }, active: { stepId: 'security', taskType: 'security', status: 'in_progress', agentId: 'agent-example', taskId: 'task-example' },
    reason: 'waiting for in progress task task-example' };
  const queued = { id: 'queued', appId: app.id, status: 'running',
    steps: ['performance', 'security'].map(id => ({ id, taskRef: { taskType: id } })),
    active: { stepId: 'performance', taskType: 'performance', status: 'queued' }, reason: 'Waiting for capacity' };
  const held = { id: 'held', appId: app.id, status: 'running',
    steps: [{ id: 'ux', taskRef: { taskType: 'ux' } }], reason: 'Enable UX in Schedule' };
  getMaintenanceRuns.mockResolvedValue({ runs: [running, queued, held,
    { ...queued, id: 'completed', status: 'completed' },
    { ...running, id: 'another-app', appId: 'app-2' },
  ] });
  let resolveStop;
  stopMaintenanceRun.mockImplementation(() => new Promise(resolve => { resolveStop = resolve; }));
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const card = within(screen.getByRole('region', { name: 'Quality status' }));
  await card.findByText('1 active · 4 pending');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  const batches = card.getAllByRole('listitem');
  expect(batches[0]).toHaveTextContent('Security · Active · 1/3 complete · 1 pending');
  expect(batches[1]).toHaveTextContent('Performance · Queued · 0/2 complete · 2 pending');
  expect(batches[2]).toHaveTextContent('UX · Waiting · 0/1 complete · 1 pending');
  expect(card.getByText('Waiting for capacity')).toBeInTheDocument();
  expect(card.queryByText(/task-example/)).not.toBeInTheDocument();
  expect(card.getByRole('link', { name: 'View active agent' })).toHaveAttribute('href', '/cos/agents/agent-example');
  expect(card.getAllByRole('listitem')).toHaveLength(3);

  fireEvent.click(within(card.getAllByRole('listitem')[1]).getByRole('button', { name: 'Stop remaining checks' }));
  expect(stopMaintenanceRun).toHaveBeenCalledExactlyOnceWith('queued', { silent: true });
  expect(card.getAllByRole('button', { name: 'Stop remaining checks' }).every(button => button.disabled)).toBe(true);
  await act(async () => resolveStop({ run: { ...queued, status: 'stopped' } }));
  expect(card.getByText('1 active · 2 pending')).toBeInTheDocument();
  expect(card.getAllByRole('listitem')).toHaveLength(2);
  expect(card.queryByText('Waiting for capacity')).not.toBeInTheDocument();
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(1);
  expect(startMaintenanceRun).not.toHaveBeenCalled();
});

it('shows status and stop failures on the top card without hiding outstanding checks', async () => {
  getMaintenanceRuns.mockRejectedValueOnce(new Error('Status unavailable'));
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const card = within(screen.getByRole('region', { name: 'Quality status' }));
  await card.findByText('Runner status is unavailable.');
  expect(card.queryByText('No checks in flight.')).not.toBeInTheDocument();
  const run = { id: 'pending', appId: app.id, status: 'running', steps: [{ id: 'security', taskRef: { taskType: 'security' } }] };
  getMaintenanceRuns.mockResolvedValue({ runs: [run] });
  fireEvent.click(card.getByRole('button', { name: 'Retry' }));
  await card.findByText('0 active · 1 pending');
  stopMaintenanceRun.mockRejectedValueOnce(new Error('Could not stop checks'));
  fireEvent.click(card.getByRole('button', { name: 'Stop remaining checks' }));
  expect(await card.findByRole('alert')).toHaveTextContent('Could not stop checks');
  expect(card.getByRole('button', { name: 'Stop remaining checks' })).toBeEnabled();
  expect(card.getByText('0 active · 1 pending')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('offers every enabled process provider regardless of subscription family, and hides disabled ones', async () => {
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await waitFor(() => expect(useProviderModels).toHaveBeenCalled());
  const { filter } = useProviderModels.mock.calls[0][0];
  expect(filter({ id: 'opencode-tui', enabled: true, type: 'tui' })).toBe(true);
  expect(filter({ id: 'codex', enabled: true, type: 'cli' })).toBe(true);
  expect(filter({ id: 'opencode-tui', enabled: false, type: 'tui' })).toBe(false);
});

it('refreshes matching maintenance events and recovers once per reconnect/reshow without polling', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const view = render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await act(async () => {});
  const card = within(screen.getByRole('region', { name: 'Quality status' }));
  expect(card.queryByRole('region', { name: 'Checks in flight' })).not.toBeInTheDocument();
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(1);

  getMaintenanceRuns.mockResolvedValue({ runs: [{ id: 'run-push', appId: app.id, status: 'running',
    steps: [{ id: 'security', taskRef: { taskType: 'security' } }], active: { stepId: 'security', taskType: 'security', status: 'running' } }] });
  await act(async () => socket.fire('cos:maintenance:updated', { appId: 'another-app' }));
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(1);
  await act(async () => socket.fire('cos:maintenance:updated', { appId: app.id }));
  expect(screen.getByRole('button', { name: 'Stop remaining checks' })).toBeInTheDocument();
  expect(card.getByText('1 active · 0 pending')).toBeInTheDocument();
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(2);

  getMaintenanceRuns.mockResolvedValue({ runs: [] });
  await act(async () => socket.fire('connect'));
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(3);
  expect(card.queryByRole('region', { name: 'Checks in flight' })).not.toBeInTheDocument();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    socket.fire('cos:maintenance:updated', { appId: app.id });
    socket.fire('connect');
  });
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(3);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(4);
  view.unmount();
  await act(async () => socket.fire('cos:maintenance:updated', { appId: app.id }));
  expect(getMaintenanceRuns).toHaveBeenCalledTimes(4);
  expect(socket.emit).toHaveBeenCalledWith('cos:unsubscribe');
});

it('discards a previous app read when the selected app changes', async () => {
  let resolveOld;
  getMaintenanceRuns.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  const view = render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await act(async () => {});
  const nextApp = { ...app, id: 'app-2' };
  getMaintenanceRuns.mockResolvedValue({ runs: [{ id: 'new-app-run', appId: nextApp.id, status: 'stopped', steps: [], reason: 'Current app result' }] });
  view.rerender(<MemoryRouter><AppQualityRunner app={nextApp} /></MemoryRouter>);
  await act(async () => {});
  await act(async () => resolveOld({ runs: [{ id: 'old-app-run', appId: app.id, status: 'running', steps: [], reason: 'Obsolete app result' }] }));
  expect(screen.getByText('Current app result', { selector: 'p.break-words' })).toBeInTheDocument();
  expect(screen.queryByText('Obsolete app result')).not.toBeInTheDocument();
});

it('keeps a start response when an older status request resolves afterwards', async () => {
  let resolveRead;
  startMaintenanceRun.mockResolvedValue({ run: { id: 'started', appId: app.id, status: 'running', steps: [] } });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await findEnabledByRole('button', { name: 'Run 2 checks now' });
  getMaintenanceRuns.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
  await act(async () => socket.fire('cos:maintenance:updated', { appId: app.id }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run 2 checks now' })));
  expect(screen.getByRole('button', { name: 'Stop remaining checks' })).toBeInTheDocument();
  await act(async () => resolveRead({ runs: [] }));
  expect(screen.getByRole('button', { name: 'Stop remaining checks' })).toBeInTheDocument();
});

it('defaults audit fixes to the saved policy and lets the user explicitly choose draft review', async () => {
  startMaintenanceRun.mockResolvedValue({ run: { id: 'draft-run', status: 'completed', steps: [] } });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  fireEvent.change(await findEnabledByLabelText('Mode'), { target: { value: 'fix' } });
  expect(screen.getByLabelText('Pull requests')).toHaveValue('inherit');
  fireEvent.click(await findEnabledByRole('button', { name: 'Run 2 checks now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'fix', prCompletion: 'inherit', claimBetweenAudits: false }), { silent: true }));
  fireEvent.change(await findEnabledByLabelText('Pull requests'), { target: { value: 'draft' } });
  fireEvent.click(await findEnabledByRole('button', { name: 'Run 2 checks now' }));
  await waitFor(() => expect(startMaintenanceRun).toHaveBeenCalledTimes(2));
  expect(startMaintenanceRun.mock.lastCall[0].prCompletion).toBe('draft');
});


it('explains extended Deep and preserves old evidence without offering legacy resume', async () => {
  const run = { id: 'deep-run', appId: app.id, status: 'stopped', auditDepth: 'deep', steps: [], reason: 'Budget exhausted',
    deepAudits: { step: { discoveryComplete: false, reviewedUnits: 0, totalUnits: 8, satisfiedPasses: 8, requiredPasses: 32, blockedUnits: 1, pendingCandidates: 2, deliveryComplete: false } } };
  getMaintenanceRuns.mockResolvedValue({ runs: [run] });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  expect(screen.getByLabelText('Audit depth')).toHaveValue('deep');
  expect(await screen.findByText(/8\/32 pass requirements/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Resume Deep audit' })).not.toBeInTheDocument();
  expect(screen.getByText(/Historical exhaustive audit/)).toBeInTheDocument();
  expect(screen.getByText(/thoroughly filing worthwhile findings as issues/)).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Deep — extended investigation and thorough issue filing' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'fix' } });
  expect(screen.getByText(/fixing multiple worthwhile issues in one run/)).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Deep — extended investigation and multiple fixes' })).toBeInTheDocument();
});

it('archives and restores history without dispatch, while keeping active runs visible', async () => {
  const old = { id: 'old', appId: app.id, status: 'stopped', auditDepth: 'deep', reason: 'Resume explicitly to continue.', steps: [], completed: { step: { success: false } } };
  const active = { id: 'active', appId: app.id, status: 'running', steps: [] };
  getMaintenanceRuns.mockResolvedValue({ runs: [old, active] });
  setMaintenanceRunArchived.mockImplementation(async (_id, _app, archived) => ({ run: { ...old, archivedAt: archived ? '2026-01-01' : null } }));
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Archive run history' }));
  await waitFor(() => expect(screen.queryByText(/Historical exhaustive/)).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Stop remaining checks' })).toBeInTheDocument();
  expect(screen.queryByText(/Resume explicitly/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'View archived runs (1)' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore run history' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore run history' })).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'View current runs' }));
  expect(screen.getByRole('button', { name: 'Archive run history' })).toBeInTheDocument();
  expect(setMaintenanceRunArchived).toHaveBeenNthCalledWith(1, 'old', app.id, true, { silent: true });
  expect(startMaintenanceRun).not.toHaveBeenCalled();
  expect(stopMaintenanceRun).not.toHaveBeenCalled();
});

it('does not show completed runs in current view, but displays running runs', async () => {
  const completedRun = { id: 'completed-1', appId: app.id, status: 'completed', steps: [{}, {}], reason: 'maintenance sequence complete' };
  const runningRun = { id: 'running-1', appId: app.id, status: 'running', steps: [{ id: 's1', taskRef: { taskType: 'ux' } }] };
  getMaintenanceRuns.mockResolvedValue({ runs: [runningRun, completedRun] });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Loading runner status…')).not.toBeInTheDocument());
  expect(screen.getByText(/Running · 1\/1 steps · UX/)).toBeInTheDocument();
  expect(screen.queryByText(/Completed · 2\/2 steps/)).not.toBeInTheDocument();
  expect(screen.queryByText(/maintenance sequence complete/)).not.toBeInTheDocument();
});

it('hides Retry while loading, shows it as a bordered button on load error, and styles runner actions for touch', async () => {
  let rejectLoad;
  getMaintenanceRuns.mockImplementationOnce(() => new Promise((_, reject) => { rejectLoad = reject; }));
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  expect(screen.getByText('Loading runner status…')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  await act(async () => {});

  await act(async () => rejectLoad(new Error('Offline')));
  const retryButton = await screen.findByRole('button', { name: 'Retry' });
  expect(retryButton).toHaveClass('border', 'pointer-coarse:min-h-11');

  const archivedButton = screen.getByRole('button', { name: /View archived runs/ });
  expect(archivedButton).toHaveClass('border', 'pointer-coarse:min-h-11');

  getMaintenanceRuns.mockResolvedValueOnce({ runs: [
    { id: 'run-stop', appId: app.id, status: 'stopped', steps: [] },
    { id: 'run-active', appId: app.id, status: 'running', steps: [] },
  ] });
  fireEvent.click(retryButton);
  expect(await screen.findByRole('button', { name: 'Archive run history' })).toHaveClass('border', 'pointer-coarse:min-h-11');
  expect(screen.getByRole('button', { name: 'Stop remaining checks' })).toHaveClass('border', 'pointer-coarse:min-h-11');
});

it('shows an inline reason beside the disabled Run CTA when unavailable or unconfigured', async () => {
  const { rerender } = render(<MemoryRouter><AppQualityRunner app={{ id: 'app-1', quality: { unavailable: true, categories: [{ id: 'security', label: 'Security', score: null }] } }} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Loading runner status…')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  expect(screen.getByText(/Quality data is unavailable/)).toBeInTheDocument();

  useProviderModels.mockReturnValueOnce({ providers: [], selectedProviderId: '', selectedModel: '', availableModels: [], loading: false });
  rerender(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: 'Run 2 checks now' })).toBeDisabled();
  expect(screen.getByText(/Select a provider and model/)).toBeInTheDocument();
});

it('surfaces provider load failure with a working retry', async () => {
  const retry = vi.fn();
  useProviderModels.mockReturnValue({ providers: [], selectedProviderId: '', selectedModel: '', availableModels: [], loading: false, error: new Error('x'), retry });
  render(<MemoryRouter><AppQualityRunner app={app} /></MemoryRouter>);
  await act(async () => {});
  expect(useProviderModels).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
  expect(screen.getAllByText('Providers could not be loaded.').length).toBeGreaterThan(0);
  expect(screen.queryByText('Select a provider and model to run checks.')).toBeNull();
  const alert = screen.getAllByRole('alert').find(el => el.textContent.includes('Providers could not be loaded.'));
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalled();
});

it('dismisses a launch error from the checks-in-flight status', async () => {
  useProviderModels.mockReturnValue({ providers: [], selectedProviderId: 'codex', selectedModel: 'gpt-5', availableModels: [], loading: false });
  startMaintenanceRun.mockRejectedValue(new Error('launch failed'));
  render(<MemoryRouter><AppQualityRunner app={app}>{(controls, status) => <><div data-testid="drawer">{controls}</div><div data-testid="status">{status}</div></>}</AppQualityRunner></MemoryRouter>);
  fireEvent.click(await findEnabledByRole('button', { name: 'Run 2 checks now' }));
  const status = screen.getByTestId('status');
  expect(await within(status).findByText('launch failed')).toBeTruthy();
  fireEvent.click(within(status).getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('launch failed')).toBeNull();
});

it('shows an empty state for archived runs', async () => {
  useProviderModels.mockReturnValue({ providers: [], selectedProviderId: 'codex', selectedModel: 'gpt-5', availableModels: [], loading: false });
  render(<MemoryRouter initialEntries={['/x?qualityHistory=archived']}><AppQualityRunner app={app} /></MemoryRouter>);
  expect(await screen.findByText('No archived runs yet.')).toBeTruthy();
});
