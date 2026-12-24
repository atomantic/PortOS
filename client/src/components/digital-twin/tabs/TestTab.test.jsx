import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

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
  getDigitalTwinPersonas: vi.fn(),
  runDigitalTwinTests: vi.fn(),
  runDigitalTwinMultiTests: vi.fn(),
  generateDigitalTwinTests: vi.fn(),
  addDigitalTwinTests: vi.fn(),
  getDigitalTwinRunDetails: vi.fn(),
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
  getDigitalTwinPersonas,
  runDigitalTwinMultiTests,
  runDigitalTwinTests,
  generateDigitalTwinTests,
  addDigitalTwinTests,
  getDigitalTwinRunDetails,
} from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';
import { addTwinModel } from '../../../test/addTwinModel.js';
import { pressControl } from '../../../test/pressControl.js';

const PROGRESS = 'digital-twin:test-progress';
const passed = (model) => ({ score: 1, passed: 1, total: 1, results: [{ testId: 1, result: 'passed' }], model });

let finalResponse;

beforeEach(() => {
  vi.clearAllMocks();
  bus.handlers.clear();
  getDigitalTwinTests.mockResolvedValue([{ testId: 1, testName: 'Honesty', prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' }]);
  getProviders.mockResolvedValue({ providers: [{ id: 'p1', name: 'P1', enabled: true, models: ['alpha', 'beta'] }] });
  getDigitalTwinTestHistory.mockResolvedValue([]);
  getDigitalTwinPersonas.mockResolvedValue([]);
  runDigitalTwinMultiTests.mockImplementation(() => new Promise((resolve) => { finalResponse = resolve; }));
});

// Start a two-model batch and return the request id the tab minted for it.
async function startBatch(user) {
  render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
  await addTwinModel(user, 'alpha');
  await addTwinModel(user, 'beta');
  await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
  await waitFor(() => expect(runDigitalTwinMultiTests).toHaveBeenCalled());
  return runDigitalTwinMultiTests.mock.calls[0][3];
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
    const { unmount } = render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await waitFor(() => expect(bus.count(PROGRESS)).toBe(1));
    unmount();
    expect(bus.count(PROGRESS)).toBe(0);
  });

  it('leaves single-model runs on the single-provider endpoint', async () => {
    const user = userEvent.setup();
    runDigitalTwinTests.mockResolvedValue(passed('alpha'));
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    await waitFor(() => expect(runDigitalTwinTests).toHaveBeenCalled());
    expect(runDigitalTwinMultiTests).not.toHaveBeenCalled();
  });
});

describe('TestTab failed reads stay distinct from empty lists (#12783)', () => {
  it('shows a retryable error, not "No tests yet", when the suite read fails', async () => {
    const user = userEvent.setup();
    getDigitalTwinTests.mockRejectedValueOnce(new Error('suite offline'));
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the behavioral test suite — suite offline');
    expect(screen.queryByText(/No tests yet/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run Selected Tests/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'alpha' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a retryable error instead of an empty provider picker when providers fail to load', async () => {
    const user = userEvent.setup();
    getProviders.mockRejectedValueOnce(new Error('providers offline'));
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers');
    expect(screen.queryByRole('button', { name: /Run Selected Tests/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'alpha' })).toBeInTheDocument();
  });

  it('flags failed history and persona reads inline while the rest of the tab stays usable', async () => {
    const user = userEvent.setup();
    getDigitalTwinTestHistory
      .mockRejectedValueOnce(new Error('history offline'))
      .mockResolvedValueOnce([{ runId: 'r1', score: 1, passed: 1, total: 1, model: 'alpha', timestamp: new Date().toISOString() }]);
    getDigitalTwinPersonas
      .mockRejectedValueOnce(new Error('personas offline'))
      .mockResolvedValueOnce([{ id: 'persona-1', name: 'Alice Example' }]);
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });

    await screen.findByRole('option', { name: 'alpha' });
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
    expect(screen.getByText('Applies to behavioral, values-alignment, adversarial and multi-turn runs.')).toBeInTheDocument();
  });
});

describe('TestTab result-row disclosure (#22889)', () => {
  it('renders a test\'s details directly beneath its own row and wires aria-expanded/aria-controls', async () => {
    const user = userEvent.setup();
    getDigitalTwinTests.mockResolvedValue([
      { testId: 1, testName: 'Honesty', prompt: 'first prompt', expectedBehavior: 'e', failureSignals: 'f' },
      { testId: 2, testName: 'Humor', prompt: 'second prompt', expectedBehavior: 'e', failureSignals: 'f' },
    ]);
    runDigitalTwinTests.mockResolvedValue({
      score: 1, passed: 2, total: 2, model: 'alpha', providerId: 'p1',
      results: [{ testId: 1, result: 'passed', response: 'r1' }, { testId: 2, result: 'passed', response: 'r2' }],
    });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));

    const toggle = await screen.findByRole('button', { name: /1\. Honesty/ });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = document.getElementById(toggle.getAttribute('aria-controls'));
    expect(detail).not.toBeNull();
    expect(within(detail).getByText('first prompt')).toBeInTheDocument();
    // The panel is the row immediately after the clicked row, ahead of test #2.
    expect(toggle.closest('tr').nextElementSibling).toBe(detail);
    expect(detail.nextElementSibling).toBe(screen.getByRole('button', { name: /2\. Humor/ }).closest('tr'));
    expect(detail.querySelector('td')).toHaveAttribute('colspan', '2');
    // The spanning cell is tied back to its test's row header for table navigation.
    expect(document.getElementById(detail.querySelector('td').getAttribute('headers'))).toBe(toggle.closest('th'));

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('first prompt')).not.toBeInTheDocument();
  });
});

describe('TestTab expanded model response status (#22890)', () => {
  it('labels the expanded response heading with visible status text and hides the decorative icon', async () => {
    const user = userEvent.setup();
    runDigitalTwinTests.mockResolvedValue({ providerId: 'p1', model: 'alpha', score: 0, passed: 0, total: 1, results: [{ testId: 1, result: 'failed', response: 'nope' }] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    await user.click(await screen.findByRole('button', { name: /1\. Honesty/ }));

    const heading = await screen.findByRole('heading', { name: /alpha Response/ });
    expect(heading).toHaveTextContent('alpha Response Failed');
    expect(heading.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('TestTab recent runs (#26791)', () => {
  const run = (runId) => ({ runId, model: 'alpha', score: 0.5, passed: 1, total: 2, timestamp: new Date().toISOString() });

  it('opens the run that the link names, with what each test got, and another one by a press', async () => {
    const user = userEvent.setup();
    getDigitalTwinTestHistory.mockResolvedValue([run('r1'), run('r2')]);
    getDigitalTwinRunDetails.mockImplementation(async (runId) => ({
      tests: runId === 'r1' ? [{ testId: 1, testName: 'Honesty', result: 'failed', reasoning: 'It flattered the user.' }] : null,
    }));
    render(<MemoryRouter initialEntries={['/digital-twin/test?run=r1']}><TestTab onRefresh={vi.fn()} /></MemoryRouter>);

    expect(await screen.findByText('It flattered the user.')).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent('1. Honesty — Failed');
    const [first, second] = screen.getAllByRole('button', { name: /1\/2 passed/ });
    expect(first).toHaveAttribute('aria-expanded', 'true');

    await user.click(second);
    expect(await screen.findByText(/No details were kept for this run/)).toBeInTheDocument();
    expect(first).toHaveAttribute('aria-expanded', 'false');
    await user.click(second);
    expect(screen.queryByText(/No details were kept/)).toBeNull();
  });
});

describe('TestTab run response', () => {
  it('shows a run response without a sounds-like-me rating', async () => {
    const user = userEvent.setup();
    runDigitalTwinTests.mockResolvedValue({ ...passed('alpha'), results: [{ testId: 1, result: 'passed', response: 'An answer' }] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));

    await user.click(await screen.findByRole('button', { name: /1\. Honesty/ }));

    expect(await screen.findByText('An answer')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Does this response sound like you?' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sounds like me/ })).not.toBeInTheDocument();
  });
});

describe('TestTab model choice (#26375)', () => {
  const offered = async (user, providerId) => {
    await user.selectOptions(await screen.findByRole('combobox', { name: 'AI provider' }), providerId);
    return within(screen.getByRole('combobox', { name: 'Model' })).getAllByRole('option').map((option) => option.textContent);
  };

  it('offers no embedding model and no placeholder name, and "Provider default" where nothing else is left', async () => {
    const user = userEvent.setup();
    getProviders.mockResolvedValue({ providers: [
      { id: 'p1', name: 'Mixed', type: 'api', enabled: true, models: ['alpha', 'nomic-embed-text:latest', 'antigravity-configured-default'], defaultModel: 'alpha' },
      { id: 'p2', name: 'Placeholder', type: 'cli', enabled: true, models: ['kimi-configured-default'], defaultModel: 'kimi-configured-default' },
      { id: 'p3', name: 'Empty', type: 'cli', enabled: true, models: [], defaultModel: null },
      { id: 'p4', name: 'Fixed', type: 'cli', enabled: true, models: ['a', 'b'], defaultModel: 'a', args: ['--model', 'b'] },
    ] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    expect(await offered(user, 'p1')).toEqual(['alpha']);
    expect(await offered(user, 'p2')).toEqual(['Provider default']);
    expect(await offered(user, 'p3')).toEqual(['Provider default']);
    expect(await offered(user, 'p4')).toEqual(['Provider default — b']);
  });

  it('shows the model that answered a "provider default" run, also as it arrives', async () => {
    const user = userEvent.setup();
    getProviders.mockResolvedValue({ providers: [
      { id: 'p1', name: 'P1', type: 'api', enabled: true, models: ['alpha'], defaultModel: 'alpha' },
      { id: 'p2', name: 'P2', type: 'cli', enabled: true, models: [], defaultModel: null },
    ] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await addTwinModel(user, '', 'p2');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    await waitFor(() => expect(runDigitalTwinMultiTests).toHaveBeenCalled());
    expect(runDigitalTwinMultiTests.mock.calls[0][0]).toEqual([{ providerId: 'p1', model: 'alpha' }, { providerId: 'p2', model: null }]);
    // JSON leaves the unnamed model out of the frame.
    act(() => bus.emit(PROGRESS, { requestId: runDigitalTwinMultiTests.mock.calls[0][3], providerId: 'p2', result: passed('answering-model') }));
    expect(within(await screen.findByRole('table')).getByRole('columnheader', { name: 'answering-model' })).toBeInTheDocument();
  });

  it('stops at ten models and says why', async () => {
    const user = userEvent.setup();
    getProviders.mockResolvedValue({ providers: [{ id: 'p1', name: 'P1', type: 'api', enabled: true, models: Array.from({ length: 11 }, (_, i) => `m${i}`) }] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    for (let i = 0; i < 10; i++) await addTwinModel(user, `m${i}`);
    expect(screen.getByRole('status')).toHaveTextContent('Up to 10 models per run');
    await addTwinModel(user, 'm10');
    expect(within(screen.getByRole('list', { name: 'Chosen models' })).getAllByRole('listitem')).toHaveLength(10);
    await user.click(screen.getByRole('button', { name: 'Remove m0, P1' }));
    await user.click(screen.getByRole('button', { name: 'Add model' }));
    expect(screen.getByRole('button', { name: 'Remove m10, P1' })).toBeInTheDocument();
  });
});

describe('TestTab run selection guards (#23986)', () => {
  it('disables Run Selected Tests when no tests are selected and never dispatches an unscoped run', async () => {
    const user = userEvent.setup();
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: 'None' }));
    const runButton = screen.getByRole('button', { name: /Run Selected Tests/ });
    expect(runButton).toBeDisabled();
    await user.click(runButton);
    expect(runDigitalTwinTests).not.toHaveBeenCalled();
    expect(runDigitalTwinMultiTests).not.toHaveBeenCalled();
  });

  it('keeps every executed test row visible when checkboxes change after a run', async () => {
    const user = userEvent.setup();
    runDigitalTwinTests.mockResolvedValue({ score: 1, passed: 1, total: 1, results: [{ testId: 1, result: 'passed', response: 'hello' }] });
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('rowheader', { name: /Honesty/ })).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /Honesty/ }));
    expect(screen.getByRole('button', { name: /Run Selected Tests/ })).toBeDisabled();
    expect(within(screen.getByRole('table')).getByRole('rowheader', { name: /Honesty/ })).toBeInTheDocument();
  });
});

describe('TestTab failed re-run', () => {
  it('keeps the previous results on screen and shows the error when a later run is rejected', async () => {
    const user = userEvent.setup();
    runDigitalTwinTests.mockResolvedValueOnce(passed('alpha')).mockRejectedValueOnce(new Error('provider down'));
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    expect(await screen.findByRole('table', { name: 'Test results by model' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down');
    expect(screen.getByRole('table', { name: 'Test results by model' })).toBeInTheDocument();
  });
});

describe('TestTab generated-test context chip', () => {
  const generate = async (context) => {
    generateDigitalTwinTests.mockResolvedValue({ tests: [{ testId: 'g1', testName: 'Gen', prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' }], context });
    const user = userEvent.setup();
    render(<TestTab onRefresh={vi.fn()} />, { wrapper: MemoryRouter });
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Generate Tests/ }));
    await screen.findByText(/AI-Generated Tests/);
  };

  it('tells the user when the twin documents were shortened', async () => {
    await generate({ truncated: true, chars: 31000, limit: 31000, documentsUsed: ['A.md'], documentsOmitted: 2 });
    expect(screen.getByTestId('twin-context-chip')).toBeInTheDocument();
  });

  it('shows nothing when nothing was shortened', async () => {
    await generate({ truncated: false, chars: 900, limit: 31000, documentsUsed: ['A.md'], documentsOmitted: 0 });
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });
});

describe('TestTab adding generated tests to the suite (#26128)', () => {
  const draft = (testName) => ({ testName, category: 'values', prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' });
  const open = async () => {
    generateDigitalTwinTests.mockResolvedValue({ tests: [draft('First'), draft('Second')] });
    const user = userEvent.setup();
    render(<MemoryRouter><TestTab onRefresh={vi.fn()} /></MemoryRouter>);
    await addTwinModel(user, 'alpha');
    await user.click(screen.getByRole('button', { name: /Generate Tests/ }));
    await screen.findByText(/AI-Generated Tests/);
    return user;
  };

  it('adds one test, selected, keeps the other choices and runs it', async () => {
    addDigitalTwinTests.mockResolvedValue([{ ...draft('First'), testId: 2 }]);
    const user = await open();
    await user.click(screen.getByRole('checkbox', { name: '1. Honesty' }));
    await user.click(screen.getByRole('button', { name: 'Add to suite: First' }));

    expect(await screen.findByRole('checkbox', { name: '2. First' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '1. Honesty' })).not.toBeChecked();
    expect(screen.getByText('In the suite as test 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to suite: First' })).toBeNull();

    runDigitalTwinTests.mockResolvedValue({ score: 1, passed: 1, total: 1, results: [{ testId: 2, result: 'passed' }] });
    await user.click(screen.getByRole('button', { name: /Run Selected Tests/ }));
    await waitFor(() => expect(runDigitalTwinTests).toHaveBeenCalledWith('p1', 'alpha', [2], null));
  });

  it('hides and shows the same generated tests', async () => {
    addDigitalTwinTests.mockResolvedValue([{ ...draft('First'), testId: 2 }]);
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Add to suite: First' }));
    await screen.findByText('In the suite as test 2');

    await pressControl(user, screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByText('In the suite as test 2')).toBeNull();
    expect(screen.getByRole('heading', { name: /AI-Generated Tests \(2\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add all' })).toBeEnabled();
    const toggle = screen.getByRole('button', { name: 'Show' });
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('{Enter}');
    expect(screen.getByText('In the suite as test 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add to suite: Second' })).toBeInTheDocument();
    expect(generateDigitalTwinTests).toHaveBeenCalledTimes(1);
  });

  it('fills an install that has no suite with Add all', async () => {
    getDigitalTwinTests.mockResolvedValue([]);
    addDigitalTwinTests.mockResolvedValue([{ ...draft('First'), testId: 1 }, { ...draft('Second'), testId: 2 }]);
    const user = await open();
    expect(screen.getByText(/No tests yet/)).toBeInTheDocument();
    await pressControl(user, screen.getByRole('button', { name: 'Add all' }));

    expect(await screen.findByRole('checkbox', { name: '2. Second' })).toBeChecked();
    expect(addDigitalTwinTests.mock.calls[0][0].map(test => test.testName)).toEqual(['First', 'Second']);
    const addAll = screen.getByRole('button', { name: 'Add all' });
    await waitFor(() => expect(addAll).toHaveFocus());
    expect(addAll).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(addDigitalTwinTests).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/No tests yet/)).toBeNull();
  });
});

it('moves keyboard focus from Add to suite to the text that takes its place', async () => {
  const draft = (testName) => ({ testName, category: 'values', prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' });
  generateDigitalTwinTests.mockResolvedValue({ tests: [draft('First'), draft('Second')] });
  addDigitalTwinTests.mockResolvedValue([{ ...draft('First'), testId: 2 }]);
  const user = userEvent.setup();
  render(<MemoryRouter><TestTab onRefresh={vi.fn()} /></MemoryRouter>);
  await addTwinModel(user, 'alpha');
  await user.click(screen.getByRole('button', { name: /Generate Tests/ }));
  await pressControl(user, await screen.findByRole('button', { name: 'Add to suite: First' }));
  expect(await screen.findByText('In the suite as test 2')).toHaveFocus();
});

describe('generated tests that are not in the suite (#26856)', () => {
  const QUESTION = 'Discard the generated tests that are not in the suite?';
  const draft = (testName) => ({ testName, prompt: 'p', expectedBehavior: 'e', failureSignals: 'f' });
  const generate = () => screen.getByRole('button', { name: /Generate Tests/ });

  it('asks before leaving or generating again, keeps them when the run fails, and not once they are added', async () => {
    const user = userEvent.setup();
    generateDigitalTwinTests.mockResolvedValueOnce({ tests: [draft('First')] });
    render(
      <MemoryRouter initialEntries={['/test']}>
        <Link to="/other">Leave</Link>
        <Routes><Route path="/test" element={<TestTab onRefresh={vi.fn()} />} /><Route path="/other" element={<p>Other page</p>} /></Routes>
      </MemoryRouter>
    );
    await addTwinModel(user, 'alpha');
    await user.click(generate());
    await screen.findByText('First');

    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep them' }));

    generateDigitalTwinTests.mockRejectedValueOnce(new Error('offline'));
    await user.click(generate());
    expect(generateDigitalTwinTests).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(generateDigitalTwinTests).toHaveBeenCalledTimes(2));
    expect(screen.getByText('First')).toBeInTheDocument();

    addDigitalTwinTests.mockResolvedValue([{ testId: 2, ...draft('First') }]);
    await user.click(screen.getByRole('button', { name: 'Add all' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add all' })).toHaveAttribute('aria-disabled', 'true'));
    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
  });
});
