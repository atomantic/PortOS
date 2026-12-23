import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PortosModelBenchmarkPanel from './PortosModelBenchmarkPanel';
import * as api from '../../services/apiLocalLlm';
import toast from '../ui/Toast';

vi.mock('../../services/apiLocalLlm', () => ({
  getModelPerformanceBenchmarks: vi.fn(),
  discoverModelPerformanceModels: vi.fn(),
  runModelPerformanceBenchmark: vi.fn(),
}));
vi.mock('../ui/Toast');
vi.mock('../ui/charts', () => ({
  ResponsiveContainer: ({ children }) => <div>{children}</div>,
  ScatterChart: ({ children }) => <div>{children}</div>,
  Scatter: ({ name, data }) => <div data-testid={`scatter-${name}`} data-values={JSON.stringify(data?.map(({ x, y }) => [x, y]))} />,
  CartesianGrid: () => null,
  Tooltip: () => null,
  XAxis: ({ label }) => <div data-testid="xaxis" data-label={label?.value} />,
  YAxis: ({ label }) => <div data-testid="yaxis" data-label={label?.value} />,
}));

const runSource = {
  url: 'portos://model-comparison/00000000-0000-4000-8000-000000000001',
  retrievedAt: '2026-09-23T00:00:00.000Z',
  methodology: 'PortOS Task Bench v1',
};
const metric = value => ({ value, source: runSource });
const observation = ({ id, provider, model, score, tokens, cost = null, billing = 'subscription', tokenBasis = 'measured' }) => ({
  id,
  provider,
  model,
  effort: 'high',
  configuration: 'PortOS Task Bench v1; temperature=0',
  billing,
  benchmark: 'PortOS Task Bench v1 (deterministic)',
  quality: metric(score),
  costPerTask: null,
  inputPerMillion: null,
  outputPerMillion: null,
  reasoningPerMillion: null,
  responseSeconds: metric(4),
  tokensPerSecond: metric(tokens / 4),
  tokensPerRun: metric(tokens),
  inputTokens: metric(tokens - 20),
  outputTokens: metric(20),
  apiEquivalentCost: cost === null ? null : metric(cost),
  tokenBasis,
  completedTasks: 5,
  totalTasks: 5,
  quota: null,
  notes: 'No prompt or model response is stored.',
});
const codexRun = observation({ id: 'portos:codex-run', provider: 'Codex', model: 'gpt-6-luna', score: 80, tokens: 120, cost: 0.0002 });
const localRun = observation({ id: 'portos:local-run', provider: 'Ollama', model: 'qwen3.6:35b', score: 60, tokens: 150, billing: 'local', tokenBasis: 'estimated' });
const inventory = [
  { id: 'codex', name: 'Codex', billing: 'subscription', canBenchmark: true, canDiscover: false, models: [{ model: 'gpt-6-luna', efforts: ['low', 'high'] }] },
  { id: 'ollama', name: 'Ollama', billing: 'local', canBenchmark: true, canDiscover: true, models: [{ model: 'qwen3.6:35b', efforts: [] }] },
];

beforeEach(() => {
  vi.clearAllMocks();
  api.getModelPerformanceBenchmarks.mockResolvedValue({ schemaVersion: 1, observations: [codexRun, localRun], inventory });
});

it('runs the confirmed provider, model and effort, then displays the saved result', async () => {
  api.runModelPerformanceBenchmark.mockResolvedValue({ observation: codexRun, complete: true });
  render(<PortosModelBenchmarkPanel />);

  await screen.findByTestId('xaxis');
  await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('gpt-6-luna'));
  await waitFor(() => expect(screen.getByLabelText('Reasoning effort')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Reasoning effort'), { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run five tasks' }));
  expect(api.runModelPerformanceBenchmark).not.toHaveBeenCalled();
  expect(screen.getByRole('group', { name: 'Send five sequential requests to Codex for gpt-6-luna (high effort)?' })).toBeInTheDocument();
  expect(screen.getByLabelText('Provider')).toBeDisabled();
  expect(screen.getByLabelText('Model')).toBeDisabled();
  expect(screen.getByLabelText('Reasoning effort')).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(api.runModelPerformanceBenchmark).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Start benchmark' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Provider')).toBeEnabled();

  fireEvent.click(screen.getByRole('button', { name: 'Run five tasks' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));

  await waitFor(() => expect(api.runModelPerformanceBenchmark).toHaveBeenCalledWith(
    { providerId: 'codex', model: 'gpt-6-luna', effort: 'high' },
    expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }),
  ));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Benchmark saved: 80% correct'));
  expect(api.runModelPerformanceBenchmark).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('scatter-Codex')).toHaveAttribute('data-values', '[[120,80]]');
});

it('compares all runs by tokens and limits the cost view to models with known API rates', async () => {
  render(<PortosModelBenchmarkPanel />);

  await screen.findByTestId('scatter-Ollama');
  expect(screen.getByTestId('scatter-Codex')).toHaveAttribute('data-values', '[[120,80]]');
  expect(screen.getByTestId('scatter-Ollama')).toHaveAttribute('data-values', '[[150,60]]');

  fireEvent.click(screen.getByRole('button', { name: 'API equivalent' }));
  await screen.findByTestId('scatter-Codex');
  expect(screen.queryByTestId('scatter-Ollama')).toBeNull();
  expect(screen.getByTestId('scatter-Codex')).toHaveAttribute('data-values', '[[0.2,80]]');
  expect(screen.getByTestId('xaxis')).toHaveAttribute('data-label', 'Estimated API equivalent per 1,000 runs');
  expect(screen.getByText('~$0.20')).toBeTruthy();
});

it('shows a failed load as an error with Retry, not as a machine without providers or runs', async () => {
  api.getModelPerformanceBenchmarks.mockRejectedValueOnce(new Error('offline'));
  render(<PortosModelBenchmarkPanel />);
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  expect(screen.queryByText(/No enabled subscription|No PortOS benchmark runs/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByTestId('scatter-Codex')).toBeTruthy();
});
