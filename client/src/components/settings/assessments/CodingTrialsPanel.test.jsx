import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { beforeEach, expect, it, vi } from 'vitest';
import CodingTrialsPanel, { groupTrialAttempts } from './CodingTrialsPanel.jsx';
import { cancelCodingTrials, getCodingTrials, startCodingTrials } from '../../../services/apiLocalLlm.js';

const { listeners } = vi.hoisted(() => ({ listeners: new Map() }));
vi.mock('../../../services/socket', () => ({
  default: { on: (event, callback) => listeners.set(event, callback), off: (event) => listeners.delete(event) },
}));
vi.mock('../../../services/apiLocalLlm.js', () => ({
  getCodingTrials: vi.fn(), startCodingTrials: vi.fn(), cancelCodingTrials: vi.fn(),
}));

const candidates = [
  { id: 'llama', model: 'example-a', harness: 'opencode', runtime: 'llama', effort: 'low' },
  { id: 'claude-ollama', model: 'example-b', harness: 'claude', runtime: 'ollama', effort: null },
];
const fixtures = [
  { id: 'cart-totals', label: 'Cart totals', prompt: 'Repair the cart totals.' },
  { id: 'event-router', label: 'Event router', prompt: 'Repair the router.' },
];
const active = {
  id: 'example-run', startedAt: '2026-01-01T00:00:00.000Z', status: 'running', suiteVersion: 1, timeoutMs: 300000,
  current: { candidateId: 'llama', fixtureId: 'cart-totals', phase: 'verifying' },
  candidates: candidates.map((candidate) => ({ ...candidate, passed: 0, total: 2, elapsedMs: 0, fixtures: [] })),
};

beforeEach(() => {
  listeners.clear();
  getCodingTrials.mockReset().mockResolvedValue({ candidates, fixtures, timeoutMs: 300000, suiteVersion: 1, active: null, runs: [] });
});

it('starts two presets in selection order, shows live grading, and cancels the exact run', async () => {
  startCodingTrials.mockResolvedValue({ ...active, current: null });
  cancelCodingTrials.mockResolvedValue({ ...active, status: 'cancelling' });
  const user = userEvent.setup();
  render(<MemoryRouter><CodingTrialsPanel /></MemoryRouter>);
  const options = await screen.findAllByRole('checkbox');
  const start = screen.getByRole('button', { name: 'Run coding trials' });
  await user.click(options[1]);
  expect(start).toBeDisabled();
  await user.click(options[0]);
  await user.click(start);
  expect(startCodingTrials).toHaveBeenCalledWith(['claude-ollama', 'llama'], { silent: true }, 1);

  await act(() => listeners.get('localLlm:coding-trials:changed')(active));
  expect(screen.getByRole('status')).toHaveTextContent('Verifying patch');
  await user.click(screen.getByRole('button', { name: 'Cancel run' }));
  expect(cancelCodingTrials).toHaveBeenCalledWith('example-run', { silent: true });
  expect(screen.getByRole('status')).toHaveTextContent('Cancelling');
});

it('shows persisted pass scores, effective harness and unobserved warm or cold state', async () => {
  const finished = {
    ...active, status: 'complete', current: null,
    candidates: [
      { ...active.candidates[0], passed: 1, elapsedMs: 1200, fixtures: [{ ...fixtures[0], verdict: 'pass', elapsedMs: 1200, warmStatus: 'not observed' }] },
      active.candidates[1],
    ],
  };
  getCodingTrials.mockResolvedValueOnce({ candidates, fixtures, timeoutMs: 300000, suiteVersion: 1, active: null, runs: [finished] });
  render(<MemoryRouter><CodingTrialsPanel /></MemoryRouter>);
  expect(await screen.findByText(/1 \/ 2 passed/)).toBeInTheDocument();
  expect(screen.getAllByText(/OpenCode · low effort/)).toHaveLength(2);
  expect(screen.getByText(/Warm\/cold not observed/)).toBeInTheDocument();
});

it('retains a terminal save error when history reloads without that run', async () => {
  render(<MemoryRouter><CodingTrialsPanel /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Run coding trials' });
  await act(async () => listeners.get('localLlm:coding-trials:changed')({
    ...active,
    status: 'failed',
    current: null,
    errorCode: 'CODING_TRIAL_SAVE_FAILED',
    error: 'The coding trial could not save its results.',
  }));
  expect(getCodingTrials).toHaveBeenCalledTimes(2);
  expect(screen.getByText('The coding trial could not save its results.')).toBeInTheDocument();
});

it('runs the picked number of passes and reports each fixture as a pass rate', async () => {
  getCodingTrials.mockResolvedValue({
    candidates, fixtures, timeoutMs: 300000, suiteVersion: 1, active: null, passOptions: [1, 3, 5],
    runs: [{
      ...active, id: 'repeated', status: 'complete', current: null, passes: 3,
      candidates: [{
        ...active.candidates[0], passed: 4, total: 6, elapsedMs: 9000,
        fixtures: [
          { ...fixtures[0], pass: 1, verdict: 'pass', elapsedMs: 1000, warmStatus: 'not observed' },
          { ...fixtures[1], pass: 1, verdict: 'wrong_patch', elapsedMs: 2000, warmStatus: 'not observed' },
          { ...fixtures[0], pass: 2, verdict: 'pass', elapsedMs: 3000, warmStatus: 'not observed' },
          { ...fixtures[1], pass: 2, verdict: 'pass', elapsedMs: 1000, warmStatus: 'not observed' },
          { ...fixtures[0], pass: 3, verdict: 'pass', elapsedMs: 1000, warmStatus: 'not observed' },
          { ...fixtures[1], pass: 3, verdict: 'timeout', elapsedMs: 1000, warmStatus: 'not observed' },
        ],
      }, active.candidates[1]],
    }],
  });
  startCodingTrials.mockResolvedValue({ ...active, current: null, passes: 5 });
  const user = userEvent.setup();
  render(<MemoryRouter><CodingTrialsPanel /></MemoryRouter>);
  const options = await screen.findAllByRole('checkbox');
  expect(screen.getByText(/3 passes/)).toBeInTheDocument();
  expect(screen.getByText('4 / 6 passed')).toBeInTheDocument();
  expect(screen.getByText('(67%)')).toBeInTheDocument();
  expect(screen.getByText('Cart totals · 3/3 passed')).toBeInTheDocument();
  expect(screen.getByText('Event router · 1/3 passed')).toBeInTheDocument();
  expect(screen.getByText('Checks failed · Pass · Timed out')).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText('Passes'), '5');
  await user.click(options[0]);
  await user.click(options[1]);
  await user.click(screen.getByRole('button', { name: 'Run coding trials' }));
  expect(startCodingTrials).toHaveBeenCalledWith(['llama', 'claude-ollama'], { silent: true }, 5);
});

it('groups attempts by fixture with the median attempt time', () => {
  expect(groupTrialAttempts([
    { id: 'a', label: 'A', verdict: 'pass', elapsedMs: 10 },
    { id: 'a', label: 'A', verdict: 'no_edit', elapsedMs: 30 },
    { id: 'a', label: 'A', verdict: 'pass', elapsedMs: 20 },
  ])).toEqual([expect.objectContaining({ id: 'a', passed: 2, medianMs: 20 })]);
});
