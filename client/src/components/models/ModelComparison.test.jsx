import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import ModelComparison from './ModelComparison';
import { ScatterChart } from '../ui/charts';
import MetricEvidence from './ComparisonMetricEvidence';
import * as api from '../../services/apiProviders';
import { triggerCosOnDemandTask } from '../../services/apiAgents';
vi.mock('../../services/apiProviders', () => ({ getModelComparison: vi.fn(), getModelComparisonEvidence: vi.fn() }));
vi.mock('../../services/apiAgents', () => ({ triggerCosOnDemandTask: vi.fn() }));
vi.mock('./ComparisonResearch', () => ({ default: () => <div>Research configuration</div> }));
vi.mock('./ComparisonMetricEvidence', async importOriginal => {
  const { default: Evidence } = await importOriginal();
  return { default: vi.fn(Evidence) };
});
vi.mock('../ui/charts', () => ({
  ResponsiveContainer: ({ children }) => <div>{children}</div>, ScatterChart: vi.fn(({ children }) => <div>{children}</div>),
  Scatter: ({ name, data }) => <div data-testid={`scatter-${name}`} data-values={JSON.stringify(data?.map(({ x, y }) => [x, y]))} data-labels={JSON.stringify(data?.map(({ label }) => label))} />,
  CartesianGrid: () => null, Tooltip: () => null, LabelList: () => null,
  XAxis: ({ label }) => <div data-testid="xaxis" data-label={label?.value} />, YAxis: () => null,
}));
const metric = (value, estimated = false) => ({ value, estimated, method: 'Example source', sources: [{ url: 'https://example.com', retrievedAt: '2026-09-01T00:00:00Z', methodology: 'Published' }] });
const row = (model, effort, quality, price, estimated = false) => ({ id: `${model}:${effort}`, providerId: 'example', provider: 'Example', model, modelKey: `example:${model}`, effort, quality: quality === null ? null : metric(quality, estimated), blendedPerMillion: metric(price), inputPerMillion: metric(price / 2), outputPerMillion: metric(price * 2), costPerTask: metric(price * (effort === 'high' ? 3 : 1)), needsResearch: quality === null || estimated });
const rows = [row('gpt-6-luna', 'low', 21, 0.2), row('gpt-6-luna', 'high', 32, 0.2), row('gpt-5.6-luna', 'low', 20, 0.45), row('claude-opus-5-5', 'high', 56, 8), row('unknown-model', 'high', null, 0)];
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); api.getModelComparison.mockResolvedValue({ composite: { anchor: 'Reference v1', rows } }); });

async function toggleDetails(summary) {
  const details = summary.closest('details');
  await act(async () => {
    details.open = !details.open;
  });
  return details;
}

const evidenceSummary = () => screen.getByText(/Selected configurations and evidence/);

it('mounts both disclosures on demand and isolates six search keystrokes from the chart and evidence', async () => {
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');

  const modelSummary = screen.getByText(/Select individual models/);
  expect(screen.queryByLabelText('Model toggles')).toBeNull();
  expect(screen.queryByRole('table', { hidden: true })).toBeNull();
  await toggleDetails(modelSummary);
  expect(within(screen.getByLabelText('Model toggles')).getAllByRole('button')).toHaveLength(4);
  await toggleDetails(modelSummary);
  expect(screen.queryByLabelText('Model toggles')).toBeNull();

  const evidence = await toggleDetails(evidenceSummary());
  expect(within(evidence).getAllByRole('row')).toHaveLength(rows.length + 1);
  ScatterChart.mockClear();
  MetricEvidence.mockClear();

  const filter = screen.getByLabelText('Filter models');
  for (const value of ['g', 'gp', 'gpt', 'gpt-', 'gpt-6', 'gpt-6-']) {
    fireEvent.change(filter, { target: { value } });
  }
  const toggles = within(screen.getByLabelText('Model toggles'));
  expect(toggles.getAllByRole('button')).toHaveLength(1);
  expect(toggles.getByRole('button', { name: /gpt-6-luna/ })).toHaveAttribute('aria-pressed', 'true');
  expect(ScatterChart).not.toHaveBeenCalled();
  expect(MetricEvidence).not.toHaveBeenCalled();
  await toggleDetails(evidenceSummary());
  expect(within(evidence).queryByRole('table', { hidden: true })).toBeNull();
});

it('queues only the chosen comparison model, regardless of filtered efforts, and keeps other models actionable', async () => {
  const example = { ...row('example-vendor/example-model-1-2', 'low', null, 1), comparisonModel: 'example-model-1.2' };
  const other = row('other-model', 'low', null, 1);
  api.getModelComparison.mockResolvedValue({ composite: { rows: [example, { ...example, id: 'example-high', effort: 'high' }, other] } });
  let finish;
  triggerCosOnDemandTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  triggerCosOnDemandTask.mockResolvedValueOnce({ success: true, request: { id: 'demand-other' } });
  render(<ModelComparison />);
  const button = await screen.findByRole('button', { name: 'Research example-model-1.2' });
  fireEvent.click(screen.getByRole('button', { name: '✓ high' }));
  fireEvent.click(button);
  fireEvent.click(button);
  expect(triggerCosOnDemandTask).toHaveBeenCalledTimes(1);
  expect(triggerCosOnDemandTask).toHaveBeenCalledWith('model-comparison-refresh', null, { targetModels: ['example-model-1.2'], silent: true });
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Research other-model' }));
  await screen.findByText(/Research request queued in CoS/);
  expect(triggerCosOnDemandTask).toHaveBeenLastCalledWith('model-comparison-refresh', null, { targetModels: ['other-model'], silent: true });
  finish({ success: true, request: { id: 'demand-example' } });
  await waitFor(() => expect(button).toHaveTextContent('Research requested'));
  expect(screen.getAllByRole('status')).toHaveLength(2);
});

it('shows queue failures on the affected model and allows retry', async () => {
  triggerCosOnDemandTask.mockRejectedValueOnce(new Error('CoS improvement is disabled'));
  triggerCosOnDemandTask.mockResolvedValueOnce({ success: true, request: { id: 'demand-retry' } });
  render(<ModelComparison />);
  const button = await screen.findByRole('button', { name: 'Research unknown-model' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('CoS improvement is disabled');
  expect(button).toBeEnabled();
  fireEvent.click(button);
  expect(await screen.findByRole('status')).toHaveTextContent('Research request queued');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('compares generations and vendors together with quick model and effort toggles', async () => {
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'gpt-6-luna,opus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Compare matching' }));
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.2,21],[0.6000000000000001,32]]');
  expect(screen.getByTestId('scatter-example:claude-opus-5-5')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Pair comparison' })).toHaveTextContent('-24 points');
  expect(screen.queryByTestId('scatter-example:gpt-5.6-luna')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '✓ high' }));
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.2,21]]');
  expect(screen.queryByTestId('scatter-example:claude-opus-5-5')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Research all gaps/ }));
  expect(screen.getByText('Research configuration')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Research selected/ }));
  expect(screen.getByText('Research configuration')).toBeTruthy();
});

it('plots current-workload measurements by default and preserves a choice of the historical workload', async () => {
  const [current, historical] = ['Artificial Analysis Intelligence Index v5.0.1', 'Artificial Analysis Intelligence Index v4.3.2'];
  const fable = { ...row('claude-fable-5.2', 'medium', 56.4, 3.8), quality: { value: 56.4, estimated: false, methodId: 0, sourceIds: [0] } };
  const legacyFable = { ...fable, quality: { ...fable.quality, value: 54.8, estimated: true }, costPerTask: null, needsResearch: true };
  api.getModelComparison.mockImplementation(async anchor => ({
    anchors: [current, historical],
    composite: {
      anchor: anchor === historical ? historical : current,
      rows: [anchor === historical ? legacyFable : fable],
      methods: [anchor === historical ? 'Historical workload method' : 'Current workload method'],
      sources: metric(0).sources,
    },
  }));
  const { unmount } = render(<ModelComparison />);
  await screen.findByTestId('scatter-example:claude-fable-5.2');
  const index = screen.getByLabelText('Intelligence index');
  expect(index).toHaveValue(current);
  expect(api.getModelComparison).toHaveBeenCalledWith('', { silent: true });
  expect(screen.getByTestId('scatter-example:claude-fable-5.2')).toHaveAttribute('data-values', '[[3.8,56.4]]');
  expect(screen.getByRole('button', { name: 'Research all gaps (0)' })).toBeInTheDocument();
  await toggleDetails(evidenceSummary());
  expect(screen.getByText('Current workload method')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Include estimates'));
  expect(screen.getByTestId('scatter-example:claude-fable-5.2')).toBeTruthy();
  fireEvent.change(index, { target: { value: historical } });
  await screen.findByText(/Task cost includes the token usage.*v4\.3\.2/);
  expect(api.getModelComparison).toHaveBeenLastCalledWith(historical, { silent: true });
  expect(screen.queryByTestId('scatter-example:claude-fable-5.2')).toBeNull();
  expect(screen.getByRole('button', { name: 'Research all gaps (1)' })).toBeInTheDocument();
  expect(screen.getByText('Historical workload method')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'inputPerMillion' } });
  fireEvent.click(screen.getByLabelText('Include estimates'));
  expect(screen.getByTestId('scatter-example:claude-fable-5.2')).toHaveAttribute('data-values', '[[1.9,54.8]]');
  unmount();
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:claude-fable-5.2');
  expect(screen.getByLabelText('Intelligence index')).toHaveValue(historical);
  expect(api.getModelComparison).toHaveBeenLastCalledWith(historical, { silent: true });
  expect(screen.getByTestId('scatter-example:claude-fable-5.2')).toHaveAttribute('data-values', '[[1.9,54.8]]');
});

it('preserves empty selections across reload, handles zero costs and switches axes', async () => {
  const { unmount } = render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'inputPerMillion' } });
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.1,21],[0.1,32]]');
  fireEvent.click(screen.getByRole('button', { name: 'Clear models' }));
  unmount();
  render(<ModelComparison />);
  await waitFor(() => expect(api.getModelComparison).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId('scatter-example:gpt-6-luna')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All models' }));
  await screen.findByTestId('scatter-example:gpt-6-luna');
});

it('keeps the latest index when a superseded request finishes later', async () => {
  const anchors = ['Current index', 'Historical index'];
  const [current, historical] = anchors;
  const response = (anchor, score) => ({ anchors, composite: { anchor, rows: [row('example', 'low', score, 0.2)] } });
  let finishHistorical;
  api.getModelComparison.mockResolvedValueOnce(response(current, 20))
    .mockImplementationOnce(() => new Promise(resolve => { finishHistorical = resolve; }))
    .mockResolvedValueOnce(response(current, 30));
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:example');
  const index = screen.getByLabelText('Intelligence index');
  fireEvent.change(index, { target: { value: historical } });
  expect(index).toHaveValue(historical);
  fireEvent.change(index, { target: { value: current } });
  await waitFor(() => expect(screen.getByTestId('scatter-example:example')).toHaveAttribute('data-values', '[[0.2,30]]'));
  await act(async () => finishHistorical(response(historical, 10)));
  expect(index).toHaveValue(current);
  expect(screen.getByTestId('scatter-example:example')).toHaveAttribute('data-values', '[[0.2,30]]');
});

it('surfaces load failure and successfully reloads without losing the page controls', async () => {
  api.getModelComparison.mockRejectedValueOnce(new Error('Source catalog unavailable'));
  render(<ModelComparison />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Source catalog unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Reload data' }));
  await screen.findByTestId('scatter-example:gpt-6-luna');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('filters loaded chart evidence by provider and restores all providers without fetching or choosing an execution model', async () => {
  api.getModelComparison.mockResolvedValue({ composite: { rows: [
    rows[0], { ...rows[3], providerId: 'peer', provider: 'Peer', modelKey: 'peer:claude-opus-5-5' },
  ] } });
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  const filter = screen.getByLabelText('Provider filter');
  fireEvent.change(filter, { target: { value: 'peer' } });
  expect(screen.queryByTestId('scatter-example:gpt-6-luna')).toBeNull();
  expect(screen.getByTestId('scatter-peer:claude-opus-5-5')).toBeTruthy();
  fireEvent.change(filter, { target: { value: '' } });
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toBeTruthy();
  expect(screen.getByTestId('scatter-peer:claude-opus-5-5')).toBeTruthy();
  expect(api.getModelComparison).toHaveBeenCalledTimes(1);
});

it('upgrades the legacy token-rate default without losing filters and remembers an explicit token-rate choice', async () => {
  localStorage.setItem('portos-composite-comparison-v1', JSON.stringify({ priceId: 'blendedPerMillion', models: ['gpt-6-luna'], efforts: ['low', 'high'] }));
  const { unmount } = render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  expect(screen.getByLabelText('X axis')).toHaveValue('costPerTask');
  expect(screen.queryByTestId('scatter-example:claude-opus-5-5')).toBeNull();
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.2,21],[0.6000000000000001,32]]');
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'blendedPerMillion' } });
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.2,21],[0.2,32]]');
  expect(screen.getByText(/vertical effort curves do not mean equal task cost/)).toBeTruthy();
  unmount();
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  expect(screen.getByLabelText('X axis')).toHaveValue('blendedPerMillion');
});

it('never substitutes a token rate for missing task cost and lets users exclude estimated task costs', async () => {
  api.getModelComparison.mockResolvedValue({ composite: { rows: [
    { ...rows[0], costPerTask: null },
    { ...rows[1], costPerTask: metric(0.6, true) },
    { ...rows[3], costPerTask: metric(0) },
  ] } });
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  expect(screen.getByTestId('scatter-example:gpt-6-luna')).toHaveAttribute('data-values', '[[0.6,32]]');
  expect(screen.getByTestId('scatter-example:claude-opus-5-5')).toHaveAttribute('data-values', '[[0,56]]');
  fireEvent.click(screen.getByLabelText('Include estimates'));
  expect(screen.queryByTestId('scatter-example:gpt-6-luna')).toBeNull();
  expect(screen.getByTestId('scatter-example:claude-opus-5-5')).toBeTruthy();
});

it('defaults fit visible to active and toggles back to full axes', async () => {
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  const fitBtn = screen.getByRole('button', { name: 'Reset axes' });
  expect(fitBtn).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(fitBtn);
  expect(screen.getByRole('button', { name: 'Fit visible' })).toHaveAttribute('aria-pressed', 'false');
});


it('plots local zero API costs with configured evidence and explains their exclusion on a log scale', async () => {
  const localCost = { value: 0, estimated: false, method: 'Local inference: $0 API charges. Hardware and electricity excluded.', sourceIds: [] };
  api.getModelComparison.mockResolvedValue({ composite: { sources: [], rows: [
    { ...row('ornith-1.0-35b', 'reasoning', 19, 0, true), costPerTask: localCost },
  ] } });
  render(<ModelComparison />);
  expect(await screen.findByTestId('scatter-example:ornith-1.0-35b')).toHaveAttribute('data-values', '[[0,19]]');
  await toggleDetails(evidenceSummary());
  expect(screen.getByText('Configured cost')).toBeTruthy();
  expect(screen.getByText(/Local inference shows \$0 API charges/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Log cost scale'));
  expect(screen.queryByTestId('scatter-example:ornith-1.0-35b')).toBeNull();
  expect(screen.getByText(/No points match/)).toBeTruthy();
});

it('keeps researched Hydrogen token prices and sources visible after reload without inventing chart points', async () => {
  const hydrogen = { ...row('gemini-4-hydrogen-high', 'high', null, 3), comparisonModel: 'gemini-4-hydrogen', costPerTask: null, inputPerMillion: metric(1.5), outputPerMillion: metric(7.5) };
  api.getModelComparison.mockResolvedValue({ composite: { rows: [hydrogen, { ...hydrogen, id: 'duplicate-provider', provider: 'Another provider' }] } });
  render(<ModelComparison />);
  const pricing = await screen.findByLabelText('gemini-4-hydrogen token pricing');
  expect(pricing).toHaveTextContent('Input: $1.50 / 1M');
  expect(pricing).toHaveTextContent('Output: $7.50 / 1M');
  expect(within(pricing).getAllByRole('link', { name: 'example.com' })).toHaveLength(2);
  expect(screen.getByText(/Partial comparison data:/)).toBeTruthy();
  expect(screen.getByText(/Plotting requires both an intelligence score/)).toBeTruthy();
  expect(screen.queryByTestId('scatter-example:gemini-4-hydrogen-high')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reload data' }));
  await waitFor(() => expect(api.getModelComparison).toHaveBeenCalledTimes(2));
  expect(screen.getByLabelText('gemini-4-hydrogen token pricing')).toHaveTextContent('Output: $7.50 / 1M');
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'inputPerMillion' } });
  expect(screen.queryByTestId('scatter-example:gemini-4-hydrogen-high')).toBeNull();
  expect(screen.getByRole('button', { name: 'Research gemini-4-hydrogen' })).toBeEnabled();
});

it('plots one point for a model whose efforts all carry the same score', async () => {
  const sameScore = ['low', 'medium', 'high'].map(effort => ({ ...row('example-local', effort, 20, 0, true), costPerTask: metric(0) }));
  api.getModelComparison.mockResolvedValue({ composite: { anchor: 'Reference v1', rows: [...sameScore, row('gpt-6-luna', 'low', 21, 0.2), row('gpt-6-luna', 'high', 32, 0.2)] } });
  render(<ModelComparison />);
  const local = await screen.findByTestId('scatter-example:example-local');
  expect(JSON.parse(local.dataset.values)).toEqual([[0, 20]]);
  expect(JSON.parse(local.dataset.labels)).toEqual(['example-local (low–high, same score) ≈']);
  // Measured efforts that differ still plot separately.
  expect(JSON.parse(screen.getByTestId('scatter-example:gpt-6-luna').dataset.values)).toHaveLength(2);
  expect(screen.getByText(/2 identical provider or effort points combined/)).toBeTruthy();
});

it('lists, rather than ranges, equal-score efforts separated by a different one', async () => {
  const efforts = [['low', 20], ['medium', 25], ['high', 20]].map(([effort, quality]) => ({ ...row('example-local', effort, quality, 0, true), costPerTask: metric(0) }));
  api.getModelComparison.mockResolvedValue({ composite: { anchor: 'Reference v1', rows: efforts } });
  render(<ModelComparison />);
  const local = await screen.findByTestId('scatter-example:example-local');
  expect(JSON.parse(local.dataset.values)).toEqual(expect.arrayContaining([[0, 20], [0, 25]]));
  expect(JSON.parse(local.dataset.values)).toHaveLength(2);
  expect(JSON.parse(local.dataset.labels)).toContain('example-local (low, high, same score) ≈');
});

it('plots intelligence against output speed and leaves unmeasured models off the speed axis', async () => {
  const fast = { ...row('gpt-6-luna', 'low', 21, 0.2), tokensPerSecond: metric(140) };
  const local = { ...row('example-local', 'high', 30, 0), tokensPerSecond: metric(120.5) };
  const unmeasured = row('unmeasured-local', 'high', 25, 0);
  api.getModelComparison.mockResolvedValue({ composite: { anchor: 'Reference v1', rows: [fast, local, unmeasured] } });
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'tokensPerSecond' } });
  expect(screen.getByRole('heading', { name: 'Speed vs. intelligence' })).toBeTruthy();
  expect(screen.getByTestId('xaxis').dataset.label).toBe('Output tokens / second (higher is better)');
  expect(JSON.parse(screen.getByTestId('scatter-example:example-local').dataset.values)).toEqual([[120.5, 30]]);
  expect(screen.queryByTestId('scatter-example:unmeasured-local')).toBeNull();
  expect(screen.getByLabelText('Log speed scale')).toBeTruthy();
});

const measuredMetric = (value, { stale = false, profile = 'benchmark' } = {}) => ({
  value, estimated: stale, method: 'Measured on this machine', sources: [{ url: '/models/performance/results', retrievedAt: '2026-11-20T00:00:00.000Z', methodology: 'Measured' }],
  measurement: { assessedAt: '2026-11-20T00:00:00.000Z', runtime: 'mtplx', tuningLabel: null, stale, staleReason: stale ? 'Measured on a different machine state — installed memory 32 → 64.' : null, profile },
});
const localRow = (model, quality, metrics = {}) => ({ ...row(model, 'high', quality, 0), provider: 'MTPLX', providerId: 'mtplx', modelKey: `mtplx:${model}`, localInference: true, runtime: 'mtplx', ...metrics });

it('plots measured first-token time with lower-is-better copy and sends unmeasured local rows to their Measure drawer', async () => {
  const route = { ...row('gpt-6-luna', 'low', 21, 0.2), tokensPerSecond: metric(140), localInference: false };
  const measured = localRow('example-mtp', 30, { ttftMs: measuredMetric(380), prefillTokensPerSecond: measuredMetric(1500) });
  const stale = localRow('example-mlx', 28, { ttftMs: measuredMetric(520, { stale: true, profile: 'context-sweep' }) });
  const unmeasured = localRow('unmeasured-local', 25);
  api.getModelComparison.mockResolvedValue({ composite: { anchor: 'Reference v1', rows: [route, measured, stale, unmeasured] } });
  render(<MemoryRouter><ModelComparison /></MemoryRouter>);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'ttftMs' } });
  expect(screen.getByRole('heading', { name: 'Latency vs. intelligence' })).toBeTruthy();
  expect(screen.getByTestId('xaxis').dataset.label).toBe('Milliseconds to first token (lower is better)');
  expect(JSON.parse(screen.getByTestId('scatter-mtplx:example-mtp').dataset.values)).toEqual([[380, 30]]);
  // A stale reading still plots, as an estimate.
  expect(JSON.parse(screen.getByTestId('scatter-mtplx:example-mlx').dataset.labels)).toEqual(['example-mlx (high) ≈']);
  // Never plotted at an estimate: no published latency for the API route, no reading for the unmeasured one.
  expect(screen.queryByTestId('scatter-example:gpt-6-luna')).toBeNull();
  expect(screen.queryByTestId('scatter-mtplx:unmeasured-local')).toBeNull();

  const table = await toggleDetails(evidenceSummary());
  const unmeasuredRow = within(table).getByText('unmeasured-local').closest('tr');
  expect(within(unmeasuredRow).getAllByText('Not measured').length).toBeGreaterThan(0);
  expect(within(unmeasuredRow).getByRole('link', { name: 'Run an assessment' })).toHaveAttribute('href', '/models/performance/results?measureBackend=mtplx&measureModel=unmeasured-local');
  const staleRow = within(table).getByText('example-mlx').closest('tr');
  expect(staleRow).toHaveTextContent('≈ 520 ms');
  expect(staleRow).toHaveTextContent(/on mtplx/);
  expect(staleRow).toHaveTextContent('Stale: Measured on a different machine state — installed memory 32 → 64.');
  expect(within(table).getByText('gpt-6-luna').closest('tr')).toHaveTextContent('Not published');
  expect(screen.getByRole('link', { name: 'Benchmark local models side by side' })).toHaveAttribute('href', '/models/performance/tuning');

  fireEvent.change(screen.getByLabelText('X axis'), { target: { value: 'prefillTokensPerSecond' } });
  expect(screen.getByTestId('xaxis').dataset.label).toBe('Prompt tokens / second (higher is better)');
  expect(JSON.parse(screen.getByTestId('scatter-mtplx:example-mtp').dataset.values)).toEqual([[1500, 30]]);
  expect(screen.queryByTestId('scatter-mtplx:example-mlx')).toBeNull();
});

it('avoids a duplicate h1, collapses model toggles until searched, and styles active toggle buttons', async () => {
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:gpt-6-luna');
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  expect(screen.getByRole('heading', { level: 2, name: 'Cost vs. intelligence' })).toBeTruthy();

  const modelDetails = screen.getByText(/Select individual models/).closest('details');
  expect(modelDetails).not.toHaveAttribute('open');
  fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'luna' } });
  expect(modelDetails).toHaveAttribute('open');

  const activeHeight = screen.getByRole('button', { name: '600px' });
  const inactiveHeight = screen.getByRole('button', { name: '420px' });
  expect(activeHeight).toHaveAttribute('aria-pressed', 'true');
  expect(activeHeight.className).toContain('border-port-accent');
  expect(inactiveHeight).toHaveAttribute('aria-pressed', 'false');
  expect(inactiveHeight.className).not.toContain('border-port-accent');
});

it('offers the matching workload for missing Astra costs and plots the returned measurement', async () => {
  const anchor = 'Artificial Analysis Intelligence Index v5.0.2';
  const anchors = [anchor, 'Reference v1'];
  const astra = row('gpt-6.3-astra', 'max', 64, 6.13);
  api.getModelComparison.mockResolvedValueOnce({ anchors, composite: { anchor: anchors[1], rows: [{ ...astra, costPerTask: null }] } })
    .mockResolvedValueOnce({ anchors, composite: { anchor, rows: [astra] } });
  render(<ModelComparison />);
  fireEvent.click(await screen.findByRole('button', { name: /Show GPT-6.3 Astra task costs/ }));
  expect(await screen.findByTestId('scatter-example:gpt-6.3-astra')).toHaveAttribute('data-values', '[[6.13,64]]');
  expect(api.getModelComparison).toHaveBeenLastCalledWith(anchor, { silent: true });
  expect(screen.queryByText(/Show GPT-6.3 Astra task costs/)).toBeNull();
});

it('derives lean chart rows and loads evidence references only when the evidence table opens', async () => {
  const source = { url: 'https://example.com/lean', retrievedAt: '2026-09-01T00:00:00Z', methodology: 'Published' };
  const lean = { providerId: 'example', model: 'lean-model', effort: 'high',
    quality: { value: 40, methodId: 0 }, inputPerMillion: { value: 1, methodId: 0 }, outputPerMillion: { value: 5, estimated: true, methodId: 0 }, costPerTask: { value: 2, methodId: 0 } };
  api.getModelComparison.mockResolvedValue({ providers: { example: 'Example' }, composite: { view: 'chart', anchor: 'Reference v1', methods: ['Lean method'], rows: [lean] } });
  api.getModelComparisonEvidence.mockResolvedValue({ anchor: 'Reference v1', sources: [source], rows: { 'example:lean-model:high': { quality: [0], inputPerMillion: [0], outputPerMillion: [0] } } });
  render(<ModelComparison />);
  await screen.findByTestId('scatter-example:lean-model');
  expect(api.getModelComparisonEvidence).not.toHaveBeenCalled();
  const evidence = await toggleDetails(evidenceSummary());
  await waitFor(() => expect(api.getModelComparisonEvidence).toHaveBeenCalledWith('Reference v1', { silent: true }));
  expect(within(evidence).getByText('Example')).toBeTruthy();
  await waitFor(() => expect(MetricEvidence.mock.calls.some(([props]) => props.metric?.sources?.[0]?.url === source.url)).toBe(true));
  expect(MetricEvidence.mock.calls.some(([props]) => props.metric?.method === 'Lean method')).toBe(true);
});
