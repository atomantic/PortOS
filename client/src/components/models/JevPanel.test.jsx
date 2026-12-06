import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../services/apiLocalLlm.js', () => ({
  getJevStatus: vi.fn(),
  getJevDecisionStats: vi.fn(),
  installJev: vi.fn(),
  cancelJevInstall: vi.fn(),
  cancelJevTraining: vi.fn(),
  scoreJev: vi.fn(),
  unloadJev: vi.fn(),
  getJevHeads: vi.fn(),
  trainJevHead: vi.fn(),
  adoptJevHead: vi.fn(),
  discardJevHead: vi.fn(),
}));
vi.mock('../../hooks/useInstanceFeatures', () => ({ useInstanceFeatures: () => ({ features: [{ id: 'decision-classifiers', enabled: false }] }) }));
vi.mock('./JevIntegrations', () => ({ default: () => <div>Integration controls</div> }));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  const bus = new EventEmitter();
  bus.on = vi.fn(bus.on.bind(bus));
  bus.off = vi.fn(bus.off.bind(bus));
  return { default: bus };
});
vi.mock('../ui/Toast');

import {
  adoptJevHead,
  cancelJevInstall,
  cancelJevTraining,
  discardJevHead,
  getJevDecisionStats,
  getJevHeads,
  getJevStatus,
  installJev,
  scoreJev,
  trainJevHead,
  unloadJev,
} from '../../services/apiLocalLlm.js';
import socket from '../../services/socket';
import JevPanel from './JevPanel';
import toast from '../ui/Toast';
import { MemoryRouter, Routes, Route } from '../../lib/router/index.js';
let initialView = 'try';

const stages = (ready) => [
  { id: 'python', label: 'Host Python', description: 'A Python interpreter.', ready: true },
  { id: 'venv', label: 'Dedicated jev runtime', description: 'A private virtualenv.', ready },
  { id: 'packages', label: 'Scorer packages', description: 'Pinned scorer imports.', ready },
  { id: 'model', label: 'Pinned model snapshot', description: 'The pinned subfolder files.', ready },
];

const status = (overrides = {}) => ({
  id: 'openjev-qwen3.5-4b-nli',
  name: 'OpenJEV Qwen3.5 4B NLI',
  sourceUrl: 'https://huggingface.co/AlexWortega/openjev',
  ready: false,
  pythonAvailable: true,
  setupState: 'not-installed',
  port: 5566,
  resident: false,
  stages: stages(false),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  getJevStatus.mockResolvedValue(status());
  getJevDecisionStats.mockResolvedValue({ updatedAt: null, decisions: [] });
  installJev.mockResolvedValue({ ok: true, ready: true });
  cancelJevInstall.mockResolvedValue({ cancelled: true });
  cancelJevTraining.mockResolvedValue({ cancelled: true });
  unloadJev.mockResolvedValue({ unloaded: true });
  getJevHeads.mockResolvedValue({ heads: [], training: false });
  trainJevHead.mockResolvedValue({ ok: true });
  adoptJevHead.mockResolvedValue({ adopted: true });
  discardJevHead.mockResolvedValue({ ok: true, removed: true });
});

/** A described head as `GET /jev/heads` returns one. */
const headRow = (overrides = {}) => ({
  decisionId: 'scope-adherence',
  adopted: false,
  ok: true,
  architecture: 'linear',
  metrics: { trained: 0.71, stockZeroShot: 0.58, majorityClass: 0.52, goldSize: 40, trainSize: 120 },
  corpusHash: 'deadbeefcafe0001',
  corpusSources: ['merged-pr'],
  trainedAt: '2026-09-19T00:00:00.000Z',
  baseRevision: 'abc123',
  compatible: true,
  beatsBaselines: true,
  blocker: null,
  ...overrides,
});

const renderPanel = async () => {
  render(<MemoryRouter initialEntries={['/models/decision-classifiers/jev/' + initialView]}><Routes>
    <Route path="/models/decision-classifiers/jev/:taskView?" element={<JevPanel />} />
  </Routes></MemoryRouter>);
  const heading = await screen.findByRole('heading', { name: 'jev decision scorer' });
  expect(heading).toBeInTheDocument();
  expect(screen.getByTestId('jev-card')).toHaveAttribute('aria-labelledby', heading.id);
  // Read from the one decision-classifiers feature; a renamed id would read "unknown".
  expect(screen.getByText(/Integrations: disabled\./)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText('Checking status…')).not.toBeInTheDocument());
};

describe('JevPanel install', () => {
  beforeEach(() => { initialView = 'setup'; });
  it('shows four stages and no Hugging Face token step — openjev is ungated', async () => {
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('jev-stage-model')).toBeInTheDocument());
    expect(screen.getAllByTestId(/^jev-stage-/)).toHaveLength(4);
    expect(screen.queryByTestId('jev-stage-huggingface-token')).not.toBeInTheDocument();
  });

  it('shows the Python 3.11 requirement in the fallback setup checklist', async () => {
    getJevStatus.mockResolvedValue(status({ stages: [] }));
    await renderPanel();
    expect(await screen.findByText('Python 3.11 or newer, with a supported PyTorch wheel for this machine.')).toBeInTheDocument();
  });

  it.each([true, false])('does not offer repair or install when healthy with resident=%s', async (resident) => {
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', resident }));
    await renderPanel();
    expect(await screen.findByText('Installed from the pinned model revision.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^(repair|install) jev$/i })).not.toBeInTheDocument();
  });

  it('offers repair for a partial setup and blocks installation without host Python', async () => {
    getJevStatus.mockResolvedValue(status({ setupState: 'incomplete' }));
    await renderPanel();
    expect(await screen.findByRole('button', { name: 'Repair jev' })).toBeEnabled();

    getJevStatus.mockResolvedValue(status({ pythonAvailable: false }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh status' })); });
    expect(await screen.findByRole('button', { name: 'Install jev' })).toBeDisabled();
  });

  it('marks the live install stage from jev progress frames and ignores other scopes', async () => {
    let settle;
    installJev.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await renderPanel();
    const handler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')[1];
    fireEvent.click(await screen.findByRole('button', { name: 'Install jev' }));

    // A Prompt Guard frame must not drive this panel's checklist — both panels
    // subscribe to the same socket event and are told apart only by scope.
    act(() => handler({ scope: 'security-guard', event: 'stage', stage: 'model', message: 'Downloading Prompt Guard…' }));
    expect(screen.queryByText('Downloading Prompt Guard…')).not.toBeInTheDocument();

    act(() => handler({ scope: 'jev', event: 'stage', stage: 'packages', message: 'Installing scorer runtime packages…' }));
    expect(await screen.findByText('Installing scorer runtime packages…')).toBeInTheDocument();
    await act(async () => { settle({ ok: false }); });
  });

  it.each([undefined, 'Cancellation failed'])('handles install cancellation (error: %s)', async (error) => {
    if (error) cancelJevInstall.mockRejectedValueOnce(new Error(error));
    let settle;
    installJev.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Install jev' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(cancelJevInstall).toHaveBeenCalled();
    if (error) await waitFor(() => expect(toast.error).toHaveBeenCalledWith(error));
    await act(async () => { settle({ ok: false }); });
  });
});

describe('JevPanel try-it box', () => {
  beforeEach(() => { initialView = 'try'; });
  const ready = () => getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));

  const fill = (premise, options) => {
    fireEvent.change(screen.getByLabelText('Premise'), { target: { value: premise } });
    fireEvent.change(screen.getByLabelText('Options (one per line)'), { target: { value: options } });
  };

  it('fills an editable sample without scoring it automatically', async () => {
    ready();
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Use a sample' }));
    expect(screen.getByLabelText('Premise')).toHaveValue('A customer was charged twice for the same invoice.');
    expect(screen.getByRole('button', { name: 'Score' })).toBeEnabled();
    expect(scoreJev).not.toHaveBeenCalled();
    expect(installJev).not.toHaveBeenCalled();
  });

  // The margin is top1 - top2, so one option has no runner-up. The UI must not
  // let an operator send a request the service will only refuse.
  it('requires at least two options before it will score', async () => {
    ready();
    await renderPanel();
    fill('Some text.', 'only one option');
    expect(screen.getByRole('button', { name: 'Score' })).toBeDisabled();
    expect(screen.getByText('Add at least two options.')).toBeInTheDocument();

    fill('Some text.', 'first\nsecond');
    expect(screen.getByRole('button', { name: 'Score' })).toBeEnabled();
  });

  it('sends trimmed, blank-stripped options and renders the chosen option', async () => {
    ready();
    scoreJev.mockResolvedValue({ ok: true, choice: 'first', confidence: 0.91, margin: 0.8, abstained: false });
    await renderPanel();
    fill('  Some text.  ', '  first  \n\n second \n');
    fireEvent.click(screen.getByRole('button', { name: 'Score' }));

    await waitFor(() => expect(scoreJev).toHaveBeenCalledWith(
      { premise: 'Some text.', hypotheses: ['first', 'second'] },
      { silent: true },
    ));
    expect(await screen.findByText('Chose: first')).toBeInTheDocument();
  });

  // Abstention is the contract: the panel must never present a near-tie as a
  // choice, because that is exactly what a caller is forbidden to do with it.
  it('renders an abstention as an abstention, never as a winner', async () => {
    ready();
    scoreJev.mockResolvedValue({ ok: true, choice: null, confidence: null, margin: 0.03, abstained: true });
    await renderPanel();
    fill('Some text.', 'first\nsecond');
    fireEvent.click(screen.getByRole('button', { name: 'Score' }));

    const box = await screen.findByTestId('jev-decision');
    expect(box).toHaveTextContent('Abstained');
    expect(box).toHaveTextContent('0.030');
    expect(box).not.toHaveTextContent('Chose:');
  });

  it('shows a failure code beside the input rather than swallowing it', async () => {
    ready();
    scoreJev.mockRejectedValue(Object.assign(new Error('Jev could not score the request.'), { code: 'jev-timeout' }));
    await renderPanel();
    fill('Some text.', 'first\nsecond');
    fireEvent.click(screen.getByRole('button', { name: 'Score' }));
    expect(await screen.findByText('Scoring failed: jev-timeout')).toBeInTheDocument();
  });

  it('reports failed unloads and leaves the resident model available to retry', async () => {
    initialView = 'setup';
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true), resident: true }));
    unloadJev.mockRejectedValueOnce(new Error('Unload failed'));
    await renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Unload now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Unload failed'));
    expect(screen.getByRole('button', { name: 'Unload now' })).toBeEnabled();
  });

  it('offers an immediate unload only while the model is resident', async () => {
    initialView = 'setup';
    await renderPanel();
    expect(screen.queryByRole('button', { name: 'Unload now' })).not.toBeInTheDocument();

    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true), resident: true }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh status' })); });
    let resolveOldStatus;
    getJevStatus.mockImplementationOnce(() => new Promise(resolve => { resolveOldStatus = resolve; }));
    await act(async () => { socket.emit('jev:status', {}); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Unload now' })); });
    expect(unloadJev).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Unload now' })).not.toBeInTheDocument();
    await act(async () => { resolveOldStatus(status({ ready: true, resident: true, stages: stages(true) })); });
    expect(screen.queryByRole('button', { name: 'Unload now' })).not.toBeInTheDocument();
  });
});

describe('JevPanel decision agreement', () => {
  beforeEach(() => { initialView = 'results'; });
  it('reads an unmeasured decision as no data rather than as zero agreement', async () => {
    getJevDecisionStats.mockResolvedValue({ updatedAt: null, decisions: [
      { decisionId: 'issue-comment-reply', label: 'Issue comment reply gate', observed: 0, decided: 0, abstained: 0, unavailable: 0, compared: 0, agreed: 0, agreementRate: null, abstentionRate: null },
    ] });
    await renderPanel();
    const row = within(await screen.findByTestId('jev-decision-stats')).getByRole('row', { name: /Issue comment reply gate/ });
    // "0% agreement" would argue against a feature nobody has measured yet.
    expect(within(row).getAllByText('—')).toHaveLength(2);
  });

  it('shows the per-decision agreement and abstention rates once measured', async () => {
    getJevDecisionStats.mockResolvedValue({ updatedAt: '2026-09-19T00:00:00.000Z', decisions: [
      { decisionId: 'message-triage', label: 'Message triage action', observed: 1200, decided: 900, abstained: 300, unavailable: 0, compared: 900, agreed: 837, agreementRate: 0.93, abstentionRate: 0.25 },
    ] });
    await renderPanel();
    const row = within(await screen.findByTestId('jev-decision-stats')).getByRole('row', { name: /Message triage action/ });
    expect(row).toHaveTextContent('1,200');
    expect(row).toHaveTextContent('25%');
    expect(row).toHaveTextContent('93%');
  });

  it('keeps the panel usable when the counters cannot be read', async () => {
    getJevDecisionStats.mockRejectedValue(new Error('unavailable'));
    await renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Decision metrics unavailable');
  });
});

describe('JevPanel project head', () => {
  beforeEach(() => { initialView = 'training'; });
  it('says scope adherence answers zero-shot when no head is trained', async () => {
    await renderPanel();
    expect(await screen.findByText(/answers zero-shot/)).toBeInTheDocument();
    expect(screen.queryByTestId('jev-head-table')).not.toBeInTheDocument();
  });

  // The whole point of the feature's honesty: the operator sees the trained
  // head NEXT TO both baselines it has to beat, not a single score.
  it('shows the trained head beside both baselines', async () => {
    getJevHeads.mockResolvedValue({ heads: [headRow()], training: false });
    await renderPanel();
    const row = within(await screen.findByTestId('jev-head-table')).getByRole('row', { name: /scope-adherence/ });
    expect(row).toHaveTextContent('71%');
    expect(row).toHaveTextContent('58%');
    expect(row).toHaveTextContent('52%');
    expect(row).toHaveTextContent('40 held-out');
  });

  it('adopts a candidate that beats both baselines', async () => {
    getJevHeads.mockResolvedValue({ heads: [headRow()], training: false });
    await renderPanel();
    await screen.findByTestId('jev-head-table');
    fireEvent.click(screen.getByRole('button', { name: 'Adopt' }));
    await waitFor(() => expect(adoptJevHead).toHaveBeenCalledWith('scope-adherence', { silent: true }));
  });

  it.each([false, true])('confirms discard of a head with adopted=%s', async (adopted) => {
    getJevHeads.mockResolvedValue({ heads: [headRow({ adopted })], training: false });
    await renderPanel();
    await screen.findByTestId('jev-head-table');

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(discardJevHead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(discardJevHead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(discardJevHead).toHaveBeenCalledExactlyOnceWith('scope-adherence', { adopted }, { silent: true }));
  });

  it('refuses to offer adoption for a head that lost to the stock zero-shot scorer', async () => {
    getJevHeads.mockResolvedValue({
      heads: [headRow({
        metrics: { trained: 0.55, stockZeroShot: 0.62, majorityClass: 0.40, goldSize: 40, trainSize: 120 },
        beatsBaselines: false,
        blocker: 'jev-head-below-zero-shot',
      })],
      training: false,
    });
    await renderPanel();
    await screen.findByTestId('jev-head-table');
    expect(screen.getByRole('button', { name: 'Adopt' })).toBeDisabled();
    expect(screen.getByText(/Did not beat the stock zero-shot scorer/)).toBeInTheDocument();
    // Discard stays available: a head that lost is meant to be thrown away.
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
  });

  it('refuses to offer adoption for a head that lost to the majority class', async () => {
    getJevHeads.mockResolvedValue({
      heads: [headRow({
        metrics: { trained: 0.74, stockZeroShot: 0.61, majorityClass: 0.80, goldSize: 40, trainSize: 120 },
        beatsBaselines: false,
        blocker: 'jev-head-below-majority-class',
      })],
      training: false,
    });
    await renderPanel();
    const table = await screen.findByTestId('jev-head-table');
    expect(screen.getByRole('button', { name: 'Adopt' })).toBeDisabled();
    // Scoped to the table: the section's intro prose explains the same rule, so
    // an unscoped query would pass on the explanation rather than the verdict.
    expect(within(table).getByText(/always predicting the most common answer/)).toBeInTheDocument();
  });

  // A head fit on a different encoder revision is a correct artifact for
  // another checkpoint, so it is stated rather than hidden — an absence would
  // read as "no head trained".
  it('names an incompatible head instead of hiding it', async () => {
    getJevHeads.mockResolvedValue({
      heads: [headRow({ adopted: true, compatible: false, baseRevision: 'stale' })],
      training: false,
    });
    await renderPanel();
    const row = within(await screen.findByTestId('jev-head-table')).getByRole('row', { name: /scope-adherence/ });
    expect(row).toHaveTextContent('fit on a different model revision');
  });

  it('cannot start a training run before jev is installed', async () => {
    await renderPanel();
    expect(await screen.findByRole('button', { name: /Train a project head/ })).toBeDisabled();
  });

  it('trains on an explicit click and reloads the head state without adopting', async () => {
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));
    await renderPanel();
    const button = await screen.findByRole('button', { name: /Train a project head/ });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => { fireEvent.click(button); });
    expect(trainJevHead).toHaveBeenCalledWith({ architecture: 'linear' }, { silent: true });
    // Training NEVER promotes: the run's only follow-up is re-reading state.
    expect(adoptJevHead).not.toHaveBeenCalled();
  });

  it('cancels in-progress training and enables a fresh run when it settles', async () => {
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));
    const { promise: training, resolve: finish } = Promise.withResolvers();
    trainJevHead.mockReturnValueOnce(training);
    await renderPanel();
    const start = screen.getByRole('button', { name: 'Train a project head' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    const cancel = await screen.findByRole('button', { name: 'Cancel training' });
    await act(async () => { fireEvent.click(cancel); });
    expect(cancelJevTraining).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(screen.getByRole('button', { name: 'Training…' })).toBeDisabled();
    await act(async () => finish({ ok: false, cancelled: true, code: 'jev-head-training-cancelled' }));

    expect(screen.queryByRole('button', { name: 'Cancel training' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Train a project head' })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reports a failed training run beside the scores rather than as a toast', async () => {
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));
    trainJevHead.mockRejectedValue(new Error('jev-corpus-too-small'));
    await renderPanel();
    const button = await screen.findByRole('button', { name: /Train a project head/ });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByRole('alert')).toHaveTextContent('jev-corpus-too-small');
  });
});

describe('JevPanel head architecture', () => {
  beforeEach(() => { initialView = 'training'; });
  // `mlp1` is in the artifact contract and the trainer; a knob only a
  // hand-written request could reach is a knob nobody tunes.
  it('trains the architecture the operator picked', async () => {
    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));
    await renderPanel();
    const button = await screen.findByRole('button', { name: /Train a project head/ });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Head'), { target: { value: 'mlp1' } });
    await act(async () => { fireEvent.click(button); });
    expect(trainJevHead).toHaveBeenCalledWith({ architecture: 'mlp1' }, { silent: true });
  });
});


describe('Jev task navigation', () => {
  it('retains drafts and an in-flight result through task switches without resubscribing', async () => {
    initialView = 'try';
    getJevStatus.mockResolvedValue(status({ ready: true }));
    let resolveScore;
    scoreJev.mockImplementation(() => new Promise(resolve => { resolveScore = resolve; }));
    await renderPanel();
    fireEvent.change(screen.getByLabelText('Premise'), { target: { value: 'Example premise' } });
    fireEvent.change(screen.getByLabelText('Options (one per line)'), { target: { value: 'First\nSecond' } });
    fireEvent.click(screen.getByRole('button', { name: 'Score' }));
    const subscriptions = socket.on.mock.calls.length;
    fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
    expect(screen.queryByRole('button', { name: 'Score' })).not.toBeInTheDocument();
    await act(async () => resolveScore({ ok: true, abstained: true, margin: 0.01 }));
    fireEvent.click(screen.getByRole('tab', { name: 'Try a decision' }));
    expect(screen.getByLabelText('Premise')).toHaveValue('Example premise');
    expect(screen.getByLabelText('Options (one per line)')).toHaveValue('First\nSecond');
    expect(screen.getByTestId('jev-decision')).toHaveTextContent('Abstained');
    expect(scoreJev).toHaveBeenCalledTimes(1);
    expect(socket.on).toHaveBeenCalledTimes(subscriptions);
    expect(socket.off).not.toHaveBeenCalled();
  });

  it('recovers an invalid view to Try and exposes setup recovery without starting work', async () => {
    initialView = 'unknown';
    await renderPanel();
    expect(screen.getByRole('tab', { name: 'Try a decision' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Open Setup to prepare the scorer' }));
    expect(screen.getByRole('tab', { name: 'Setup' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Install jev' })).toBeInTheDocument();
    expect(installJev).not.toHaveBeenCalled();
    expect(scoreJev).not.toHaveBeenCalled();
    expect(trainJevHead).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  cleanup();
  socket.removeAllListeners();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('JEV realtime resources', () => {
  it('updates only the affected resource and reconciles once without timer reads', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    initialView = 'setup';
    const view = render(<MemoryRouter initialEntries={['/models/decision-classifiers/jev/setup']}><Routes>
      <Route path="/models/decision-classifiers/jev/:taskView?" element={<JevPanel />} />
    </Routes></MemoryRouter>);
    await act(async () => {});
    const reads = [getJevStatus, getJevDecisionStats, getJevHeads];
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));

    getJevStatus.mockResolvedValue(status({ ready: true, setupState: 'ready', stages: stages(true) }));
    await act(async () => { socket.emit('jev:status', {}); });
    expect(screen.getByTestId('jev-stage-model')).toHaveAttribute('data-ready', 'true');
    expect(getJevStatus).toHaveBeenCalledTimes(2);
    expect(getJevDecisionStats).toHaveBeenCalledTimes(1);
    expect(getJevHeads).toHaveBeenCalledTimes(1);

    getJevDecisionStats.mockResolvedValue({ decisions: [{
      decisionId: 'scope-adherence', label: 'Scope adherence', observed: 1234,
      abstained: 0, unavailable: 0, compared: 0, agreed: 0, agreementRate: null,
    }] });
    await act(async () => { socket.emit('jev:stats', {}); });
    expect(within(screen.getByTestId('jev-decision-stats')).getByText('1,234')).toBeInTheDocument();

    getJevHeads.mockResolvedValue({ heads: [headRow()], training: true });
    await act(async () => { socket.emit('jev:heads', {}); });
    expect(screen.getByRole('button', { name: 'Training in progress' })).toBeInTheDocument();
    expect(screen.getByTestId('jev-head-table')).toHaveTextContent('Candidate');
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(2));

    getJevHeads.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => { socket.emit('jev:heads', {}); });
    expect(screen.getByText(/Head status unavailable/)).toBeInTheDocument();
    expect(screen.getByTestId('jev-head-table')).toHaveTextContent('Candidate');
    reads.forEach(read => read.mockClear());

    await act(async () => { socket.emit('connect'); });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));
    await act(async () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      socket.emit('jev:status', {});
    });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));
    await act(async () => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(2));
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(2));

    view.unmount();
    await act(async () => { socket.emit('jev:status', {}); socket.emit('connect'); });
    reads.forEach(read => expect(read).toHaveBeenCalledTimes(2));
  });
});
