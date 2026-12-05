import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from '../../lib/router/index.js';

const mocks = vi.hoisted(() => ({ overview: vi.fn(), toggle: vi.fn(), publish: vi.fn(), enabled: false }));
vi.mock('./JevPanel', () => ({ default: () => <div>Jev controls</div> }));
vi.mock('./LayaMlxPanel', () => ({ default: () => <div>Laya controls</div> }));
vi.mock('../../services/apiLocalLlm.js', () => ({ getDecisionClassifiers: mocks.overview }));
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
const overview = ({ primary = 'jev', companion = null, jevStatus, layaStatus } = {}) => ({
  feature: { id: 'decision-classifiers', enabled: false },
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
  <Route path="/models/decision-classifiers/jev/setup" element={<div>Jev setup view</div>} />
</Routes></MemoryRouter>);

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = false;
  mocks.overview.mockResolvedValue(overview());
});

it('keeps classifier selection in the URL and mounts only the selected adapter', async () => {
  renderAt('/models/decision-classifiers');
  expect(await screen.findByText('Jev controls')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Laya-MLX' }));
  expect(await screen.findByText('Laya controls')).toBeInTheDocument();
  expect(screen.queryByText('Jev controls')).not.toBeInTheDocument();
  const tab = screen.getByRole('tab', { name: 'Laya-MLX' });
  expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveAttribute('id', tab.getAttribute('aria-controls'));
});

it('lands on the engine recommended for this machine instead of always Jev', async () => {
  mocks.overview.mockResolvedValue(overview({ primary: 'laya-mlx' }));
  renderAt('/models/decision-classifiers');
  expect(await screen.findByText('Laya controls')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Laya-MLX' })).toHaveAttribute('aria-selected', 'true');
});

it.each([
  ['no engine is recommended', () => mocks.overview.mockResolvedValue(overview({ primary: null }))],
  ['the recommendation cannot be read', () => mocks.overview.mockRejectedValue(new Error('offline'))],
  ['the recommendation names an unknown engine', () => mocks.overview.mockResolvedValue(overview({ primary: 'constructor' }))],
])('lands on Jev when %s', async (_label, arrange) => {
  arrange();
  renderAt('/models/decision-classifiers');
  expect(await screen.findByText('Jev controls')).toBeInTheDocument();
});

it('shows the machine line and one card per engine with its role, footprint, install state and recommendation', async () => {
  mocks.overview.mockResolvedValue(overview({
    primary: 'jev', companion: 'laya-mlx',
    jevStatus: { supported: true, ready: false, setupState: 'incomplete', issue: { code: 'package-version-mismatch', message: 'Package versions do not match.', action: 'Repair jev.' } },
  }));
  renderAt('/models/decision-classifiers/laya-mlx');
  expect(await screen.findByText('This machine: macOS · Apple Silicon · 64 GB RAM. Example reason for this machine.')).toBeInTheDocument();

  const jev = within(screen.getByTestId('decision-engine-jev'));
  expect(jev.getByRole('heading', { name: 'Jev' })).toBeInTheDocument();
  expect(jev.getByText('Accurate')).toBeInTheDocument();
  expect(jev.getByText('Needs repair')).toBeInTheDocument();
  expect(jev.getByText('Recommended for this machine')).toBeInTheDocument();
  expect(jev.getByText(/Jev footprint\. Input limit: Jev limit\./)).toBeInTheDocument();
  expect(jev.getByText('Package versions do not match. Repair jev.')).toBeInTheDocument();
  expect(jev.getByRole('link', { name: 'Set up Jev' })).toHaveAttribute('href', '/models/decision-classifiers/jev/setup');

  const laya = within(screen.getByTestId('decision-engine-laya-mlx'));
  expect(laya.getByText('Fast')).toBeInTheDocument();
  expect(laya.getByText('Not installed')).toBeInTheDocument();
  expect(laya.getByText('Recommended for this machine')).toBeInTheDocument();
  expect(laya.getByRole('link', { name: 'Set up Laya-MLX' })).toHaveAttribute('href', '/models/decision-classifiers/laya-mlx');
});

it('badges only the recommended engine and offers no setup link for an installed, selected one', async () => {
  renderAt('/models/decision-classifiers/jev');
  const jev = within(await screen.findByTestId('decision-engine-jev'));
  expect(jev.getByText('Installed')).toBeInTheDocument();
  expect(jev.getByText('Recommended for this machine')).toBeInTheDocument();
  expect(jev.queryByRole('link')).not.toBeInTheDocument();
  expect(within(screen.getByTestId('decision-engine-laya-mlx')).queryByText('Recommended for this machine')).not.toBeInTheDocument();
});

it('toggles the one decision-classifiers feature from the page header and publishes the confirmed state', async () => {
  mocks.toggle.mockResolvedValue({ features: [{ id: 'decision-classifiers', enabled: true }], groups: [] });
  renderAt('/models/decision-classifiers/jev');
  expect(await screen.findByText(/Automated integrations: disabled\./)).toBeInTheDocument();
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
  fireEvent.click(screen.getByRole('button', { name: 'Open Jev' }));
  expect(await screen.findByText('Jev controls')).toBeInTheDocument();
});
