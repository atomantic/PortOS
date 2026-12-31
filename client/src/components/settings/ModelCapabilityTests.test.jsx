import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiLocalLlm.js', () => ({
  runModelCapabilityTest: vi.fn(),
  deleteModelCapabilityTest: vi.fn(),
  getModelCapabilityTestResult: vi.fn(async () => ({ output: '', transcript: '' })),
}));
vi.mock('../ui/Toast');
// The live agent transcript arrives on the shared `localLlm:progress` socket
// event; these tests replay frames through the registered handler.
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));

import {
  runModelCapabilityTest,
  deleteModelCapabilityTest,
  getModelCapabilityTestResult,
} from '../../services/apiLocalLlm.js';
import socket from '../../services/socket';
import ModelCapabilityTests from './ModelCapabilityTests.jsx';
import { recordStatuses } from '../../test/recordStatuses.js';

const TESTS = [
  { id: 'sandbox-repair', label: 'Sandbox repair', capabilities: ['tools'], prefers: ['code'], blurb: 'Fix a broken module in a sandbox.', driver: 'tui', kind: 'agent' },
  { id: 'image-analysis', label: 'Image analysis', capabilities: ['vision'], prefers: [], blurb: 'Describe a fixture image.', driver: 'chat', kind: 'vision' },
  { id: 'story-outline', label: 'Story outline', capabilities: ['chat'], prefers: ['reasoning'], blurb: 'Outline a hero journey.', driver: 'chat', kind: 'text' },
];
const FICTION_TEST = { id: 'fiction-scene', label: 'Fiction scene', capabilities: ['chat'], prefers: [], blurb: 'Write a constrained opening scene.', driver: 'chat', kind: 'text' };

const slot = (testId, over = {}) => ({ testId, state: 'applicable', missing: [], reason: null, result: null, ...over });

const model = (over = {}) => ({
  backend: 'ollama',
  runtimeLabel: 'Ollama',
  modelId: 'example-model:7b',
  capabilities: ['chat', 'tools', 'vision'],
  tests: TESTS.map((t) => slot(t.id)),
  verdict: null,
  ...over,
});

const report = (over = {}) => ({
  tests: TESTS,
  testIds: TESTS.map((t) => t.id),
  prompts: {
    'image-analysis': 'Describe everything you can see in this image.',
    'story-outline': 'Outline this as a hero journey in twelve beats.',
    'sandbox-repair': 'Fix cart-totals.mjs so the test passes.',
  },
  models: [model()],
  runtimes: [{ id: 'ollama', label: 'Ollama', endpointRuntime: false, error: null, agentDriver: { available: true, reason: null } }],
  counts: { models: 1, applicable: 3, passed: 0, failed: 0 },
  listErrors: [],
  readError: null,
  ...over,
});

const renderPanel = (props = {}) => render(
  <MemoryRouter initialEntries={['/models/performance']}>
    <ModelCapabilityTests report={report()} loading={false} onReload={vi.fn()} {...props} />
  </MemoryRouter>,
);

const fictionReport = (result) => report({
  tests: [...TESTS, FICTION_TEST],
  testIds: [...TESTS.map((t) => t.id), FICTION_TEST.id],
  prompts: { ...report().prompts, 'fiction-scene': 'Write a constrained opening scene.' },
  models: [model({ tests: [...TESTS.map((t) => slot(t.id)), slot('fiction-scene', { result })] })],
  counts: { models: 1, applicable: 4, passed: 0, failed: 0 },
});

/**
 * Replay a server progress frame through the handler the panel registered.
 * Wrapped in `act` because a socket frame drives a state update from outside
 * React's event system — the suite treats an unwrapped one as a hard failure.
 */
const emitFrame = async (frame) => {
  const handler = socket.on.mock.calls.find(([event]) => event === 'localLlm:progress')?.[1];
  await act(async () => { handler?.(frame); });
};

beforeEach(() => vi.clearAllMocks());

describe('the matrix', () => {
  it('lists every installed model with the badges it claims', () => {
    renderPanel();
    expect(screen.getByText('example-model:7b')).toBeInTheDocument();
    expect(screen.getByLabelText('Tool use')).toBeInTheDocument();
    expect(screen.getByLabelText('Vision')).toBeInTheDocument();
  });

  it('shows an unclaimed capability as a reason, never as a failure', () => {
    renderPanel({
      report: report({
        models: [model({
          capabilities: ['chat'],
          tests: [
            slot('sandbox-repair', { state: 'not-applicable', missing: ['tools'], reason: 'no tools badge' }),
            slot('image-analysis', { state: 'not-applicable', missing: ['vision'], reason: 'no vision badge' }),
            slot('story-outline'),
          ],
        })],
      }),
    });
    expect(screen.getByText('no tools badge')).toBeInTheDocument();
    expect(screen.getByText('no vision badge')).toBeInTheDocument();
    // A skipped test is not a red verdict and offers no run.
    expect(screen.queryByText('failed')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /not run/i })).toHaveLength(1);
  });

  it('says a test cannot run here when PortOS has no driver for the runtime', () => {
    renderPanel({
      report: report({
        models: [model({ tests: [slot('sandbox-repair', { state: 'unavailable', reason: 'no OpenCode TUI provider is configured for LM Studio' }), slot('image-analysis'), slot('story-outline')] })],
      }),
    });
    expect(screen.getByText(/can.t run here/)).toBeInTheDocument();
  });

  it('renders "capabilities not reported" rather than an empty badge row', () => {
    renderPanel({ report: report({ models: [model({ capabilities: null })] }) });
    expect(screen.getByText('capabilities not reported')).toBeInTheDocument();
  });

  it('summarises a recorded result in the cell', () => {
    renderPanel({
      report: report({
        models: [model({
          tests: [
            slot('sandbox-repair', { result: { verdict: 'passed', summary: 'fixed in 3 tool calls' } }),
            slot('image-analysis', { result: { verdict: 'failed', summary: '1 of 4 required' } }),
            slot('story-outline'),
          ],
        })],
      }),
    });
    expect(screen.getByText('fixed in 3 tool calls')).toBeInTheDocument();
    expect(screen.getByText('1 of 4 required')).toBeInTheDocument();
  });

  it('says so plainly when nothing is installed', () => {
    renderPanel({ report: report({ models: [], counts: { models: 0, applicable: 0, passed: 0, failed: 0 } }) });
    expect(screen.getByText(/no local models are installed/i)).toBeInTheDocument();
  });

  const coded = (modelId, result) => model({ modelId, tests: [slot('sandbox-repair', { result }), slot('image-analysis'), slot('story-outline')] });
  const passed = (toolCalls, elapsedMs) => ({ verdict: 'passed', summary: `fixed in ${toolCalls} tool calls`, elapsedMs, detail: { toolCalls } });
  const codingPicks = (...models) => {
    renderPanel({ report: report({ models }) });
    return within(screen.getByText('Best coding evidence').parentElement);
  };

  it('lists every model that passed the same test, the one that needed the least work first', () => {
    const card = codingPicks(
      coded('a-model:20b', passed(19, 30000)),
      coded('b-coder:30b', passed(10, 90000)),
      coded('c-model:12b', passed(10, 60000)),
      coded('d-model:8b', passed(31, 9000)),
      coded('e-model:4b', { verdict: 'partial', summary: 'changed a test file', detail: { toolCalls: 2 } }),
    );
    expect(card.getByText('4 models passed')).toBeInTheDocument();
    expect(card.getAllByText(/^[a-e]-/).map((name) => name.textContent)).toEqual(['c-model:12b', 'b-coder:30b', 'a-model:20b']);
    expect(card.getByText('and 1 more in the table')).toBeInTheDocument();
  });

  it('names one model alone when no other reached its result', () => {
    const card = codingPicks(coded('a-model:20b', { verdict: 'partial', summary: 'changed a test file' }), coded('b-model:30b', passed(12, 1000)));
    expect(card.getByText('b-model:30b')).toBeInTheDocument();
    expect(card.queryByText('a-model:20b')).not.toBeInTheDocument();
    expect(card.queryByText(/models passed/)).not.toBeInTheDocument();
  });

  it('picks nothing when every checked model failed', () => {
    const card = codingPicks(coded('a-model:20b', { verdict: 'failed', summary: 'tests still fail' }));
    expect(card.getByText('No model has passed yet')).toBeInTheDocument();
  });

  it('shows four recommendation cards in an even grid and keeps each test description in its drawer', async () => {
    const user = userEvent.setup();
    renderPanel();

    const firstCard = screen.getByText('Best coding evidence').parentElement;
    expect(firstCard).toHaveClass('bg-port-card');
    expect(firstCard.parentElement).toHaveClass('sm:grid-cols-2', 'xl:grid-cols-4');
    expect(firstCard.parentElement.children).toHaveLength(4);
    expect(screen.queryByText('Fix a broken module in a sandbox.')).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /not run/i })[0]);
    expect(await screen.findByText('Fix a broken module in a sandbox.')).toBeInTheDocument();
  });
});

describe('the run gate', () => {
  it('names the exact prompt before anything is sent', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getAllByRole('button', { name: /not run/i })[1]);

    expect(await screen.findByText('Describe everything you can see in this image.')).toBeInTheDocument();
    // Nothing has been called yet — the gate is the consent step.
    expect(runModelCapabilityTest).not.toHaveBeenCalled();
  });

  it('warns that the claim is unverified on a runtime that reports no capabilities', async () => {
    const user = userEvent.setup();
    renderPanel({
      report: report({
        models: [model({ backend: 'llama', runtimeLabel: 'llama.cpp', capabilities: null, tests: TESTS.map((t) => slot(t.id, { state: 'unknown', reason: 'this runtime reports no capability list' })) })],
      }),
    });
    await user.click(screen.getAllByRole('button', { name: /not run/i })[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent(/lists model ids only/i);
  });

  it('runs only the model and test the gate named', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    runModelCapabilityTest.mockResolvedValue({ verdict: 'passed', summary: '4 of 4 required' });
    renderPanel({ onReload });

    await user.click(screen.getAllByRole('button', { name: /not run/i })[1]);
    await user.click(await screen.findByRole('button', { name: /run image analysis/i }));

    await waitFor(() => expect(runModelCapabilityTest).toHaveBeenCalledTimes(1));
    expect(runModelCapabilityTest.mock.calls[0][0]).toEqual({
      backend: 'ollama', modelId: 'example-model:7b', testId: 'image-analysis',
    });
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });
});

describe('the live run', () => {
  it('streams agent transcript lines as they arrive', async () => {
    const user = userEvent.setup();
    // Never resolves: the run stays in flight so the live view is what renders.
    runModelCapabilityTest.mockImplementation(() => new Promise(() => {}));
    renderPanel();

    await user.click(screen.getAllByRole('button', { name: /not run/i })[0]);
    await user.click(await screen.findByRole('button', { name: /run sandbox repair/i }));

    const target = { scope: 'capability-test', backend: 'ollama', modelId: 'example-model:7b', testId: 'sandbox-repair' };
    await emitFrame({ ...target, event: 'progress', message: 'Sandbox ready — 3 files copied.' });
    await emitFrame({ ...target, event: 'output', line: '● read cart-totals.mjs' });

    expect(await screen.findByText('Sandbox ready — 3 files copied.')).toBeInTheDocument();
    expect(await screen.findByText('● read cart-totals.mjs')).toBeInTheDocument();
  });

  it('announces each stage once and no transcript line', async () => {
    const user = userEvent.setup();
    let finish;
    runModelCapabilityTest.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderPanel();
    await user.click(screen.getAllByRole('button', { name: /not run/i })[0]);
    const run = await screen.findByRole('button', { name: /run sandbox repair/i });
    const said = recordStatuses();
    await user.click(run);

    const target = { scope: 'capability-test', backend: 'ollama', modelId: 'example-model:7b', testId: 'sandbox-repair' };
    await emitFrame({ ...target, event: 'progress', message: 'Sandbox ready — 3 files copied.' });
    await emitFrame({ ...target, event: 'output', line: '● read cart-totals.mjs' });
    await emitFrame({ ...target, event: 'progress', message: 'Agent finished — checking the sandbox on disk…' });
    await emitFrame({ ...target, event: 'complete', message: 'Sandbox repair: passed' });
    await act(async () => finish({ testId: 'sandbox-repair', verdict: 'passed', summary: '4 of 4' }));

    expect(said).toEqual(['Starting…', 'Sandbox ready — 3 files copied.', 'Agent finished — checking the sandbox on disk…']);
  });

  it('ignores frames for a pairing it is not running', async () => {
    const user = userEvent.setup();
    runModelCapabilityTest.mockImplementation(() => new Promise(() => {}));
    renderPanel();

    await user.click(screen.getAllByRole('button', { name: /not run/i })[0]);
    await user.click(await screen.findByRole('button', { name: /run sandbox repair/i }));

    await emitFrame({ scope: 'capability-test', backend: 'ollama', modelId: 'some-other-model', testId: 'sandbox-repair', event: 'output', line: 'from another run' });
    // A model pull streaming on the same socket event must not render here either.
    await emitFrame({ scope: 'model-pull', backend: 'ollama', modelId: 'example-model:7b', event: 'output', line: 'pulling a layer' });

    expect(screen.queryByText('from another run')).not.toBeInTheDocument();
    expect(screen.queryByText('pulling a layer')).not.toBeInTheDocument();
  });
});

describe('a recorded result', () => {
  const withResult = (result) => report({
    models: [model({ tests: [slot('sandbox-repair'), slot('image-analysis', { result }), slot('story-outline')] })],
  });

  const openResult = async (user) => {
    await user.click(screen.getByRole('button', { name: /2 of 4 required/i }));
  };

  const RESULT = {
    verdict: 'partial',
    summary: '2 of 4 required, 1 of 3 bonus',
    ranAt: '2026-08-22T09:00:00.000Z',
    elapsedMs: 4200,
    error: null,
    timings: null,
    detail: {
      verdict: 'partial',
      requiredHit: 2,
      requiredTotal: 4,
      bonusHit: 1,
      bonusTotal: 3,
      required: [
        { id: 'bicycle', label: 'Bicycle', any: ['bicycle', 'bike'], hit: true },
        { id: 'bench', label: 'Bench', any: ['bench'], hit: true },
        { id: 'lamp', label: 'Street lamp', any: ['lamp'], hit: false },
        { id: 'dog', label: 'Dog', any: ['dog'], hit: false },
      ],
      bonus: [
        { id: 'red-bicycle', label: 'Bicycle is red', any: ['red'], hit: true },
        { id: 'blue-bench', label: 'Bench is blue', any: ['blue'], hit: false },
        { id: 'sign-number', label: 'Reads the number 3', any: ['3'], hit: false },
      ],
    },
  };

  it('leads with what the model actually said, fetched for this pairing alone', async () => {
    const user = userEvent.setup();
    getModelCapabilityTestResult.mockResolvedValue({ output: 'A bicycle and a bench at night.', transcript: '' });
    renderPanel({ report: withResult(RESULT) });
    await openResult(user);

    expect(await screen.findByText('A bicycle and a bench at night.')).toBeInTheDocument();
    expect(getModelCapabilityTestResult).toHaveBeenCalledWith(
      'ollama', 'example-model:7b', 'image-analysis', { silent: true },
    );
  });

  it('says the model returned nothing only once the record has actually arrived', async () => {
    const user = userEvent.setup();
    getModelCapabilityTestResult.mockResolvedValue({ output: '', transcript: '' });
    renderPanel({ report: withResult(RESULT) });
    await openResult(user);
    // An empty string is a silent model; "not fetched yet" must not render as one.
    expect(await screen.findByText(/returned no text/i)).toBeInTheDocument();
  });

  it('separates required from bonus, and says bonus cannot fail a run', async () => {
    const user = userEvent.setup();
    renderPanel({ report: withResult(RESULT) });
    await openResult(user);
    await user.click(await screen.findByRole('tab', { name: /checks/i }));

    expect(screen.getByText(/2 of 4 — all needed to pass/i)).toBeInTheDocument();
    expect(screen.getByText(/1 of 3 — detail work, never fails a run/i)).toBeInTheDocument();
    // Two required hits plus one bonus hit — a bonus miss is styled as a muted
    // skip, never as the red X a required miss gets.
    expect(screen.getAllByLabelText('found')).toHaveLength(3);
    expect(screen.getAllByLabelText('not found')).toHaveLength(4);
  });

  it('requires confirmation to discard a result and refreshes after deletion', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    deleteModelCapabilityTest.mockResolvedValue({ success: true });
    renderPanel({ report: withResult(RESULT), onReload });

    await openResult(user);
    await user.click(await screen.findByRole('button', { name: /discard this result/i }));

    expect(screen.getByRole('group', { name: /discard the saved result and transcript/i })).toBeInTheDocument();
    expect(deleteModelCapabilityTest).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteModelCapabilityTest).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /discard this result/i }));
    await user.click(screen.getByRole('button', { name: 'Discard result' }));

    await waitFor(() => expect(deleteModelCapabilityTest).toHaveBeenCalledWith(
      'ollama', 'example-model:7b', 'image-analysis', { silent: true },
    ));
    await waitFor(() => expect(onReload).toHaveBeenCalled());
  });

  it('shows a mid-run error beside the score instead of replacing it', async () => {
    const user = userEvent.setup();
    getModelCapabilityTestResult.mockResolvedValue({ output: 'A bicycle and a bench at night.', transcript: '' });
    renderPanel({ report: withResult({ ...RESULT, error: 'Timed out after 300000ms' }) });
    await openResult(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('Timed out after 300000ms');
    expect(await screen.findByText('A bicycle and a bench at night.')).toBeInTheDocument();
  });

  it('shows the fiction scene structure checks and warns that they are not literary quality', async () => {
    const user = userEvent.setup();
    const result = {
      verdict: 'partial',
      summary: '4 of 5 story anchors, 2 of 3 scene signals, 3 of 3 minimum craft checks, 446 words',
      detail: {
        requiredHit: 4,
        requiredTotal: 5,
        wordCount: 446,
        paragraphCount: 8,
        hasDialogue: true,
        required: [{ id: 'marsh', label: 'Tidal-marsh setting', any: ['marsh'], hit: true }],
        bonus: [{ id: 'dialogue', label: 'Spoken line', any: ['said'], hit: true }],
        craft: { minimumWords: true, paragraphs: true, dialogue: true },
      },
    };
    renderPanel({ report: fictionReport(result) });
    await user.click(screen.getByRole('button', { name: /4 of 5 story anchors/i }));
    await user.click(await screen.findByRole('tab', { name: /checks/i }));

    expect(screen.getByText('446')).toBeInTheDocument();
    expect(screen.getByText(/not a literary-quality score/i)).toBeInTheDocument();
  });
});

describe('running everything that applies to one model', () => {
  it('reviews only runnable tests for the selected model and cancels without a call', async () => {
    const user = userEvent.setup();
    renderPanel({
      report: report({
        models: [model({
          tests: [
            slot('sandbox-repair', { state: 'not-applicable', reason: 'no tools badge' }),
            slot('image-analysis'),
            slot('story-outline', { state: 'unknown' }),
          ],
        })],
      }),
    });
    await user.click(screen.getByRole('button', { name: /^run 2$/i }));
    const gate = within(await screen.findByRole('dialog', { name: 'Review capability tests' }));
    expect(gate.getByText('example-model:7b')).toBeInTheDocument();
    expect(gate.getByText(/on Ollama/)).toBeInTheDocument();
    expect(gate.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
      .toEqual(['Image analysis', 'Story outline']);
    const vision = within(gate.getAllByRole('listitem')[0]);
    await user.click(vision.getByText('What PortOS will send'));
    expect(vision.getByText('Describe everything you can see in this image.')).toBeVisible();
    expect(gate.getByText(/does not report whether the model claims this capability/i)).toBeInTheDocument();
    expect(runModelCapabilityTest).not.toHaveBeenCalled();

    await user.click(gate.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(runModelCapabilityTest).not.toHaveBeenCalled();
  });

  it('runs the reviewed selection sequentially even if more tests become available', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    let finishFirst;
    runModelCapabilityTest
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementation(async ({ testId }) => ({ testId, verdict: 'passed', summary: 'ok' }));
    const initialReport = report({ models: [model({
      tests: [slot('sandbox-repair', { state: 'unavailable' }), slot('image-analysis'), slot('story-outline')],
    })] });
    const { rerender } = renderPanel({ report: initialReport, onReload });

    await user.click(screen.getByRole('button', { name: /^run 2$/i }));
    expect(await screen.findByRole('button', { name: 'Run 2 capability tests' })).toBeInTheDocument();
    rerender(
      <MemoryRouter initialEntries={['/models/performance']}>
        <ModelCapabilityTests report={report()} loading={false} onReload={onReload} />
      </MemoryRouter>,
    );
    expect(runModelCapabilityTest).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Run 2 capability tests' }));
    expect(await screen.findByText(/test 1 of 2/)).toBeInTheDocument();
    expect(runModelCapabilityTest).toHaveBeenCalledTimes(1);
    await act(async () => { finishFirst({ testId: 'image-analysis', verdict: 'passed', summary: 'ok' }); });

    expect(runModelCapabilityTest.mock.calls.map(([payload]) => payload)).toEqual([
      { backend: 'ollama', modelId: 'example-model:7b', testId: 'image-analysis' },
      { backend: 'ollama', modelId: 'example-model:7b', testId: 'story-outline' },
    ]);
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  });

  it('stops the whole queue when the runtime rejects a test', async () => {
    const user = userEvent.setup();
    runModelCapabilityTest.mockRejectedValueOnce(new Error('llama.cpp is not reachable'));
    renderPanel();

    await user.click(screen.getByRole('button', { name: /^run 3$/i }));
    await user.click(await screen.findByRole('button', { name: 'Run 3 capability tests' }));
    await screen.findByRole('button', { name: 'Run sandbox repair' });

    expect(runModelCapabilityTest).toHaveBeenCalledTimes(1);
  });

  it('aborts the active request and does not advance the batch after stopping', async () => {
    const user = userEvent.setup();
    let finishFirst;
    runModelCapabilityTest.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    renderPanel();

    await user.click(screen.getByRole('button', { name: /^run 3$/i }));
    await user.click(await screen.findByRole('button', { name: 'Run 3 capability tests' }));
    await user.click(await screen.findByRole('button', { name: 'Stop the remaining tests' }));
    expect(runModelCapabilityTest.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => { finishFirst({ testId: 'sandbox-repair', verdict: 'passed', summary: 'ok' }); });

    expect(runModelCapabilityTest).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('hides the control for a model no test applies to', () => {
    renderPanel({
      report: report({
        models: [model({
          capabilities: [],
          tests: TESTS.map((t) => slot(t.id, { state: 'not-applicable', reason: 'no badge' })),
        })],
      }),
    });
    expect(screen.queryByRole('button', { name: /^run \d/i })).not.toBeInTheDocument();
  });
});

describe('a runtime that could not be listed', () => {
  const withListError = (over) => report({
    listErrors: [{
      id: 'llama', label: 'llama.cpp', error: 'not reachable at http://127.0.0.1:5568/v1 (ECONNREFUSED)',
      offline: true, recovered: 2, manageUrl: '/models/llms', docsUrl: null, ...over,
    }],
  });

  it('says what is wrong and links to where it is fixed', () => {
    renderPanel({ report: withListError() });
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not list llama\.cpp models:.*ECONNREFUSED/);
    expect(screen.getByRole('link', { name: 'View runtimes' })).toHaveAttribute('href', '/models/llms-runtimes');
    expect(screen.queryByRole('link', { name: /start/i })).not.toBeInTheDocument();
  });

  it('says the models below came off disk, so they are real but unrunnable', () => {
    renderPanel({ report: withListError() });
    expect(screen.getByRole('alert')).toHaveTextContent(/Showing 2 cached models/);
  });

  it('falls back to the docs for a runtime PortOS cannot start', () => {
    renderPanel({
      report: withListError({
        id: 'vllm', label: 'vLLM', recovered: 0, manageUrl: null, docsUrl: 'https://docs.vllm.ai/',
      }),
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not list vLLM models/);
    expect(screen.getByRole('link', { name: /runtime documentation/i })).toHaveAttribute('href', 'https://docs.vllm.ai/');
  });

  it('marks an offline model as installed-but-not-running', () => {
    renderPanel({
      report: report({
        models: [model({ backend: 'llama', runtimeLabel: 'llama.cpp', offline: true })],
        listErrors: [],
      }),
    });
    expect(screen.getByText('not running')).toBeInTheDocument();
  });
});
