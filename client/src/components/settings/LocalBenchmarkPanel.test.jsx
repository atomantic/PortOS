import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiLocalLlm.js', () => ({ startLocalLlmAssessmentBenchmark: vi.fn() }));
vi.mock('../ui/Toast');

import { startLocalLlmAssessmentBenchmark } from '../../services/apiLocalLlm.js';
import LocalBenchmarkPanel, { benchmarkCandidates, benchmarkGenerations } from './LocalBenchmarkPanel.jsx';

const profile = { contextTokens: 4096, runs: 3, runOptions: [3, 5, 10], maxTokens: 512, warmupRuns: 1, minModels: 2, maxModels: 8, workload: 'code-generation-v1' };
const report = {
  benchmarkProfile: profile,
  assessments: [
    { backend: 'ollama', modelId: 'example-mlx', tuningKey: '', profile: 'benchmark', assessedAt: '2026-11-20T00:00:00.000Z', residentGb: 9.5,
      performance: { meanTokensPerSecond: 48.2, meanPromptTokensPerSecond: 910, meanTtftMs: 420 } },
    { backend: 'ollama', modelId: 'example-mlx', tuningKey: 'num_ctx=8192', performance: { meanTokensPerSecond: 99 } },
    { backend: 'mtplx', modelId: 'example-mtp', tuningKey: '', assessedAt: '2026-11-19T00:00:00.000Z', staleness: { stale: true, description: 'Measured on a different machine state.' },
      performance: { meanTokensPerSecond: 71.5, meanPromptTokensPerSecond: 640, meanTtftMs: 380, tokensEstimated: true } },
    { backend: 'llama', modelId: 'uninstalled-model', tuningKey: '' },
  ],
  unassessed: [{ backend: 'lmstudio', modelId: 'never-measured' }],
  uninstalled: [{ backend: 'llama', modelId: 'uninstalled-model' }],
};
const labels = { ollama: 'Ollama', mtplx: 'MTPLX', lmstudio: 'LM Studio' };
const runtimeLabelFor = (id) => labels[id] || id;

let location;
function LocationProbe() { location = useLocation(); return null; }
const renderPanel = (props = {}, initialEntry = '/models/performance/tuning') => render(
  <MemoryRouter initialEntries={[initialEntry]}>
    <LocalBenchmarkPanel report={report} runtimeLabelFor={runtimeLabelFor} disabled={false} {...props} />
    <LocationProbe />
  </MemoryRouter>,
);

beforeEach(() => { vi.clearAllMocks(); });

describe('LocalBenchmarkPanel', () => {
  it('offers each installed model once, never an uninstalled one, and counts warm-up plus measured runs', () => {
    expect(benchmarkCandidates(report).map((m) => `${m.backend}:${m.modelId}`)).toEqual(['lmstudio:never-measured', 'mtplx:example-mtp', 'ollama:example-mlx']);
    expect(benchmarkGenerations(2, profile)).toBe(8);
    expect(benchmarkGenerations(2, profile, 10)).toBe(22);
  });

  it('needs two picks, keeps them in the URL, and names every model and generation before queuing', async () => {
    const user = userEvent.setup();
    startLocalLlmAssessmentBenchmark.mockResolvedValue({ status: 'running', mode: 'benchmark', total: 2 });
    renderPanel();
    const start = screen.getByRole('button', { name: /Benchmark .*selected/ });
    expect(start).toBeDisabled();
    await user.click(screen.getByLabelText(/example-mlx/));
    expect(start).toBeDisabled();
    expect(screen.getByText('Pick at least 2 models.')).toBeInTheDocument();
    await user.click(screen.getByLabelText(/example-mtp/));
    expect(new URLSearchParams(location.search).get('benchModels').split(',')).toHaveLength(2);
    expect(start).toBeEnabled();

    await user.click(start);
    expect(startLocalLlmAssessmentBenchmark).not.toHaveBeenCalled();
    const gate = screen.getByRole('heading', { name: 'Benchmark 2 models side by side?' }).closest('div.bg-port-card');
    expect(gate).toHaveTextContent('MTPLX · example-mtp');
    expect(gate).toHaveTextContent('Ollama · example-mlx');
    expect(gate).toHaveTextContent(/8 generations in total: per model, 1 discarded warm-up then 3 measured runs of up to 512 output tokens of code generation on a 4K-token prompt, at backend defaults/);
    await user.click(within(gate).getByRole('button', { name: 'Start benchmark' }));
    expect(startLocalLlmAssessmentBenchmark).toHaveBeenCalledWith({ models: [
      { backend: 'mtplx', modelId: 'example-mtp' },
      { backend: 'ollama', modelId: 'example-mlx' },
    ], runs: 3 }, { silent: true });
  });

  it('lets the user pick more measured runs and names them in the gate', async () => {
    const user = userEvent.setup();
    startLocalLlmAssessmentBenchmark.mockResolvedValue({ status: 'running', mode: 'benchmark', total: 2 });
    renderPanel();
    await user.click(screen.getByLabelText(/example-mlx/));
    await user.click(screen.getByLabelText(/example-mtp/));
    await user.selectOptions(screen.getByLabelText('Measured runs'), '10');
    await user.click(screen.getByRole('button', { name: /Benchmark .*selected/ }));
    const gate = screen.getByRole('heading', { name: 'Benchmark 2 models side by side?' }).closest('div.bg-port-card');
    expect(gate).toHaveTextContent(/22 generations in total: per model, 1 discarded warm-up then 10 measured runs/);
    await user.click(within(gate).getByRole('button', { name: 'Start benchmark' }));
    expect(startLocalLlmAssessmentBenchmark).toHaveBeenCalledWith(expect.objectContaining({ runs: 10 }), { silent: true });
  });

  it('shows the median with its spread and flags a noisy reading', async () => {
    const { encodeLocalModelAssessmentKey } = await import('../../lib/localModelAssessmentKey');
    const spreadReport = {
      ...report,
      assessments: [
        { backend: 'ollama', modelId: 'steady', tuningKey: '', profile: 'benchmark', benchmark: { runs: 5, workload: 'code-generation-v1' },
          performance: { meanTokensPerSecond: 50, spread: { tokensPerSecond: { n: 5, median: 51, mean: 50, stddev: 1.2, cv: 0.024, min: 48, max: 52 } } } },
        { backend: 'mtplx', modelId: 'jumpy', tuningKey: '', profile: 'benchmark', benchmark: { runs: 3 },
          performance: { meanTokensPerSecond: 70, spread: { tokensPerSecond: { n: 3, median: 40, mean: 70, stddev: 50, cv: 0.71, min: 30, max: 140 } } } },
      ],
      unassessed: [],
      uninstalled: [],
    };
    const picks = [{ backend: 'ollama', modelId: 'steady' }, { backend: 'mtplx', modelId: 'jumpy' }].map((m) => encodeLocalModelAssessmentKey(m)).join(',');
    renderPanel({ report: spreadReport }, `/models/performance/tuning?benchModels=${picks}`);
    const table = screen.getByRole('table', { name: 'Side-by-side benchmark results' });
    const steady = within(table).getByText('steady').closest('tr');
    expect(steady).toHaveTextContent('51± 1.2 · n=5');
    expect(steady).toHaveTextContent('Benchmark · 5 runs');
    expect(steady).not.toHaveTextContent('noisy');
    const jumpy = within(table).getByText('jumpy').closest('tr');
    // The median, not the outlier-inflated mean, is what the cell compares.
    expect(jumpy).toHaveTextContent('40± 50 · n=3 · noisy (71% CV)');
    expect(jumpy).toHaveTextContent('older prompt');
    expect(steady.querySelectorAll('td')[1]).toHaveClass('text-emerald-400');
  });

  it('restores a shared selection and tabulates the backend-defaults readings side by side', async () => {
    const { encodeLocalModelAssessmentKey } = await import('../../lib/localModelAssessmentKey');
    const picks = [{ backend: 'ollama', modelId: 'example-mlx' }, { backend: 'mtplx', modelId: 'example-mtp' }, { backend: 'lmstudio', modelId: 'never-measured' }]
      .map((m) => encodeLocalModelAssessmentKey(m)).join(',');
    renderPanel({}, `/models/performance/tuning?benchModels=${picks}`);
    const table = screen.getByRole('table', { name: 'Side-by-side benchmark results' });
    const mlx = within(table).getByText('example-mlx').closest('tr');
    // The tuned 99 tok/s record is not the backend-defaults reading the benchmark writes.
    expect(mlx).toHaveTextContent('48.2');
    expect(mlx).toHaveTextContent('9.5 GB');
    expect(mlx).toHaveTextContent('Benchmark');
    const mtp = within(table).getByText('example-mtp').closest('tr');
    expect(mtp).toHaveTextContent('~71.5');
    expect(mtp).toHaveTextContent('Context sweep');
    expect(mtp).toHaveTextContent('stale');
    // Best per column: higher decode/prefill wins, lower first-token time wins.
    expect(within(mtp).getByText('~71.5')).toHaveClass('text-emerald-400');
    expect(within(mlx).getByText('910')).toHaveClass('text-emerald-400');
    expect(within(mtp).getByText('380 ms')).toHaveClass('text-emerald-400');
    const never = within(table).getByText('never-measured').closest('tr');
    expect(within(never).getAllByText('Not measured')).toHaveLength(3);
  });

  it('stays unavailable while another measurement holds the machine', () => {
    renderPanel({ disabled: true }, '/models/performance/tuning');
    expect(screen.getByRole('button', { name: /Benchmark .*selected/ })).toBeDisabled();
  });
});
