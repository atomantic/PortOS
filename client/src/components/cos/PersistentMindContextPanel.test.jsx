import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import PersistentMindContextPanel from './PersistentMindContextPanel';
import { getPersistentMindReflection, rehearseMindResponsibilities, updateCosConfig } from '../../services/apiAgents.js';

vi.mock('../../services/apiAgents.js', () => ({
  getPersistentMindReflection: vi.fn(),
  updateCosConfig: vi.fn(),
  rehearseMindResponsibilities: vi.fn(),
}));
// An uncontrolled input stands in for the maintainer draft: it keeps its DOM value only while mounted.
vi.mock('./PersistentMindMaintainerControls', () => ({ default: () => <input aria-label="Maintainer draft" /> }));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: socket }));
const handlers = new Map();
const emitServer = (event, payload) => handlers.get(event)?.forEach(handler => handler(payload));
const source = { id: 'example-source', version: 3, content: '  Exact source wording.  ', status: 'active', protection: 'standard' };

const renderContext = (data = { memories: [], prompt: {}, preview: {} }) =>
  render(<MemoryRouter><PersistentMindContextPanel context={{ data }} view="inspect" /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  socket.on.mockImplementation((event, handler) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
  });
  socket.off.mockImplementation((event, handler) => handlers.get(event)?.delete(handler));
  getPersistentMindReflection.mockResolvedValue({ state: 'pending', source, inspected: null });
});

it('shows inspect-only pending prose, then its real provenance and lesson after a persisted memory review', async () => {
  const { unmount } = renderContext();
  expect(await screen.findByText('Pending · optional', { exact: false })).toBeInTheDocument();
  expect(screen.getByText('Exact source wording.').textContent).toBe(source.content);
  expect(screen.getByRole('link', { name: 'Source memory' })).toHaveAttribute('href', '/cos/memory/example-source');
  expect(screen.queryByRole('button', { name: /review|retire|archive/i })).not.toBeInTheDocument();
  const reviewed = { ...source, lastReview: { expectedVersion: 3, latestVerdict: 'learn', outcomes: { learn: {
    expectedVersion: 3, verdict: 'learn', lessonId: 'example-lesson', lesson: 'The mind wrote this lesson.',
    providerId: 'example-provider', model: 'example-model', reviewedAt: '2026-01-01T12:00:00.000Z'
  } } } };
  getPersistentMindReflection.mockResolvedValue({ state: 'empty', source: null, inspected: reviewed });
  await act(async () => {
    for (const kind of ['wake', 'model', 'thought', 'reply', 'completion', 'mind.capability.result']) {
      emitServer('cos:mind:event', { kind, data: {} });
    }
  });
  expect(getPersistentMindReflection).toHaveBeenCalledTimes(1);
  await act(async () => emitServer('cos:mind:event', { kind: 'mind.capability.result', data: { memoryReview: { memoryId: source.id } } }));
  expect(getPersistentMindReflection).toHaveBeenCalledTimes(2);
  expect(await screen.findByText('Settled · learn', { exact: false })).toBeInTheDocument();
  expect(screen.getByText(/example-provider \/ example-model/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Linked lesson' })).toHaveAttribute('href', '/cos/memory/example-lesson');
  expect(getPersistentMindReflection).toHaveBeenLastCalledWith(expect.objectContaining({ silent: true }));
  unmount();
  expect(handlers.get('cos:mind:event').size).toBe(0);
  expect(handlers.get('cos:memory:updated').size).toBe(0);
});

it('distinguishes a store failure from an honest empty reflection', async () => {
  getPersistentMindReflection.mockResolvedValue({ state: 'unavailable', source: null });
  renderContext();
  expect(await screen.findByText('Reflection unavailable')).toBeInTheDocument();
  expect(screen.queryByText('No eligible memory awaiting reflection.')).not.toBeInTheDocument();
  getPersistentMindReflection.mockResolvedValue({ state: 'empty', source: null });
  await act(async () => emitServer('cos:memory:updated', { id: source.id }));
  await waitFor(() => expect(screen.getByText('No eligible memory awaiting reflection.')).toBeInTheDocument());
});

it('shows the mind-authored continuation note read-only with factual provenance', async () => {
  getPersistentMindReflection.mockResolvedValue({ state: 'empty', source: null });
  renderContext({ memories: [], prompt: {}, preview: { continuationNote: {
    state: 'omitted-budget', memoryId: 'note-1', version: 2, content: 'Next: read the reply.', updatedAt: '2026-01-02T00:00:00.000Z',
    provenance: { turnId: 'turn-7', providerId: 'provider-b', model: 'model-b', at: '2026-01-02T00:00:00.000Z' },
  } } });
  const note = (await screen.findByRole('heading', { name: 'Continuation note' })).closest('section');
  expect(note).toHaveTextContent('Next: read the reply.');
  expect(note).toHaveTextContent('provider-b / model-b');
  expect(note).toHaveTextContent('turn turn-7');
  expect(note).toHaveTextContent('Omitted from this context');
  expect(note.querySelector('textarea, input, select, button')).toBeNull();
});

it('does not attribute an unattested note to the mind', async () => {
  getPersistentMindReflection.mockResolvedValue({ state: 'empty', source: null });
  renderContext({ memories: [], prompt: {}, preview: { continuationNote: {
    state: 'included', memoryId: 'note-1', version: 1, content: 'Legacy text', updatedAt: null, provenance: null,
  } } });
  const note = (await screen.findByRole('heading', { name: 'Continuation note' })).closest('section');
  expect(note).toHaveTextContent('Author unknown');
  expect(note).not.toHaveTextContent('Written by the mind');
});

it('renders the context window breakdown bar, provenance badges and pin notice', async () => {
  getPersistentMindReflection.mockResolvedValue({ state: 'empty', source: null });
  renderContext({
    memories: [], prompt: {}, preview: {},
    breakdown: {
      contextUsed: 9000, contextMax: 10000, contextPercent: 92, highOccupancy: true,
      occupancySource: 'local_estimate', windowSource: 'pinned',
      pinnedWindow: 10000, advertisedWindow: 131072, pinDisagreesWithAdvertised: true, promptCache: null,
      categories: [
        { id: 'identity', label: 'Identity', tokens: 100, percent: 1 },
        { id: 'tool_definitions', label: 'Tool definitions', tokens: 800, percent: 8, detail: [{ id: 'recipes', label: 'recipes', tokens: 700, tools: 2 }] },
        { id: 'free', label: 'Free headroom', tokens: 0, percent: 0 },
      ],
    },
  });
  expect(await screen.findByText('Estimated')).toBeInTheDocument();
  expect(screen.getByText('Pinned window')).toBeInTheDocument();
  expect(screen.getByText(/differs from the model's advertised window/)).toBeInTheDocument();
  expect(screen.getByText('Context window nearly full')).toBeInTheDocument();
  expect(screen.getAllByText('Tool definitions').length).toBeGreaterThan(0);
  expect(screen.getByText(/recipes \(2 tools\)/)).toBeInTheDocument();
});

it('reconciles reflection on memory and config changes, reconnect and reshow', async () => {
  const { unmount } = renderContext();
  await screen.findByText('Pending · optional', { exact: false });
  expect(getPersistentMindReflection).toHaveBeenCalledTimes(1);

  for (const event of ['cos:memory:created', 'cos:memory:updated', 'cos:memory:deleted', 'cos:config:changed', 'connect']) {
    const before = getPersistentMindReflection.mock.calls.length;
    await act(async () => emitServer(event, { id: source.id }));
    expect(getPersistentMindReflection).toHaveBeenCalledTimes(before + 1);
  }

  const before = getPersistentMindReflection.mock.calls.length;
  const show = async (value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  };
  try {
    await show('hidden');
    await act(async () => emitServer('cos:config:changed'));
    expect(getPersistentMindReflection).toHaveBeenCalledTimes(before);
    await show('visible');
    expect(getPersistentMindReflection).toHaveBeenCalledTimes(before + 1);
    unmount();
    await act(async () => emitServer('connect'));
    expect(getPersistentMindReflection).toHaveBeenCalledTimes(before + 1);
  } finally {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  }
});

it('lets the user pick an operator role without activating Mind or granting access', async () => {
  const onOpenProfile = vi.fn();
  const onOpenTools = vi.fn();
  const data = {
    playbook: { mode: 'default', customInstructions: 'Keep my existing instructions.' },
    playbookCatalog: [{ id: 'default', label: 'Default' }, { id: 'instance-operator', label: 'Instance operator' }],
  };
  const refetch = vi.fn().mockResolvedValue(undefined);
  updateCosConfig.mockResolvedValue({});
  render(<MemoryRouter><PersistentMindContextPanel limits={{ playbook: 6000, identity: 4000, instructions: 12000 }} context={{ data, refetch }} view="role"
    onOpenTools={onOpenTools} onOpenProfile={onOpenProfile} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('radio', { name: 'Run this PortOS instance' }));
  expect(screen.getByLabelText('Extra playbook notes')).toHaveValue('');
  fireEvent.click(screen.getByRole('radio', { name: 'Use my own instructions' }));
  expect(screen.getByLabelText('Extra playbook notes')).toHaveValue('Keep my existing instructions.');
  fireEvent.click(screen.getByRole('radio', { name: 'Run this PortOS instance' }));
  expect(updateCosConfig).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save playbook' }));
  await waitFor(() => expect(refetch).toHaveBeenCalled());
  expect(updateCosConfig).toHaveBeenCalledExactlyOnceWith({
    persistentMindPlaybook: { schemaVersion: 1, mode: 'instance-operator', customInstructions: '' },
  }, { silent: true });
  fireEvent.click(screen.getByRole('button', { name: 'Open AI profile' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review tools' }));
  expect(onOpenProfile).toHaveBeenCalledOnce();
  expect(onOpenTools).toHaveBeenCalledOnce();
});

it('rehearses the responsibility without enabling it, and saves only the explicit selection', async () => {
  const id = 'scheduled-failures';
  const label = 'Investigate failed scheduled tasks';
  rehearseMindResponsibilities.mockResolvedValue({ status: 'available', total: 1, rows: [
    { taskType: 'branch-reconcile', appId: 'example-app', category: 'task-blocked', parked: true, recovery: 'in_progress' },
  ] });
  updateCosConfig.mockResolvedValue({});
  const data = {
    playbook: { mode: 'default', customInstructions: '' },
    playbookCatalog: [{ id: 'default', label: 'Default' }, { id: 'portos-maintainer', label: 'PortOS Maintainer', responsibilities: [id] }],
    responsibilitiesCatalog: [{ id, label, evidence: 'Recent failures.', action: 'Follow existing recovery.' }],
  };
  render(<MemoryRouter><PersistentMindContextPanel limits={{ playbook: 6000, identity: 4000, instructions: 12000 }} view="role" context={{ data, refetch: vi.fn() }} /></MemoryRouter>);
  const control = screen.getByRole('switch', { name: label });
  expect(control).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Rehearse scheduled failures' }));
  expect(await screen.findByText(/Recovery running/)).toBeInTheDocument();
  expect(control).not.toBeChecked();
  expect(updateCosConfig).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('radio', { name: 'PortOS Maintainer' }));
  expect(control).toBeChecked();
  fireEvent.click(control);
  expect(control).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save playbook' }));
  await waitFor(() => expect(updateCosConfig).toHaveBeenCalledWith({
    persistentMindPlaybook: { schemaVersion: 1, mode: 'portos-maintainer', customInstructions: '', responsibilities: [] },
  }, { silent: true }));
});


it('surfaces the playbook save bar for responsibility-only edits and clears it after saving', async () => {
  const id = 'scheduled-failures';
  const label = 'Investigate failed scheduled tasks';
  const data = {
    playbook: { mode: 'default', responsibilities: [] },
    responsibilitiesCatalog: [{ id, label }],
  };
  const savedPlaybook = { schemaVersion: 1, mode: 'default', customInstructions: '', responsibilities: [id] };
  updateCosConfig.mockResolvedValue({ persistentMindPlaybook: savedPlaybook });
  const refetch = vi.fn();
  function Context() {
    const [current, updateData] = useState(data);
    return <PersistentMindContextPanel limits={{ playbook: 6000 }} view="role" context={{ data: current, refetch, updateData }} />;
  }
  render(<MemoryRouter><Context /></MemoryRouter>);
  const control = screen.getByRole('switch', { name: label });
  const save = screen.getByRole('button', { name: 'Save playbook' });

  expect(save).toBeDisabled();
  fireEvent.click(control);
  expect(save).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');
  expect(save.parentElement).toHaveClass('sticky', 'bottom-0');

  fireEvent.click(control);
  expect(save).toBeDisabled();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();

  fireEvent.click(control);
  fireEvent.click(save);
  expect(updateCosConfig).toHaveBeenCalledExactlyOnceWith({
    persistentMindPlaybook: savedPlaybook,
  }, { silent: true });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save playbook' })).toBeDisabled());
  expect(control).toBeChecked();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it('only enables prompt saving for valid changes', () => {
  render(<MemoryRouter><PersistentMindContextPanel limits={{ playbook: 6, identity: 4, instructions: 12 }} view="identity" context={{ data: { prompt: {}, playbook: {} } }} /></MemoryRouter>);
  const input = screen.getByRole('textbox', { name: 'Identity' });
  const save = screen.getByRole('button', { name: 'Save prompt' });
  expect(save).toBeDisabled();
  fireEvent.change(input, { target: { value: '1234' } });
  expect(save).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');
  fireEvent.change(input, { target: { value: '' } });
  expect(save).toBeDisabled();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  fireEvent.change(input, { target: { value: '12345' } });
  expect(input).toHaveValue('12345');
  expect(screen.getByText('5 / 4 · 1 character over the limit')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save prompt' })).toBeDisabled();
});

it('keeps the maintainer draft while the context view switches away and back', () => {
  const Harness = () => {
    const [view, setView] = useState('role');
    return <MemoryRouter><PersistentMindContextPanel context={{ data: { memories: [], prompt: {}, preview: {} } }} view={view} onViewChange={setView} /></MemoryRouter>;
  };
  render(<Harness />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Maintainer draft' }), { target: { value: 'unsaved edit' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Inspect context' }));
  expect(screen.getByRole('textbox', { name: 'Maintainer draft', hidden: true })).not.toBeVisible();
  fireEvent.click(screen.getByRole('tab', { name: 'Role & playbook' }));
  expect(screen.getByRole('textbox', { name: 'Maintainer draft' })).toHaveValue('unsaved edit');
});
