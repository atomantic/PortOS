import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({
  overview: vi.fn(), toggle: vi.fn(), publish: vi.fn(), enabled: false,
  pin: vi.fn(), savePin: vi.fn(), laya: vi.fn(), unload: vi.fn(), stats: vi.fn(), decide: vi.fn(),
}));
vi.mock('./JevPanel', async () => {
  const { useParams: useMockParams } = await import('../../lib/router/index.js');
  return { default: function MockJevPanel() {
    return <div>{useMockParams().taskView === 'setup' ? 'Jev setup view' : 'Jev controls'}</div>;
  } };
});
vi.mock('./LayaMlxPanel', () => ({ default: () => <div>Laya controls</div> }));
vi.mock('./EmbeddingHeadPanel', () => ({ default: ({ status }) => <div>Embedding head controls: {status?.issue?.code ?? 'no issue'}</div> }));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getDecisionClassifiers: mocks.overview, getDecisionEngine: mocks.pin, updateDecisionEngine: mocks.savePin,
  getLayaStatus: mocks.laya, unloadLaya: mocks.unload, getJevDecisionStats: mocks.stats, decide: mocks.decide,
}));
vi.mock('../../services/apiSystem.js', () => ({ updateInstanceFeature: mocks.toggle }));
vi.mock('../../hooks/useInstanceFeatures', () => ({
  publishInstanceFeatures: mocks.publish,
  useInstanceFeatures: () => ({ features: [{ id: 'decision-classifiers', enabled: mocks.enabled }], error: null }),
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../services/socket';
import DecisionClassifiers from './DecisionClassifiers';

const engine = (id, name, role, status) => ({
  id, name, role, model: `${name} model`, summary: `${name} summary.`, footprint: `${name} footprint.`, contextLimit: `${name} limit`,
  platform: `${name} platform.`, managePath: `/models/decision-classifiers/${id}`, status,
});
// The server's availability for a pair of engine states; `summary` is what the status line reads.
const availability = (jev, laya, summary, pin = 'auto', profiles = undefined) => ({ enabled: true, pin, engines: { jev, 'laya-mlx': laya }, summary, profiles });
const answers = (engineId) => ({ available: true, measureOnly: false, engine: engineId, code: null });
const refuses = (code, measured = null) => ({ available: false, measureOnly: !!measured, engine: measured, code });
const PIN_CHOICES = ['auto', 'jev', 'laya-mlx'];
const overview = ({ primary = 'jev', companion = null, jevStatus, layaStatus, available = availability('ready', 'not-installed', { state: 'ready', engines: ['jev'] }) } = {}) => ({
  feature: { id: 'decision-classifiers', enabled: false },
  availability: available,
  recommendation: {
    machine: 'macOS · Apple Silicon · 64 GB RAM', primary, companion, reason: 'Example reason for this machine.',
    engines: [
      { id: 'jev', supported: true, recommended: primary === 'jev', reason: 'Jev advice.' },
      { id: 'laya-mlx', supported: true, recommended: primary === 'laya-mlx' || companion === 'laya-mlx', reason: 'Laya advice.' },
    ],
  },
  engines: [
    engine('jev', 'Jev', 'accurate', jevStatus || { supported: true, ready: true, setupState: 'ready', issue: null }),
    engine('laya-mlx', 'Laya-MLX', 'fast', layaStatus || { supported: true, ready: false, setupState: 'not-installed', issue: null }),
  ],
});

const Page = () => <DecisionClassifiers view={useParams().view} />;
const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><Routes>
  <Route path="/models/decision-classifiers/:view?" element={<Page />} />
  <Route path="/models/decision-classifiers/jev/:taskView" element={<DecisionClassifiers view="jev" />} />
  <Route path="/models/embeddings" element={<h1>Local embeddings settings</h1>} />
</Routes></MemoryRouter>);

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = false;
  mocks.overview.mockResolvedValue(overview());
  mocks.pin.mockResolvedValue({ engine: 'auto', choices: PIN_CHOICES });
  mocks.laya.mockResolvedValue({ supported: true, ready: false, resident: false });
  mocks.stats.mockResolvedValue({ updatedAt: null, registry: {}, decisions: [] });
});

it('keeps classifier selection in the URL and mounts only the selected adapter', async () => {
  renderAt('/models/decision-classifiers/jev');
  expect(await screen.findByText('Jev controls')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Fast Local Model' }));
  expect(await screen.findByText('Laya controls')).toBeInTheDocument();
  expect(screen.queryByText('Jev controls')).not.toBeInTheDocument();
  const tab = screen.getByRole('tab', { name: 'Fast Local Model' });
  expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveAttribute('id', tab.getAttribute('aria-controls'));
});

it('mounts the embedding head panel with that engine’s own status', async () => {
  const base = overview();
  mocks.overview.mockResolvedValue({ ...base, engines: [...base.engines,
    engine('embedding-head', 'Embedding head', 'trained', { supported: true, ready: false, setupState: 'not-installed', issue: { code: 'embedding-head-none-adopted' } })] });
  renderAt('/models/decision-classifiers/embedding-head');
  expect(await screen.findByText('Embedding head controls: embedding-head-none-adopted')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Embedding head' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByText('Jev controls')).not.toBeInTheDocument();
});

it('shows the recommended guided path first without mounting an engine form or downloading a model', async () => {
  mocks.overview.mockResolvedValue(overview({ primary: 'laya-mlx' }));
  renderAt('/models/decision-classifiers');
  const guide = await screen.findByRole('region', { name: 'Classifier setup guide' });
  expect(within(guide).getByRole('heading', { name: 'Start with Laya-MLX' })).toBeVisible();
  expect(within(guide).getByText(/Built-in decisions still use the Local Classifier or the chat model/)).toBeVisible();
  expect(screen.queryByText('Laya controls')).not.toBeInTheDocument();
  expect(screen.getByText('Compare engines').closest('details')).not.toHaveAttribute('open');
  expect(mocks.toggle).not.toHaveBeenCalled();
  fireEvent.click(within(guide).getByRole('link', { name: 'Set up Laya-MLX' }));
  expect((await screen.findByText('Laya controls')).closest('#decision-classifier-controls')).toHaveFocus();
});

it('keeps the current provider instead of pushing an install when no engine fits', async () => {
  mocks.overview.mockResolvedValue(overview({ primary: null }));
  renderAt('/models/decision-classifiers');
  expect(await screen.findByText(/Keep using your chat model/)).toBeVisible();
  expect(screen.queryByText('Jev controls')).not.toBeInTheDocument();
});

it('does not recommend reinstalling when an engine status cannot be verified', async () => {
  mocks.overview.mockResolvedValue(overview({ jevStatus: { supported: null, setupState: 'unknown' } }));
  renderAt('/models/decision-classifiers');
  const guide = await screen.findByRole('region', { name: 'Classifier setup guide' });
  expect(within(guide).getByRole('button', { name: 'Retry engine status' })).toBeVisible();
  expect(within(guide).queryByText('Recommended here')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Set up Jev' })).not.toBeInTheDocument();
});

it('keeps a useful retry on the guide when the recommendation cannot be read', async () => {
  mocks.overview.mockRejectedValue(new Error('offline'));
  renderAt('/models/decision-classifiers');
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
  expect(screen.queryByText('Jev controls')).not.toBeInTheDocument();
});

it('points a ready Jev at a sample and an optional rollout instead of installing again', async () => {
  renderAt('/models/decision-classifiers');
  const guide = await screen.findByRole('region', { name: 'Classifier setup guide' });
  expect(within(guide).getByRole('link', { name: 'Try Jev' })).toHaveAttribute('href', '/models/decision-classifiers/jev/try#decision-classifier-controls');
  expect(within(guide).getByRole('link', { name: 'Open Local Classifier integrations' })).toBeVisible();
  expect(within(guide).queryByRole('link', { name: /set up jev/i })).not.toBeInTheDocument();
});

const openComparison = async () => {
  const details = (await screen.findByText('Compare engines')).closest('details');
  details.open = true;
};

it('shows concise engine states and puts specs in a collapsed disclosure', async () => {
  mocks.overview.mockResolvedValue(overview({
    primary: 'jev', companion: 'laya-mlx',
    jevStatus: { supported: true, ready: false, setupState: 'incomplete', issue: { code: 'package-version-mismatch', message: 'Package versions do not match.', action: 'Repair jev.' } },
  }));
  renderAt('/models/decision-classifiers/laya-mlx');
  await openComparison();
  expect(screen.queryByText('Example reason for this machine.')).not.toBeInTheDocument();

  const jev = within(screen.getByTestId('decision-engine-jev'));
  expect(jev.getByRole('heading', { name: 'Jev' })).toBeInTheDocument();
  expect(jev.getByText('Needs repair')).toBeInTheDocument();
  expect(jev.getByText('Recommended')).toBeInTheDocument();
  expect(jev.getByText('Package versions do not match.')).toBeVisible();
  expect(jev.getByText(/Jev footprint\. Input limit: Jev limit\./)).not.toBeVisible();
  expect(jev.getByText('Model details').closest('details')).not.toHaveAttribute('open');
  expect(jev.getByRole('link', { name: 'Repair Jev' })).toHaveAttribute('href', '/models/decision-classifiers/jev/setup#decision-classifier-controls');

  const laya = within(screen.getByTestId('decision-engine-laya-mlx'));
  expect(laya.getByText('Not installed')).toBeInTheDocument();
  expect(laya.queryByText('Recommended')).not.toBeInTheDocument();
  expect(laya.getAllByRole('link')).toHaveLength(1);
});

it('opens and focuses the Jev Setup controls, even when starting on Jev', async () => {
  mocks.overview.mockResolvedValue(overview({
    jevStatus: { supported: true, ready: false, setupState: 'not-installed' },
  }));
  renderAt('/models/decision-classifiers/jev');
  await openComparison();
  fireEvent.click(screen.getByRole('link', { name: 'Set up Jev' }));
  const setup = await screen.findByText('Jev setup view');
  expect(setup.closest('#decision-classifier-controls')).toHaveFocus();
});

it('focuses the engine controls on both cross-engine and same-engine Laya setup clicks', async () => {
  renderAt('/models/decision-classifiers/jev');
  await openComparison();
  fireEvent.click(screen.getByRole('link', { name: 'Set up Laya-MLX' }));
  const target = (await screen.findByText('Laya controls')).closest('#decision-classifier-controls');
  expect(target).toHaveFocus();
  const link = screen.getByRole('link', { name: 'Set up Laya-MLX' });
  link.focus();
  fireEvent.click(link);
  expect(target).toHaveFocus();
});

it('focuses training rather than offering an install for a local embedding head', async () => {
  const base = overview();
  base.engines.push(engine('embedding-head', 'Embedding head', 'trained', { supported: true, ready: false, setupState: 'not-installed' }));
  mocks.overview.mockResolvedValue(base);
  renderAt('/models/decision-classifiers/embedding-head');
  await openComparison();
  expect(screen.getByText('Not trained')).toBeVisible();
  await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Open training' })); });
  expect(screen.getByText('Embedding head controls: no issue').closest('#decision-classifier-controls')).toHaveFocus();
});

it.each(['embedding-head-no-provider', 'embedding-head-no-model', 'embedding-head-provider-not-local'])(
  'opens Embeddings settings for the missing prerequisite %s',
  async (code) => {
    const base = overview();
    base.engines.push(engine('embedding-head', 'Embedding head', 'trained', {
      supported: code !== 'embedding-head-provider-not-local', ready: false, setupState: 'not-installed', issue: { code },
    }));
    mocks.overview.mockResolvedValue(base);
    renderAt('/models/decision-classifiers/embedding-head');
    await openComparison();
    expect(screen.getByText('Needs local embeddings')).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: 'Configure local embeddings' }));
    expect(await screen.findByRole('heading', { name: 'Local embeddings settings' })).toBeVisible();
  },
);

it('does not show setup for an unsupported or unavailable model engine', async () => {
  mocks.overview.mockResolvedValue(overview({
    jevStatus: { supported: true, ready: false, setupState: 'unavailable', issue: { message: 'Run on the primary instance.' } },
    layaStatus: { supported: false, ready: false, setupState: 'unsupported', issue: { message: 'Requires Apple Silicon.' } },
  }));
  renderAt('/models/decision-classifiers/jev');
  await openComparison();
  const jev = within(screen.getByTestId('decision-engine-jev'));
  expect(jev.getByText('Run on the primary instance.')).toBeVisible();
  expect(jev.queryByRole('link')).not.toBeInTheDocument();
  const laya = within(screen.getByTestId('decision-engine-laya-mlx'));
  expect(laya.getByText('Requires Apple Silicon.')).toBeVisible();
  expect(laya.queryByRole('link')).not.toBeInTheDocument();
});

const statusLine = () => screen.getByText(/^Automated integrations:/);

it.each([
  ['on and ready (Local Classifier)', availability('ready', 'not-installed', { state: 'ready', engines: ['jev'] })],
  ['on and ready (Local Classifier and Fast Local Model)', availability('ready', 'ready', { state: 'ready', engines: ['jev', 'laya-mlx'] })],
  ['on, no engine installed', availability('not-installed', 'not-installed', { state: 'not-installed', engines: [] })],
  ['on, Local Classifier needs repair', availability('needs-repair', 'not-installed', { state: 'needs-repair', engines: ['jev'] })],
  ['on, Fast Local Model is installing', availability('not-installed', 'installing', { state: 'installing', engines: ['laya-mlx'] })],
  ['on, measuring only (set up Local Classifier to enable answers)', availability('not-installed', 'ready', { state: 'measure-only', engines: ['laya-mlx'] })],
  ['on, measuring only (repair Local Classifier to enable answers)', availability('needs-repair', 'ready', { state: 'measure-only', engines: ['laya-mlx'] })],
  ['on, measuring only (Fast Local Model pinned)', availability('ready', 'ready', { state: 'measure-only', engines: ['laya-mlx'] }, 'laya-mlx')],
])('states which condition is missing: "%s"', async (line, available) => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(overview({ available }));
  renderAt('/models/decision-classifiers/laya-mlx');
  await screen.findByTestId('decision-engine-jev');
  expect(statusLine()).toHaveTextContent(`Automated integrations: ${line}.`);
  expect(within(statusLine()).queryByRole('link')).not.toBeInTheDocument();
});

it('says off when the operator turned the feature off, whatever the engines are, and offers no setup link there', async () => {
  mocks.overview.mockResolvedValue(overview({ available: availability('not-installed', 'not-installed', { state: 'not-installed', engines: [] }) }));
  renderAt('/models/decision-classifiers/laya-mlx');
  await screen.findByTestId('decision-engine-jev');
  expect(statusLine()).toHaveTextContent('Automated integrations: off.');
  expect(within(statusLine()).queryByRole('link')).not.toBeInTheDocument();
});

it('reads the toggle from the feature list and the engines from the overview, so the line is right before either refetches', async () => {
  // The overview was read while the feature was off; the feature list already says on.
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(overview({ available: { ...availability('ready', 'not-installed', { state: 'ready', engines: ['jev'] }), enabled: false } }));
  renderAt('/models/decision-classifiers/jev');
  await screen.findByTestId('decision-engine-jev');
  expect(statusLine()).toHaveTextContent('Automated integrations: on and ready (Local Classifier).');
});

it('toggles the one decision-classifiers feature from the page header and publishes the confirmed state', async () => {
  mocks.toggle.mockResolvedValue({ features: [{ id: 'decision-classifiers', enabled: true }], groups: [] });
  renderAt('/models/decision-classifiers/jev');
  expect(await screen.findByText(/Automated integrations: off\./)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Enable automated integrations' }));
  await waitFor(() => expect(mocks.publish).toHaveBeenCalledWith([{ id: 'decision-classifiers', enabled: true }], { groups: [] }));
  expect(mocks.toggle).toHaveBeenCalledWith('decision-classifiers', true, { silent: true });
});

it('keeps the previous setting and says so when the toggle fails', async () => {
  mocks.enabled = true;
  mocks.toggle.mockRejectedValue(new Error('offline'));
  renderAt('/models/decision-classifiers/jev');
  fireEvent.click(await screen.findByRole('button', { name: 'Disable automated integrations' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not change automated integrations.');
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Disable automated integrations' })).toBeEnabled();
});

it('keeps the engine tabs usable and offers a retry when the overview cannot be read', async () => {
  mocks.overview.mockRejectedValueOnce(new Error('offline'));
  renderAt('/models/decision-classifiers/jev');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read this machine’s engine recommendation.');
  expect(screen.getByText('Jev controls')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByTestId('decision-engine-jev')).toBeInTheDocument();
});

it('rereads the overview when either engine reports a status change, without polling', async () => {
  renderAt('/models/decision-classifiers/jev');
  await screen.findByTestId('decision-engine-laya-mlx');
  expect(mocks.overview).toHaveBeenCalledTimes(1);
  mocks.overview.mockResolvedValue(overview({ layaStatus: { supported: true, ready: true, setupState: 'ready', issue: null } }));
  await act(async () => { socket.emit('laya:status', {}); });
  await waitFor(() => expect(within(screen.getByTestId('decision-engine-laya-mlx')).getByText('Installed')).toBeInTheDocument());
  await act(async () => { socket.emit('jev:status', {}); });
  await waitFor(() => expect(mocks.overview).toHaveBeenCalledTimes(3));
});

it('offers Jev for an unknown classifier id', async () => {
  renderAt('/models/decision-classifiers/unknown-engine');
  expect(await screen.findByRole('alert')).toHaveTextContent('Unknown decision classifier.');
  fireEvent.click(screen.getByRole('button', { name: 'Open Local Classifier' }));
  expect(await screen.findByText('Jev controls')).toBeInTheDocument();
});

const bothReady = (pin = 'auto', profiles = { accurate: answers('jev'), fast: answers('laya-mlx') }) => overview({
  layaStatus: { supported: true, ready: true, setupState: 'ready', issue: null },
  available: availability('ready', 'ready', { state: 'ready', engines: ['jev', 'laya-mlx'] }, pin, profiles),
});
const controls = async () => {
  const disclosure = await screen.findByRole('button', { name: 'Automated engine settings' });
  if (disclosure.getAttribute('aria-expanded') === 'false') fireEvent.click(disclosure);
  return within(await screen.findByTestId('decision-engine-controls'));
};

it('shows the saved engine pin and which engine each profile resolves to on this machine', async () => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady());
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  const select = await panel.findByLabelText('Engine');
  await waitFor(() => expect(select).toBeEnabled());
  expect(select).toHaveValue('auto');
  expect(within(select).getAllByRole('option').map(option => option.textContent)).toEqual(['Auto: each decision’s own engine order', 'Local Classifier only', 'Fast Local Model only']);
  const resolved = within(panel.getByRole('list', { name: 'What each decision profile resolves to on this machine' })).getAllByRole('listitem');
  expect(resolved.map(item => item.textContent)).toEqual(['Accurate decisions: Local Classifier answers.', 'Fast decisions: Fast Local Model answers.']);
});

it.each([
  ['only Laya-MLX is ready', { accurate: refuses('classifiers-not-installed', 'laya-mlx'), fast: answers('laya-mlx') },
    ['Accurate decisions: Fast Local Model is measured and does not answer; the chat model answers.', 'Fast decisions: Fast Local Model answers.']],
  ['the feature is off', { accurate: refuses('classifiers-disabled'), fast: refuses('classifiers-disabled') },
    ['Accurate decisions: no engine answers while automated integrations are off.', 'Fast decisions: no engine answers while automated integrations are off.']],
  ['the engine needs repair', { accurate: refuses('classifiers-not-ready'), fast: refuses('classifiers-not-ready') },
    ['Accurate decisions: the engine is installing or needs repair; the chat model answers.', 'Fast decisions: the engine is installing or needs repair; the chat model answers.']],
  ['nothing is installed', { accurate: refuses('classifiers-not-installed'), fast: refuses('classifiers-not-installed') },
    ['Accurate decisions: no engine that may answer is installed; the chat model answers.', 'Fast decisions: no engine that may answer is installed; the chat model answers.']],
])('says what each profile gets when %s, never reading the feature flag as an answer', async (_label, profiles, lines) => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady('auto', profiles));
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  expect(within(panel.getByRole('list', { name: /resolves to/ })).getAllByRole('listitem').map(item => item.textContent)).toEqual(lines);
});

it('saves a new pin, applies the saved value at once and rereads what the profiles resolve to', async () => {
  mocks.overview.mockResolvedValue(bothReady());
  mocks.savePin.mockResolvedValue({ engine: 'laya-mlx', choices: PIN_CHOICES });
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  const select = panel.getByLabelText('Engine');
  await waitFor(() => expect(select).toBeEnabled());
  mocks.overview.mockResolvedValue(bothReady('laya-mlx', { accurate: refuses('classifiers-not-installed', 'laya-mlx'), fast: answers('laya-mlx') }));
  fireEvent.change(select, { target: { value: 'laya-mlx' } });
  await waitFor(() => expect(select).toHaveValue('laya-mlx'));
  expect(mocks.savePin).toHaveBeenCalledExactlyOnceWith('laya-mlx', { silent: true });
  expect(await panel.findByText('Accurate decisions: Fast Local Model is measured and does not answer; the chat model answers.')).toBeInTheDocument();
  // The saved response was applied locally: the pin was read once, on entry.
  expect(mocks.pin).toHaveBeenCalledTimes(1);
});

it('keeps the previous pin and says so when the save fails, and follows a pin saved elsewhere', async () => {
  mocks.overview.mockResolvedValue(bothReady());
  mocks.savePin.mockRejectedValue(new Error('offline'));
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  const select = panel.getByLabelText('Engine');
  await waitFor(() => expect(select).toBeEnabled());
  fireEvent.change(select, { target: { value: 'jev' } });
  expect(await panel.findByRole('alert')).toHaveTextContent('Could not change the engine. The previous setting still applies.');
  expect(select).toHaveValue('auto');

  mocks.pin.mockResolvedValue({ engine: 'jev', choices: PIN_CHOICES });
  const overviewReads = mocks.overview.mock.calls.length;
  await act(async () => { socket.emit('jev:policy', {}); });
  await waitFor(() => expect(select).toHaveValue('jev'));
  await waitFor(() => expect(mocks.overview.mock.calls.length).toBe(overviewReads + 1));
});

it('disables the pin and offers a retry when the engine setting cannot be read', async () => {
  mocks.pin.mockRejectedValueOnce(new Error('offline'));
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  expect(await panel.findByRole('alert')).toHaveTextContent('Could not read the engine setting.');
  expect(panel.getByLabelText('Engine')).toBeDisabled();
  fireEvent.click(panel.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(panel.getByLabelText('Engine')).toBeEnabled());
  expect(panel.queryByRole('alert')).not.toBeInTheDocument();
});

it('shows whether the Laya-MLX model is loaded, unloads it on request and follows the worker’s own status events', async () => {
  mocks.laya.mockResolvedValue({ supported: true, ready: true, resident: true });
  mocks.unload.mockResolvedValue({ unloaded: true });
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  expect(await panel.findByText('Fast Local Model worker: model loaded.')).toBeInTheDocument();
  fireEvent.click(panel.getByRole('button', { name: 'Unload now' }));
  expect(await panel.findByText('Fast Local Model worker: not loaded.')).toBeInTheDocument();
  expect(mocks.unload).toHaveBeenCalledExactlyOnceWith({ silent: true });
  expect(panel.queryByRole('button', { name: 'Unload now' })).not.toBeInTheDocument();

  // The next scoring call loads the model again; the worker announces it.
  mocks.laya.mockResolvedValue({ supported: true, ready: true, resident: true });
  await act(async () => { socket.emit('laya:status', {}); });
  expect(await panel.findByRole('button', { name: 'Unload now' })).toBeInTheDocument();

  mocks.unload.mockRejectedValue(new Error('offline'));
  fireEvent.click(panel.getByRole('button', { name: 'Unload now' }));
  expect(await panel.findByRole('alert')).toHaveTextContent('Could not unload the Fast Local Model worker.');
  expect(panel.getByText('Fast Local Model worker: model loaded.')).toBeInTheDocument();
});

it('offers no worker control on a machine that cannot run Laya-MLX', async () => {
  mocks.laya.mockResolvedValue({ supported: false, ready: false, resident: false });
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  await waitFor(() => expect(mocks.laya).toHaveBeenCalled());
  expect(panel.queryByText(/Laya-MLX worker/)).not.toBeInTheDocument();
});

it('shows agreement per decision and engine, and that Laya-MLX is measured on an accurate decision and does not answer it', async () => {
  const counters = (observed, abstained, unavailable, compared, agreed) => ({
    observed, decided: observed - abstained - unavailable, abstained, unavailable, compared, agreed,
    agreementRate: compared ? agreed / compared : null, abstentionRate: observed ? abstained / observed : null,
  });
  /** One engine's row: its counters, margin bins (`{ [bin]: [compared, agreed] }`) and floors. */
  const engineRow = (row, { bins = {}, minMargin = 0.25, suggestedMinMargin = null } = {}) => ({
    ...row, minMargin, suggestedMinMargin,
    bins: Array.from({ length: 10 }, (_, bin) => {
      const [compared = 0, agreed = 0] = bins[bin] || [];
      return { compared, agreed, agreementRate: compared ? agreed / compared : null };
    }),
  });
  mocks.stats.mockResolvedValue({
    updatedAt: '2026-01-01T00:00:00.000Z',
    registry: {
      'message-triage': { label: 'Message triage action', profile: 'accurate', source: 'email' },
      'scope-adherence': { label: 'Product scope adherence', profile: 'accurate', source: null },
    },
    decisions: [
      { decisionId: 'message-triage', label: 'Message triage action', profile: 'accurate', ...counters(30, 6, 2, 20, 18),
        engines: {
          jev: engineRow(counters(10, 1, 0, 8, 8), { bins: { 1: [2, 1], 4: [60, 59] }, suggestedMinMargin: 0.4 }),
          'laya-mlx': engineRow(counters(20, 5, 2, 12, 9), { bins: { 6: [70, 70] }, minMargin: 0.5, suggestedMinMargin: 0.6 }),
        } },
      { decisionId: 'scope-adherence', label: 'Product scope adherence', profile: 'accurate', ...counters(3, 0, 0, 0, 0),
        engines: { jev: engineRow(counters(3, 0, 0, 0, 0), { minMargin: 0.3 }) } },
      { decisionId: 'reply-option-choice', label: 'Reply option choice', profile: 'fast', ...counters(9, 0, 0, 9, 8),
        engines: {
          'laya-mlx': engineRow(counters(4, 0, 0, 4, 3), { bins: { 5: [60, 60] }, minMargin: 0.5, suggestedMinMargin: 0.5 }),
          'embedding-head': engineRow(counters(5, 0, 0, 5, 5), { bins: { 8: [5, 5] }, minMargin: 0.5 }),
        } },
    ],
  });
  renderAt('/models/decision-classifiers/jev');
  const panel = await controls();
  // Collapsed until asked for: the counts are not read on entry.
  expect(mocks.stats).not.toHaveBeenCalled();
  fireEvent.click(panel.getByRole('button', { name: 'Agreement by decision and engine' }));
  const table = await panel.findByTestId('decision-engine-agreement');
  const rows = () => [...table.querySelectorAll(':scope > tbody > tr')];
  const floor = (index) => rows()[index].lastElementChild;
  const cells = rows().map(row => [...row.querySelectorAll(':scope > th, :scope > td')].slice(0, -1).map(cell => cell.textContent));
  expect(cells).toEqual([
    ['Message triage action', 'Local Classifier', 'Answers', '10', '10%', '0', '100% of 8'],
    ['Message triage action', 'Fast Local Model', 'Measured, does not answer', '20', '25%', '2', '75% of 12'],
    ['Product scope adherence', 'Local Classifier', 'Answers', '3', '0%', '0', '— of 0'],
    // A fixed decision nothing has counted yet still shows: no data, never 0% agreement.
    ['Product scope adherence', 'Fast Local Model', 'Measured, does not answer', '0', '—', '0', '— of 0'],
    ['Reply option choice', 'Local Classifier', 'Answers', '0', '—', '0', '— of 0'],
    ['Reply option choice', 'Fast Local Model', 'Answers', '4', '0%', '0', '75% of 4'],
    // An embedding head answers only its own decision: its row shows where it counted, and nowhere else.
    ['Reply option choice', 'Embedding head', 'Answers', '5', '0%', '0', '100% of 5'],
  ]);
  // The shipped floor of each counted row; nothing counted, no floor to show.
  expect(rows().map((_, index) => floor(index).querySelector('div > div')?.textContent ?? floor(index).textContent))
    .toEqual(['0.25', '0.50', '0.30', '—', '—', '0.50', '0.50']);
  // The suggestion sits beside the shipped floor, and says where it could apply: Fast Local Model's never applies.
  expect(floor(0)).toHaveTextContent('suggested 0.40 · the source’s minimum decision margin can raise it');
  expect(floor(1)).toHaveTextContent('suggested 0.60 · information only');
  expect(floor(2)).not.toHaveTextContent('suggested');
  expect(floor(2).querySelector('details')).toBeNull();
  expect(floor(5)).toHaveTextContent('ranges support it · information only');
  // The bins themselves, on request, as agreement of the comparisons in each confidence gap range.
  const bins = within(floor(0)).getByRole('table', { name: 'Message triage action, Local Classifier: agreement by confidence gap' });
  expect([...bins.querySelectorAll('tbody tr')].map(row => row.textContent).slice(0, 5))
    .toEqual(['0.00–0.10— of 0', '0.10–0.2050% of 2', '0.20–0.30— of 0', '0.30–0.40— of 0', '0.40–0.5098.3% of 60']);

  mocks.stats.mockResolvedValue({ updatedAt: null, registry: { 'message-triage': { label: 'Message triage action', profile: 'accurate' } }, decisions: [] });
  await act(async () => { socket.emit('jev:stats', {}); });
  await waitFor(() => expect(rows()).toHaveLength(2));
});

const tryForm = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Try a decision on either engine' }));
  // Let the engine controls' own entry reads land before the test drives the form.
  await waitFor(() => expect(screen.getByLabelText('Engine')).toBeEnabled());
  return within(document.getElementById('decide-try-panel'));
};
const fillTry = (form, { text = 'Synthetic text to judge.', options = 'yes\nno' } = {}) => {
  fireEvent.change(form.getByLabelText('Text'), { target: { value: text } });
  fireEvent.change(form.getByLabelText(/^Options/), { target: { value: options } });
};

it('sends one question to the generic decide call and names the engine that answered', async () => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady());
  mocks.decide.mockResolvedValue({ ok: true, kind: 'decided', choice: 'no', index: 1, margin: 0.612, confidence: 0.901, engine: 'jev' });
  renderAt('/models/decision-classifiers/jev');
  const form = await tryForm();
  expect(form.getByRole('button', { name: 'Decide' })).toBeDisabled();
  fillTry(form, { options: ' yes \n\nno' });
  fireEvent.change(form.getByLabelText('Question'), { target: { value: 'Is this a bug report?' } });
  fireEvent.click(form.getByRole('button', { name: 'Decide' }));
  const result = within(await form.findByTestId('decide-result'));
  expect(await result.findByText('Chose: no')).toBeInTheDocument();
  expect(result.getByText('Answered by Local Classifier · margin 0.612 · confidence 0.901')).toBeInTheDocument();
  expect(mocks.decide).toHaveBeenCalledExactlyOnceWith(
    { premise: 'Synthetic text to judge.', question: 'Is this a bug report?', options: ['yes', 'no'], profile: 'accurate', untrusted: false },
    { silent: true },
  );

  mocks.decide.mockResolvedValue({ ok: true, kind: 'abstained', choice: null, index: null, margin: 0.31, confidence: null, engine: 'laya-mlx' });
  fireEvent.change(form.getByLabelText('Profile'), { target: { value: 'fast' } });
  fireEvent.click(form.getByLabelText(/came from outside this install/));
  // Editing the request clears the answer to the previous one.
  expect(result.queryByText('Chose: no')).not.toBeInTheDocument();
  fireEvent.click(form.getByRole('button', { name: 'Decide' }));
  expect(await result.findByText('Abstained: the options were too close to separate.')).toBeInTheDocument();
  expect(result.getByText(/Asked Fast Local Model · margin 0\.310\. Treat this as no answer/)).toBeInTheDocument();
  expect(mocks.decide).toHaveBeenLastCalledWith(expect.objectContaining({ profile: 'fast', untrusted: true }), { silent: true });
});

it('keeps Decide disabled until the request is one the call accepts', async () => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady());
  renderAt('/models/decision-classifiers/jev');
  const form = await tryForm();
  const button = form.getByRole('button', { name: 'Decide' });
  for (const options of ['only one', 'same\nsame', Array.from({ length: 13 }, (_unused, index) => `option ${index}`).join('\n'), `yes\n${'x'.repeat(201)}`]) {
    fillTry(form, { options });
    expect(button, options.slice(0, 20)).toBeDisabled();
  }
  fillTry(form, { text: '   ' });
  expect(button).toBeDisabled();
  fillTry(form);
  expect(button).toBeEnabled();
  expect(mocks.decide).not.toHaveBeenCalled();
});

it.each([
  ['classifiers-disabled', 'accurate', 'Automated integrations are off, so no engine answers. Turn them on at the top of this page.', []],
  ['classifiers-not-installed', 'accurate', 'No engine that may answer this profile is installed.', ['Set up or repair Local Classifier']],
  ['classifiers-not-ready', 'fast', 'The engine for this profile is installing or needs repair.', ['Set up or repair Local Classifier', 'Fast Local Model']],
])('names the missing condition beside Decide and sends nothing: %s', async (code, profile, message, links) => {
  mocks.enabled = code !== 'classifiers-disabled';
  mocks.overview.mockResolvedValue(bothReady('auto', { accurate: refuses(code), fast: refuses(code) }));
  renderAt('/models/decision-classifiers/jev');
  const form = await tryForm();
  fillTry(form);
  fireEvent.change(form.getByLabelText('Profile'), { target: { value: profile } });
  expect(form.getByRole('button', { name: 'Decide' })).toBeDisabled();
  const note = form.getByText(new RegExp(`^${message.replace(/[.]/g, '\\.')}`));
  expect(within(note).queryAllByRole('link').map(link => link.textContent)).toEqual(links);
  if (links.length) expect(within(note).getByRole('link', { name: 'Set up or repair Local Classifier' })).toHaveAttribute('href', '/models/decision-classifiers/jev/setup#decision-classifier-controls');
  expect(mocks.decide).not.toHaveBeenCalled();
});

it('offers an accurate request only Jev, even with Laya-MLX ready', async () => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady('auto', { accurate: refuses('classifiers-not-installed', 'laya-mlx'), fast: answers('laya-mlx') }));
  renderAt('/models/decision-classifiers/jev');
  const form = await tryForm();
  fillTry(form);
  expect(form.getByRole('button', { name: 'Decide' })).toBeDisabled();
  expect(form.getByText(/^No engine that may answer this profile is installed\./)).toBeInTheDocument();
  fireEvent.change(form.getByLabelText('Profile'), { target: { value: 'fast' } });
  expect(form.getByRole('button', { name: 'Decide' })).toBeEnabled();
});

it.each([
  ['decide-content-blocked', 'The abuse guard flagged this text, so it was not scored.', null],
  ['decide-screening-unavailable', 'The abuse guard could not screen this text, so it was not scored.', 'Open Abuse Guard'],
  ['decide-wording-too-long', 'The question and its longest option are too long for the engine that would answer. Shorten them.', null],
  ['classifiers-not-ready', 'The engine for this profile is installing or needs repair.', null],
  ['jev-timeout', 'The engine could not answer. Check its status above, then try again.', null],
  [undefined, 'The engine could not answer. Check its status above, then try again.', null],
])('shows a refusal as no answer in the result box: %s', async (code, message, link) => {
  mocks.enabled = true;
  mocks.overview.mockResolvedValue(bothReady());
  mocks.decide.mockRejectedValue(Object.assign(new Error('refused'), { code }));
  renderAt('/models/decision-classifiers/jev');
  const form = await tryForm();
  fillTry(form);
  fireEvent.click(form.getByRole('button', { name: 'Decide' }));
  const result = within(form.getByTestId('decide-result'));
  expect(await result.findByText(new RegExp(`^${message.replace(/[.]/g, '\\.')}`))).toBeInTheDocument();
  expect(result.queryByText(/^Chose:/)).not.toBeInTheDocument();
  expect(result.queryAllByRole('link').map(item => item.textContent)).toEqual(link ? [link] : []);
  await waitFor(() => expect(form.getByRole('button', { name: 'Decide' })).toBeEnabled());
});
