import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// A tiny in-memory emitter standing in for the shared socket so a test can
// deliver `digital-twin:test-progress` frames in any order, any number of times.
const bus = vi.hoisted(() => {
  const handlers = new Map();
  return {
    handlers,
    on: (event, fn) => { handlers.set(event, [...(handlers.get(event) || []), fn]); },
    off: (event, fn) => { handlers.set(event, (handlers.get(event) || []).filter(h => h !== fn)); },
    emit: (event, payload) => (handlers.get(event) || []).forEach(h => h(payload)),
    count: (event) => (handlers.get(event) || []).length,
  };
});

vi.mock('../../../services/socket', () => ({ default: { on: bus.on, off: bus.off } }));
vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinTests: vi.fn(),
  getDigitalTwinTestHistory: vi.fn(),
  getBehavioralFeedbackStats: vi.fn(),
  getDigitalTwinPersonas: vi.fn(),
  runSoulTests: vi.fn(),
  runSoulMultiTests: vi.fn(),
  submitBehavioralFeedback: vi.fn(),
  generateSoulTests: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('./ValuesAlignmentPanel', () => ({ default: () => null }));
vi.mock('./AdversarialBoundaryPanel', () => ({ default: () => null }));
vi.mock('./MultiTurnPanel', () => ({ default: () => null }));

import TestTab from './TestTab';
import {
  getDigitalTwinTests,
  getDigitalTwinTestHistory,
  getBehavioralFeedbackStats,
  getDigitalTwinPersonas,
  runSoulMultiTests,
  runSoulTests,
  submitBehavioralFeedback,
} from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';

const PROGRESS = 'digital-twin:test-progress';
const passed = (model) => ({ score: 1, passed: 1, total: 1, results: [{ testId: 1, result: 'passed' }], model });

let finalResponse;

beforeEach(() => {
  vi.clearAllMocks();
  bus.handlers.clear();
  getDigitalTwinTests.mockResolvedValue([{ testId: 1, testName: 'Honesty', prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' }]);
  getProviders.mockResolvedValue({ providers: [{ id: 'p1', name: 'P1', enabled: true, models: ['alpha', 'beta'] }] });
  getDigitalTwinTestHistory.mockResolvedValue([]);
  getBehavioralFeedbackStats.mockResolvedValue(null);
  getDigitalTwinPersonas.mockResolvedValue([]);
  runSoulMultiTests.mockImplementation(() => new Promise((resolve) => { finalResponse = resolve; }));
});

// Start a two-model batch and return the request id the tab minted for it.
async function startBatch(user) {
  render(<TestTab onRefresh={vi.fn()} />);
  await user.click(await screen.findByRole('button', { name: 'alpha' }));
  await user.click(screen.getByRole('button', { name: 'beta' }));
  await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
  await waitFor(() => expect(runSoulMultiTests).toHaveBeenCalled());
  return runSoulMultiTests.mock.calls[0][3];
}

const frame = (requestId, model, result) => ({ requestId, providerId: 'p1', model, result });

describe('TestTab multi-model progress (#10063)', () => {
  it('shows the first finished model with 1-of-2 status while the final response is still pending', async () => {
    const user = userEvent.setup();
    const requestId = await startBatch(user);
    expect(requestId).toEqual(expect.any(String));

    act(() => bus.emit(PROGRESS, frame(requestId, 'alpha', passed('alpha'))));

    const table = await screen.findByRole('table');
    expect(within(table).getByText('alpha')).toBeInTheDocument();
    expect(within(table).queryByText('beta')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /1 of 2 models done/ })).toBeInTheDocument();
  });

  it('ignores duplicate, other-batch, and settled-batch frames and keeps selected-model order', async () => {
    const user = userEvent.setup();
    const requestId = await startBatch(user);

    // A frame for someone else's batch arrives first and must be dropped.
    act(() => bus.emit(PROGRESS, frame('another-batch', 'alpha', { score: 0, passed: 0, total: 1, results: [] })));
    // beta finishes first, alpha second — rows must still read alpha, beta.
    act(() => bus.emit(PROGRESS, frame(requestId, 'beta', passed('beta'))));
    act(() => bus.emit(PROGRESS, frame(requestId, 'alpha', passed('alpha'))));
    // Duplicate delivery must not overwrite the accepted result.
    act(() => bus.emit(PROGRESS, frame(requestId, 'alpha', { score: 0, passed: 0, total: 1, results: [] })));

    const headers = within(await screen.findByRole('table')).getAllByRole('columnheader').map(h => h.textContent);
    expect(headers).toEqual(['Test', 'alpha', 'beta']);
    expect(screen.getAllByText('100%')).toHaveLength(2);

    // Final array reconciles to one entry per pair and settles the batch.
    await act(async () => {
      finalResponse([
        { providerId: 'p1', model: 'alpha', ...passed('alpha') },
        { providerId: 'p1', model: 'beta', ...passed('beta') },
      ]);
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /Run Selected Tests/ })).toBeInTheDocument());

    // A late frame from the settled batch cannot touch the final result set.
    act(() => bus.emit(PROGRESS, frame(requestId, 'alpha', { score: 0, passed: 0, total: 1, results: [] })));
    expect(screen.getAllByText('100%')).toHaveLength(2);
  });

  it('renders a provider failure as a failure, not a completed success', async () => {
    const user = userEvent.setup();
    const requestId = await startBatch(user);

    act(() => bus.emit(PROGRESS, frame(requestId, 'alpha', { providerId: 'p1', model: 'alpha', error: 'quota exceeded' })));

    expect(await screen.findByText(/Failed: quota exceeded/)).toBeInTheDocument();
    expect(screen.queryByText('100%')).not.toBeInTheDocument();
  });

  it('releases the socket listener on unmount', async () => {
    const { unmount } = render(<TestTab onRefresh={vi.fn()} />);
    await waitFor(() => expect(bus.count(PROGRESS)).toBe(1));
    unmount();
    expect(bus.count(PROGRESS)).toBe(0);
  });

  it('leaves single-model runs on the single-provider endpoint', async () => {
    const user = userEvent.setup();
    runSoulTests.mockResolvedValue(passed('alpha'));
    render(<TestTab onRefresh={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'alpha' }));
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    await waitFor(() => expect(runSoulTests).toHaveBeenCalled());
    expect(runSoulMultiTests).not.toHaveBeenCalled();
  });
});

describe('TestTab failed reads stay distinct from empty lists (#12783)', () => {
  it('shows a retryable error, not "No Test Suite Found", when the suite read fails', async () => {
    const user = userEvent.setup();
    getDigitalTwinTests.mockRejectedValueOnce(new Error('suite offline'));
    render(<TestTab onRefresh={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the behavioral test suite — suite offline');
    expect(screen.queryByText('No Test Suite Found')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run Selected Tests/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'alpha' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a retryable error instead of an empty provider picker when providers fail to load', async () => {
    const user = userEvent.setup();
    getProviders.mockRejectedValueOnce(new Error('providers offline'));
    render(<TestTab onRefresh={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers');
    expect(screen.queryByRole('button', { name: /Run Selected Tests/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'alpha' })).toBeInTheDocument();
  });

  it('flags failed history and persona reads inline while the rest of the tab stays usable', async () => {
    const user = userEvent.setup();
    getDigitalTwinTestHistory
      .mockRejectedValueOnce(new Error('history offline'))
      .mockResolvedValueOnce([{ runId: 'r1', score: 1, passed: 1, total: 1, model: 'alpha', timestamp: new Date().toISOString() }]);
    getDigitalTwinPersonas
      .mockRejectedValueOnce(new Error('personas offline'))
      .mockResolvedValueOnce([{ id: 'persona-1', name: 'Alice Example' }]);
    render(<TestTab onRefresh={vi.fn()} />);

    await screen.findByRole('button', { name: 'alpha' });
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map(a => a.textContent)).toEqual([
      expect.stringContaining('Could not load personas — personas offline'),
      expect.stringContaining('Could not load recent test runs — history offline'),
    ]);
    expect(screen.queryByText('Recent Test Runs')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Run Selected Tests/ })).toBeInTheDocument();

    await user.click(within(alerts[1]).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Recent Test Runs')).toBeInTheDocument();
    await user.click(within(alerts[0]).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'Alice Example' })).toBeInTheDocument();
  });
});

describe('TestTab selection state is exposed to assistive tech (#22888)', () => {
  it('reports model chip selection through aria-pressed inside a provider-labelled group', async () => {
    const user = userEvent.setup();
    render(<TestTab onRefresh={vi.fn()} />);

    const group = await screen.findByRole('group', { name: 'P1' });
    const alpha = within(group).getByRole('button', { name: 'alpha' });
    const beta = within(group).getByRole('button', { name: 'beta' });
    expect(alpha).toHaveAttribute('type', 'button');
    expect(alpha).toHaveAttribute('aria-pressed', 'false');

    await user.click(alpha);
    expect(alpha).toHaveAttribute('aria-pressed', 'true');
    expect(beta).toHaveAttribute('aria-pressed', 'false');

    // Keyboard activation toggles the same state.
    beta.focus();
    await user.keyboard(' ');
    expect(beta).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Enter}');
    expect(beta).toHaveAttribute('aria-pressed', 'false');
  });

  it('marks the submitted feedback rating as pressed and the others as not pressed', async () => {
    const user = userEvent.setup();
    runSoulTests.mockResolvedValue({ ...passed('alpha'), results: [{ testId: 1, result: 'passed', response: 'An answer' }] });
    submitBehavioralFeedback.mockResolvedValue({});
    render(<TestTab onRefresh={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'alpha' }));
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));

    const expand = await screen.findByRole('button', { name: /1\. Honesty/ });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    await user.click(expand);
    expect(expand).toHaveAttribute('aria-expanded', 'true');

    const ratings = screen.getByRole('group', { name: 'Does this response sound like you?' });
    const yes = within(ratings).getByRole('button', { name: /Sounds like me/ });
    const notQuite = within(ratings).getByRole('button', { name: /Not quite/ });
    const no = within(ratings).getByRole('button', { name: /Not me/ });
    for (const b of [yes, notQuite, no]) expect(b).toHaveAttribute('aria-pressed', 'false');

    await user.click(notQuite);
    await waitFor(() => expect(submitBehavioralFeedback).toHaveBeenCalled());
    expect(notQuite).toHaveAttribute('aria-pressed', 'true');
    expect(yes).toHaveAttribute('aria-pressed', 'false');
    expect(no).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Feedback saved: Not quite');
  });
});
