import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderView, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { formatDateTime } from '../../lib/formatters.js';
import JevIntegrations from './JevIntegrations';
import { getJevPolicy, updateJevPolicy } from '../../services/apiLocalLlm.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../services/apiLocalLlm.js', () => ({
  getJevPolicy: vi.fn(),
  updateJevPolicy: vi.fn(),
}));
const feature = vi.hoisted(() => ({ id: 'decision-classifiers', enabled: false }));
vi.mock('../../hooks/useInstanceFeatures', () => ({
  useInstanceFeatures: () => ({ features: [feature], error: null }),
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../services/socket';
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const policy = { scopeAdherenceEnabled: true, sources: {
  'github-issue': { jevMode: 'off', jevMinMargin: null },
  'github-notification': { jevMode: 'off', jevMinMargin: null },
  email: { jevMode: 'prefer', jevMinMargin: 0.3 },
  'stacker-news': { jevMode: 'only', jevMinMargin: null },
} };
beforeEach(() => {
  vi.clearAllMocks();
  feature.enabled = false;
  getJevPolicy.mockResolvedValue(policy);
});

describe('Jev integration management', () => {
  it('shows the most common skip only for stale or never asked enabled integrations', async () => {
    feature.enabled = true;
    const ago = hours => new Date(Date.now() - hours * 3600000).toISOString();
    const registry = {
      'memory-worth-extracting': { label: 'Memory gate', options: [] },
      recent: { label: 'Recently asked', source: 'email', options: [] },
      stale: { label: 'Stale', source: 'github-issue', options: [] },
      disabled: { label: 'Inactive', source: 'stacker-news', options: [] },
      legacy: { label: 'Previous observations', options: [] },
    };
    const decisions = [
      { decisionId: 'memory-worth-extracting', notAsked: { 'no-chat-answer': 2 }, lastChatSkip: 'classifier-unassigned' },
      { decisionId: 'recent', lastAskedAt: ago(47), notAsked: { 'feature-off': 3 } },
      { decisionId: 'stale', lastAskedAt: ago(48), notAsked: { 'feature-off': 3, 'engine-unavailable': 6 } },
      { decisionId: 'disabled', notAsked: { 'input-over-limit': 9 } },
      { decisionId: 'legacy', observed: 1 },
    ];
    getJevPolicy.mockResolvedValue({ ...policy, sources: { ...policy.sources, 'stacker-news': { jevMode: 'disabled' } } });
    render(<JevIntegrations registry={registry} decisions={decisions} />);
    expect(await screen.findByText(/No memory classifier was assigned/)).toHaveTextContent('no chat answer (2)');
    expect(screen.getByText(/no engine was available/)).toHaveTextContent('(6)');
    expect(screen.getAllByText(/Most common skip/)).toHaveLength(2);
    expect(screen.getByText('Last asked: time unknown')).toBeInTheDocument();
    expect(screen.getAllByText('Last asked: never')).toHaveLength(2);
    expect(screen.getByText(`Last asked: ${formatDateTime(decisions[1].lastAskedAt)}`)).toBeInTheDocument();
  });

  it('distinguishes enablement from residency, displays definitions, and saves explicit disabling', async () => {
    let finishSave;
    updateJevPolicy.mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
    render(<JevIntegrations status={{ ready: true, resident: false }} registry={{ example: {
      label: 'Example question', minMargin: 0.2, profile: 'accurate', question: 'Is this an example?',
      options: [{ value: 'yes', hypothesis: 'Example hypothesis.', choice: 'yes: it is an example' }, { value: 'no', hypothesis: 'Counter hypothesis.' }],
    } }} />);
    const control = await screen.findByLabelText('Issue replies and forge maintenance');
    await waitFor(() => expect(control).toBeEnabled());
    expect(screen.getByRole('status')).toHaveTextContent('Integrations: disabled. Runtime: installed, idle.');
    expect(control).toHaveValue('off');
    expect(screen.getByText(/Example hypothesis/)).toBeInTheDocument();
    // Both engines' wording for a decision is shown; a definition without Laya wording shows none.
    expect(screen.getByText('Fast Local Model question: Is this an example?')).toBeInTheDocument();
    expect(screen.getAllByText(/^Fast Local Model choice:/).map(node => node.textContent)).toEqual(['Fast Local Model choice: yes: it is an example']);
    // The fixed decisions are `accurate`: Fast Local Model is compared with chat on them and never answers.
    expect(screen.getByText('Fast Local Model is measured on this decision and does not answer it.')).toBeInTheDocument();
    fireEvent.change(control, { target: { value: 'disabled' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ sources: { 'github-issue': { jevMode: 'disabled' } } }, { silent: true });
    expect(control).toBeDisabled();
    getJevPolicy.mockResolvedValue({ ...policy, sources: { ...policy.sources, 'github-issue': { jevMode: 'disabled' } } });
    finishSave(await getJevPolicy());
    await waitFor(() => expect(control).toHaveValue('disabled'));
    // The feature toggle lives in the Decision Classifiers page header, not in an engine panel.
    expect(screen.queryByRole('button', { name: /integrations/i })).not.toBeInTheDocument();
  });

  it('lists GitHub notification sorting in shadow and saves a change to that source alone', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, sources: { ...policy.sources, 'github-notification': { jevMode: 'prefer', jevMinMargin: null } } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('GitHub notification Assist sorting');
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveValue('off');
    expect(control.selectedOptions[0]).toHaveTextContent('Shadow');
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ sources: { 'github-notification': { jevMode: 'prefer' } } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByLabelText('Issue replies and forge maintenance')).toHaveValue('off');
  });

  it('shows the importer auto-detect in shadow until the operator chooses, and saves only that mode', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, decisionModes: { 'importer-content-type': 'prefer' } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Importer content-type auto-detect');
    await waitFor(() => expect(control).toBeEnabled());
    // A policy read with no stored mode is shadow: the chat model keeps answering.
    expect(control).toHaveValue('shadow');
    expect(screen.getByText('The chat model detects the content type; the classifier is compared afterwards.')).toBeInTheDocument();
    expect([...control.options].map(option => option.value)).toEqual(['disabled', 'shadow', 'prefer']);
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ decisionModes: { 'importer-content-type': 'prefer' } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByText('The classifier answers without a chat call; chat answers when it abstains or cannot run.')).toBeInTheDocument();
  });

  it('keeps the Brain second opinion in shadow until the operator opts in to holding disputed captures', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, decisionModes: { 'brain-destination': 'prefer' } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Brain capture second opinion');
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveValue('shadow');
    expect(screen.getByText('The chat classifier files captures; the classifier is compared afterwards and changes nothing.')).toBeInTheDocument();
    // The acting option is named by what it does.
    expect([...control.options].map(option => [option.value, option.textContent])).toEqual([
      ['disabled', 'Disabled'], ['shadow', 'Shadow'], ['prefer', 'Hold disputed captures for review'],
    ]);
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ decisionModes: { 'brain-destination': 'prefer' } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByText(/the capture waits in Needs Review with both destinations named/)).toBeInTheDocument();
    // The Importer's mode is its own.
    expect(screen.getByLabelText('Importer content-type auto-detect')).toHaveValue('shadow');
  });

  it('keeps the memory extraction gate in shadow until the operator opts in to skipping routine reports', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, decisionModes: { 'memory-worth-extracting': 'prefer' } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Agent memory extraction gate');
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveValue('shadow');
    expect(screen.getByText('Extraction runs as before; the classifier is compared with whether it stored a memory.')).toBeInTheDocument();
    // The acting option is named by what it does, and its consequence says what is lost.
    expect([...control.options].map(option => [option.value, option.textContent])).toEqual([
      ['disabled', 'Disabled'], ['shadow', 'Shadow'], ['prefer', 'Skip extraction for routine reports'],
    ]);
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ decisionModes: { 'memory-worth-extracting': 'prefer' } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByText(/A skipped run is never retried/)).toBeInTheDocument();
  });

  it('keeps unrecognized agent failures on the retry until the operator opts in to blocking, and says the public-action signal has no setting', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, decisionModes: { 'agent-failure-class': 'prefer' } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Unrecognized agent failures');
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveValue('shadow');
    expect(screen.getByText('A failure no rule recognizes is retried as before; the classifier is compared afterwards and changes nothing.')).toBeInTheDocument();
    // The acting option is named by what it does.
    expect([...control.options].map(option => [option.value, option.textContent])).toEqual([
      ['disabled', 'Disabled'], ['shadow', 'Shadow'], ['prefer', 'Block instead of retrying'],
    ]);
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ decisionModes: { 'agent-failure-class': 'prefer' } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByText(/the task is blocked and an investigation is filed/)).toBeInTheDocument();
    // Measured only: there is no control for the public-action signal.
    expect(screen.getByText(/has no setting: it never holds or releases a task/)).toBeInTheDocument();
    expect(document.getElementById('jev-decision-task-acts-in-public')).toBeNull();
  });

  it('keeps POST drill word scoring on the chat model until the operator opts in, and names the wait prefer adds', async () => {
    updateJevPolicy.mockResolvedValue({ ...policy, decisionModes: { 'post-item-validity': 'prefer' } });
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Brain Training drill word scoring');
    await waitFor(() => expect(control).toBeEnabled());
    expect(control).toHaveValue('shadow');
    expect(screen.getByText(/The chat model judges every answer; after the score is shown/)).toBeInTheDocument();
    fireEvent.change(control, { target: { value: 'prefer' } });
    expect(updateJevPolicy).toHaveBeenCalledWith({ decisionModes: { 'post-item-validity': 'prefer' } }, { silent: true });
    await waitFor(() => expect(control).toHaveValue('prefer'));
    expect(screen.getByText(/about a third of a second each/)).toBeInTheDocument();
  });

  it('keeps the saved setting and reports failed writes', async () => {
    updateJevPolicy.mockRejectedValue(new Error('offline'));
    render(<JevIntegrations />);
    const control = await screen.findByLabelText('Issue / PR scope adherence');
    await waitFor(() => expect(control).toBeEnabled());
    fireEvent.change(control, { target: { value: 'disabled' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
    expect(control).toHaveValue('enabled');
  });
});

it('updates policy from events without polling and reconciles once on reconnect and tab show', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const view = render(<JevIntegrations />);
  await act(async () => {});
  const control = screen.getByLabelText('Issue / PR scope adherence');
  expect(control).toHaveValue('enabled');
  expect(getJevPolicy).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(90000); });
  expect(getJevPolicy).toHaveBeenCalledTimes(1);
  getJevPolicy.mockResolvedValue({ ...policy, scopeAdherenceEnabled: false });
  await act(async () => { socket.emit('jev:policy', {}); });
  expect(control).toHaveValue('disabled');
  expect(getJevPolicy).toHaveBeenCalledTimes(2);
  await act(async () => { socket.emit('connect'); });
  expect(getJevPolicy).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue('hidden');
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { socket.emit('jev:policy', {}); socket.emit('connect'); });
  expect(getJevPolicy).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(getJevPolicy).toHaveBeenCalledTimes(4);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(getJevPolicy).toHaveBeenCalledTimes(4);
  getJevPolicy.mockRejectedValue(new Error('Settings unavailable'));
  await act(async () => { socket.emit('jev:policy', {}); });
  expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh');
  expect(control).toBeDisabled();
  getJevPolicy.mockResolvedValue(policy);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
  expect(control).toBeEnabled();
  expect(control).toHaveValue('enabled');
  view.unmount();
  const reads = getJevPolicy.mock.calls.length;
  await act(async () => { socket.emit('jev:policy', {}); socket.emit('connect'); });
  expect(getJevPolicy).toHaveBeenCalledTimes(reads);
});

it('keeps the saved response when an older event read finishes later', async () => {
  render(<JevIntegrations />);
  const control = screen.getByLabelText('Issue / PR scope adherence');
  await waitFor(() => expect(control).toBeEnabled());
  let finishRead;
  getJevPolicy.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  await act(async () => { socket.emit('jev:policy', {}); });
  updateJevPolicy.mockResolvedValue({ ...policy, scopeAdherenceEnabled: false });
  await act(async () => { fireEvent.change(control, { target: { value: 'disabled' } }); });
  expect(control).toHaveValue('disabled');
  await act(async () => { finishRead(policy); });
  expect(control).toHaveValue('disabled');
});
