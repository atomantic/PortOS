import socket from '../services/socket';
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
const socketEvent = (event, payload = {}) => { for (const [name, handler] of socket.on.mock.calls) if (name === event) handler(payload); };
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { StrictMode } from 'react';
import { Link, MemoryRouter, useLocation } from '../lib/router/index.js';

vi.mock('../services/apiLocalLlm.js', () => ({
  getLocalLlmStatus: vi.fn(),
  getLocalRuntimeModels: vi.fn(),
  getLocalLlmCatalog: vi.fn(),
  getLoadedLlmModels: vi.fn(),
  streamLocalLlmTest: vi.fn(),
  compareLocalLlmModels: vi.fn(),
}));

vi.mock('../components/ui/Toast');

import LocalLlmPlayground from './LocalLlmPlayground';
import { recordStatuses } from '../test/recordStatuses.js';
import {
  getLoadedLlmModels,
  getLocalLlmCatalog,
  getLocalLlmStatus,
  getLocalRuntimeModels,
  streamLocalLlmTest,
  compareLocalLlmModels,
} from '../services/apiLocalLlm.js';

const renderPlayground = (entry = '/local-llm/playground?backend=ollama&model=command-r-plus%3A104b') => render(
  <MemoryRouter initialEntries={[entry]}>
    <LocalLlmPlayground />
  </MemoryRouter>,
);

const modelsToggle = () => screen.getByRole('button', { name: /Change models|Hide models/ });
// The narrow disclosure hides its panel with Tailwind's `hidden` class rather
// than unmounting it (the same panel is the permanent xl+ sidebar), so the
// collapsed state is read off the class — jsdom loads no stylesheet, so a
// visibility query would report it visible either way.
const modelsPanelCollapsed = () => document.getElementById('local-llm-models').className.includes('hidden');
const advancedToggle = () => screen.getByRole('button', { name: /Advanced options/ });

beforeEach(() => {
  vi.clearAllMocks();
  getLocalLlmStatus.mockReset().mockResolvedValue({
    backend: 'ollama',
    ollama: {
      models: [
        {
          id: 'command-r-plus:104b',
          name: 'command-r-plus:104b',
          size: 59 * 1024 ** 3,
          params: '104B',
          quantization: null,
          family: 'command-r',
        },
      ],
    },
    lmstudio: { models: [] },
  });
  getLoadedLlmModels.mockResolvedValue({ ollama: [] });
  getLocalRuntimeModels.mockResolvedValue({ runtimes: [] });
  getLocalLlmCatalog.mockResolvedValue({
    backend: 'ollama',
    models: [
      {
        id: 'command-r-plus:104b',
        name: 'Command R+ 104B',
        category: 'chat',
        params: '104B',
        size: '59 GB',
        family: 'command-r',
        description: 'Cohere long-context model tuned for RAG and dialogue.',
        capabilities: ['chat', 'tools', 'multilingual'],
      },
    ],
  });
});

// The audited fold regression (#7232): the model inventory rendered expanded
// ahead of the task, and the optional tuning fields sat between the prompt and
// the Run button. jsdom can't measure a fold, so these pin the two structural
// facts that produced it — what is disclosed by default, and what order the
// prompt, the run action, and the optional fields appear in.
describe('LocalLlmPlayground task order', () => {
  it('collapses the inventory and renders Run chat before the optional tuning fields', async () => {
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    // A valid target is selected, so the inventory is disclosed, not expanded —
    // and the collapsed header still names what is selected.
    expect(modelsToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(modelsPanelCollapsed()).toBe(true);
    expect(modelsToggle().textContent).toContain('command-r-plus:104b');

    // The tuning fields are behind Advanced options, so nothing optional sits
    // between the prompt and the action the user came for.
    expect(screen.queryByLabelText('System prompt')).toBeNull();
    expect(screen.queryByLabelText('Temperature')).toBeNull();

    const prompt = screen.getByLabelText('Prompt');
    const run = screen.getByRole('button', { name: 'Run chat' });
    const advanced = advancedToggle();
    expect(prompt.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(run.compareDocumentPosition(advanced) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('stays collapsed when the first model is auto-selected from a URL carrying no target', async () => {
    // The ⌘K / sidebar entry path: no backend+model params, so the selection is
    // empty on the render where loading finishes and the auto-select effect
    // fills it in the same flush. Keying the disclosure off that momentarily
    // empty selection would leave the inventory expanded here — the exact
    // above-the-fold regression being fixed.
    renderPlayground('/local-llm/playground');

    await waitFor(() => expect(modelsToggle().textContent).toContain('command-r-plus:104b'));
    expect(modelsToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(modelsPanelCollapsed()).toBe(true);
    expect(screen.getByRole('button', { name: 'Run chat' }).disabled).toBe(false);
  });

  it('keeps the selection and the prompt text across opening and closing the picker', async () => {
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'a custom prompt' } });

    fireEvent.click(modelsToggle());
    expect(modelsToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(modelsPanelCollapsed()).toBe(false);

    fireEvent.click(modelsToggle());
    expect(modelsToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText('Prompt').value).toBe('a custom prompt');
    expect(modelsToggle().textContent).toContain('command-r-plus:104b');
    expect(screen.getByRole('button', { name: 'Run chat' }).disabled).toBe(false);
  });

  it('preserves advanced values across the disclosure and a mode switch, and summarizes them while collapsed', async () => {
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    fireEvent.click(advancedToggle());
    fireEvent.change(screen.getByLabelText('Temperature'), { target: { value: '0.9' } });
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'be terse' } });

    // Collapsed, the header reports what is out of sight so a set system prompt
    // or a stale temperature can't silently shape the run.
    fireEvent.click(advancedToggle());
    expect(advancedToggle().textContent).toContain('system prompt set');
    expect(advancedToggle().textContent).toContain('temp 0.9');
    expect(advancedToggle().textContent).toContain('1000 tokens');

    // Compare mode adds the execution mode to both the summary and the panel,
    // and the values the user already set survive the switch.
    fireEvent.click(screen.getByRole('tab', { name: 'Compare' }));
    expect(advancedToggle().textContent).toContain('round robin');
    fireEvent.click(advancedToggle());
    expect(screen.getByLabelText('Temperature').value).toBe('0.9');
    expect(screen.getByLabelText('System prompt').value).toBe('be terse');
    expect(screen.getByLabelText('Execution')).toBeTruthy();
  });

  it('exposes the compare count and Run comparison without opening the inventory', async () => {
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    expect(screen.getByRole('tablist', { name: 'Playground mode' })).toBeInTheDocument();
    const chat = screen.getByRole('tab', { name: 'Chat' });
    const compare = screen.getByRole('tab', { name: 'Compare' });
    expect(chat).toHaveAttribute('tabindex', '0');
    expect(compare).toHaveAttribute('tabindex', '-1');

    chat.focus();
    fireEvent.keyDown(chat, { key: 'ArrowRight' });

    expect(compare).toHaveFocus();
    expect(compare).toHaveAttribute('aria-selected', 'true');
    expect(compare).toHaveAttribute('tabindex', '0');
    expect(chat).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tabpanel', { name: 'Compare' })).toHaveAttribute('id', compare.getAttribute('aria-controls'));
    expect(screen.getByRole('button', { name: 'Run comparison' }).disabled).toBe(false);
    expect(screen.getByText('Runs against 1 model')).toBeTruthy();
    expect(modelsToggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens the picker and names the next step when no model is available to select', async () => {
    getLocalLlmStatus.mockResolvedValue({ backend: 'ollama', ollama: { models: [] }, lmstudio: { models: [] } });

    renderPlayground();

    // Nothing is selectable, so the prerequisite is disclosed rather than
    // collapsed away, and the run action names why it is unavailable.
    await waitFor(() => expect(modelsToggle()).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getByText('No installed local models found.')).toBeTruthy();
    expect(modelsPanelCollapsed()).toBe(false);
    expect(screen.getByText(/No local models installed/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'install one' })).toHaveAttribute('href', '/models/llms?source=recommended');
    expect(screen.getByRole('button', { name: 'Run chat' }).disabled).toBe(true);
  });
});

describe('LocalLlmPlayground', () => {
  it('ignores superseded inventory probes and keeps loading until the current probes settle', async () => {
    const oldStatus = Promise.withResolvers();
    const currentStatus = Promise.withResolvers();
    const oldRuntimes = Promise.withResolvers();
    getLocalLlmStatus.mockReturnValueOnce(oldStatus.promise).mockReturnValueOnce(currentStatus.promise);
    getLocalRuntimeModels.mockReturnValueOnce(oldRuntimes.promise).mockResolvedValueOnce({
      runtimes: [{ id: 'llama', label: 'llama.cpp', models: [{ id: 'current-runtime' }] }],
    });

    // StrictMode replays the mount effect, leaving two requests for each inventory.
    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/local-llm/playground']}>
          <LocalLlmPlayground />
        </MemoryRouter>
      </StrictMode>,
    );
    const refresh = screen.getByRole('button', { name: 'Refresh models' });
    const runtimeRowName = 'current-runtime current-runtime';
    expect(await screen.findByRole('button', { name: runtimeRowName })).toBeInTheDocument();
    await act(async () => { oldStatus.resolve({ ollama: { models: [{ id: 'stale-managed' }] } }); });
    expect(screen.queryByRole('button', { name: /stale-managed/ })).not.toBeInTheDocument();
    expect(refresh).toBeDisabled();

    await act(async () => { currentStatus.resolve({ ollama: { models: [{ id: 'current-managed' }] } }); });
    expect(screen.getByRole('button', { name: /current-managed/ })).toBeInTheDocument();
    expect(refresh).toBeEnabled();
    await act(async () => { oldRuntimes.reject(new Error('superseded runtime failure')); });
    expect(screen.queryByText(/superseded runtime failure/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: runtimeRowName })).toBeInTheDocument();
  });

  it.each([
    ['chat', 'Run chat', streamLocalLlmTest],
    ['compare', 'Run comparison', compareLocalLlmModels],
  ])('starts only one %s request before the in-flight UI renders and cancels it', async (mode, label, request) => {
    const run = Promise.withResolvers();
    request.mockReturnValueOnce(run.promise);
    renderPlayground(`/local-llm/playground?mode=${mode}`);
    const start = screen.getByRole('button', { name: label });
    await waitFor(() => expect(start).toBeEnabled());
    act(() => {
      fireEvent.click(start);
      fireEvent.click(start);
    });
    expect(request).toHaveBeenCalledTimes(1);
    const [, { signal }] = request.mock.calls[0];
    expect(signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: mode === 'chat' ? 'Compare' : 'Chat' }));
    expect(screen.getByText('Processing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(signal.aborted).toBe(true);
    await act(async () => { run.reject(new DOMException('Cancelled', 'AbortError')); });
    expect(screen.getByRole('button', { name: mode === 'chat' ? 'Run comparison' : 'Run chat' })).toBeEnabled();
  });

  it('writes tab changes to the URL and applies new target links while mounted', async () => {
    function Navigation() {
      const { search } = useLocation();
      return (
        <>
          <output aria-label="Playground query">{search}</output>
          <Link to="?mode=compare&backend=llama&model=linked-model">Open linked model</Link>
        </>
      );
    }
    getLocalRuntimeModels.mockResolvedValue({ runtimes: [
      { id: 'llama', label: 'llama.cpp', models: [{ id: 'linked-model' }] },
    ] });
    render(
      <MemoryRouter initialEntries={['/local-llm/playground?backend=ollama&model=command-r-plus%3A104b']}>
        <Navigation />
        <LocalLlmPlayground />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /linked-model/ }));
    fireEvent.click(screen.getByRole('tab', { name: 'Compare' }));
    expect(screen.getByLabelText('Playground query')).toHaveTextContent('?backend=ollama&model=command-r-plus%3A104b&mode=compare');
    expect(screen.getByText('Runs against 2 models')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByLabelText('Playground query')).toHaveTextContent('mode=chat');

    fireEvent.click(screen.getByRole('link', { name: 'Open linked model' }));
    expect(screen.getByRole('tab', { name: 'Compare', selected: true })).toBeInTheDocument();
    expect(screen.getByText('Runs against 1 model')).toBeInTheDocument();
    expect(modelsToggle()).toHaveTextContent('linked-model');
  });

  it.each([
    ['ollama', 'Ollama'],
    ['lmstudio', 'LM Studio'],
  ])('keeps the %s selection when listing fails and Retry restores it', async (backend, label) => {
    const otherBackend = backend === 'ollama' ? 'lmstudio' : 'ollama';
    const selectedModel = { id: 'chosen-model', name: 'Chosen model' };
    const otherInventory = { models: [{ id: 'other-model', name: 'Other model' }] };
    getLocalLlmStatus
      .mockResolvedValueOnce({ [backend]: { models: [selectedModel] }, [otherBackend]: otherInventory })
      .mockResolvedValueOnce({
        [backend]: { models: [], modelsError: 'model endpoint disconnected' },
        [otherBackend]: otherInventory,
      })
      .mockResolvedValueOnce({ [backend]: { models: [selectedModel] }, [otherBackend]: otherInventory });
    streamLocalLlmTest.mockResolvedValue({ backend, modelId: selectedModel.id, text: 'ok', timings: {} });

    renderPlayground(`/local-llm/playground?backend=${backend}&model=${selectedModel.id}`);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh models' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(`Could not load ${label} models — model endpoint disconnected`);
    expect(modelsToggle()).toHaveTextContent(selectedModel.id);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
    expect(screen.getByText('Other model')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Run chat'));
    await waitFor(() => expect(streamLocalLlmTest).toHaveBeenCalledWith(
      expect.objectContaining({ backend, modelId: selectedModel.id }), expect.any(Object),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(modelsToggle()).toHaveTextContent(selectedModel.name);
  });

  it('shows a retryable listing error when there are no known models', async () => {
    getLocalLlmStatus.mockResolvedValue({
      ollama: { models: [], modelsError: 'model endpoint disconnected' },
      lmstudio: { models: [] },
    });
    renderPlayground('/local-llm/playground');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Ollama models');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
    expect(screen.queryByText('No installed local models found.')).not.toBeInTheDocument();
    expect(screen.queryByText(/No local models installed/)).not.toBeInTheDocument();
  });

  it('shows model size, memory requirements, and use-case tags in the selector', async () => {
    renderPlayground();

    expect(screen.getByRole('link', { name: 'Playground' })).toHaveAttribute('aria-current', 'page');
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    expect(getLocalLlmCatalog).toHaveBeenCalledWith('ollama', undefined, { silent: true });
    // Catalog details land one await after the status that names the model.
    expect(await screen.findByText('104B · 59 GB · ~71 GB RAM')).toBeTruthy();
    expect(screen.getByText('Tool use')).toBeTruthy();
    expect(screen.getByText('Multilingual')).toBeTruthy();
  });

  it('flags a resident model with VRAM size + eviction countdown, reconciling a case/tag-mismatched id', async () => {
    getLoadedLlmModels.mockResolvedValue({
      ollama: [
        // /api/ps reports a differently-cased id than the installed row
        // (COMMAND-R-PLUS vs command-r-plus); normalizeCatalogId must reconcile
        // them, or the badge never matches. Also carries VRAM + a future
        // eviction time so the "frees in" countdown branch runs.
        {
          id: 'COMMAND-R-PLUS:104B',
          name: 'COMMAND-R-PLUS:104B',
          size: 59 * 1024 ** 3,
          sizeVram: 60 * 1024 ** 3,
          expiresAt: new Date(Date.now() + 90 * 60 * 1000).toISOString(),
        },
      ],
    });

    renderPlayground();

    // The badge reports residency AND the model's VRAM footprint (60 GB), the
    // countdown renders ("frees in 1h"), and the header chip counts it.
    await waitFor(() => expect(screen.getByText(/In memory · 60 GB/)).toBeTruthy());
    expect(screen.getByText(/frees in 1h/)).toBeTruthy();
    expect(screen.getByText(/1 in memory/)).toBeTruthy();
  });

  it('marks the model row "Processing" (not "In memory") while a chat run is in flight', async () => {
    // No model is resident (default mock), but the in-flight run drives the
    // selected model — the row should show the run-derived "Processing" badge,
    // not residency. Hold the run open so the badge stays mounted while asserting.
    let releaseRun;
    const runGate = new Promise((resolve) => { releaseRun = resolve; });
    streamLocalLlmTest.mockImplementation(async () => {
      await runGate;
      return { backend: 'ollama', modelId: 'command-r-plus:104b', text: 'ok', runId: 'r1', timings: {} };
    });

    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText('Run chat'));

    await waitFor(() => expect(screen.getByText('Processing')).toBeTruthy());
    expect(screen.queryByText(/In memory/)).toBeNull();

    // Releasing the run resolves the stream promise, which settles the result
    // state — flush it inside act() so that update is wrapped.
    await act(async () => { releaseRun(); });
  });

  it('renders a live "Thinking" block for streamed reasoning, separate from the answer', async () => {
    // Drive reasoning tokens then a content token through the streaming callback,
    // mirroring a reasoning model (deepseek-r1, qwq) that emits its chain-of-thought
    // first. The reasoning must render in its own block; the answer text stays clean.
    // Hold the run open (gate) so the live streaming panel stays mounted while we
    // assert — once the promise resolves, the panel is replaced by the result.
    let releaseRun;
    const runGate = new Promise((resolve) => { releaseRun = resolve; });
    streamLocalLlmTest.mockImplementation(async (_payload, { onToken }) => {
      onToken('reasoning step one ', 'reasoning');
      onToken('reasoning step two', 'reasoning');
      onToken('Final answer.', 'content');
      await runGate;
      return { backend: 'ollama', modelId: 'command-r-plus:104b', text: 'Final answer.', runId: 'run-x', timings: {} };
    });

    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText('Run chat'));

    // The reasoning block label and its streamed text appear (flushed on the 80ms timer).
    await waitFor(() => expect(screen.getByText('Thinking')).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/reasoning step one reasoning step two/)).toBeTruthy());
    // The streaming answer renders the content channel only — reasoning isn't mixed in.
    await waitFor(() => expect(screen.getByText('Final answer.')).toBeTruthy());

    // Releasing the run resolves the stream promise, which settles the result
    // state — flush it inside act() so that update is wrapped.
    await act(async () => { releaseRun(); });
  });

  it('shows compare loading feedback while running and resets cleanly on cancel without setting an error', async () => {
    const run = Promise.withResolvers();
    compareLocalLlmModels.mockReturnValueOnce(run.promise);

    renderPlayground('/local-llm/playground?mode=compare&backend=ollama&model=command-r-plus%3A104b');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run comparison' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));

    expect(screen.getByText('Comparing 1 model')).toBeInTheDocument();
    expect(screen.getByText(/Round robin/)).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByText('Select one or more models and run the same prompt through them.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { run.reject(new DOMException('Cancelled', 'AbortError')); });

    expect(screen.queryByText('Comparing 1 model')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Select one or more models and run the same prompt through them.')).toBeInTheDocument();
  });

  it('surfaces inline compare errors with retry and clears stale errors when switching to chat', async () => {
    compareLocalLlmModels
      .mockRejectedValueOnce(new Error('Compare backend timed out'))
      .mockResolvedValueOnce({
        mode: 'round-robin',
        prompt: 'p',
        results: [{ backend: 'ollama', modelId: 'command-r-plus:104b', text: 'Recovered answer.', runId: 'r-ok', timings: {} }],
      });

    renderPlayground('/local-llm/playground?mode=compare&backend=ollama&model=command-r-plus%3A104b');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run comparison' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Comparison failed');
    expect(alert).toHaveTextContent('Compare backend timed out');
    expect(screen.queryByText('Select one or more models and run the same prompt through them.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry comparison' }));
    expect(await screen.findByText('Recovered answer.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    compareLocalLlmModels.mockRejectedValueOnce(new Error('Temporary gateway error'));
    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary gateway error');

    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Compare' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});


describe('LocalLlmPlayground run announcements', () => {
  const MODEL = 'command-r-plus:104b';
  const chatResult = { backend: 'ollama', modelId: MODEL, text: 'Final answer.', runId: 'r1', timings: {} };
  const spoken = (said) => said.filter((text) => text !== 'Loading...');

  it('announces the start and end of a chat, not its tokens or an earlier result after Cancel', async () => {
    streamLocalLlmTest.mockImplementationOnce(async (_payload, { onToken }) => {
      onToken('Final ', 'content');
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      onToken('answer.', 'content');
      return chatResult;
    });
    renderPlayground();
    await screen.findAllByText(MODEL);
    const said = recordStatuses();
    fireEvent.click(screen.getByRole('button', { name: 'Run chat' }));
    await screen.findByText('Done');
    expect(spoken(said)).toEqual([`Running ${MODEL}`, `${MODEL} finished`]);

    streamLocalLlmTest.mockImplementationOnce((_payload, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Run chat' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Run chat' });
    expect(spoken(said).slice(2)).toEqual([`Running ${MODEL}`, 'Run canceled']);
  });

  it('leaves a failed chat to its alert', async () => {
    streamLocalLlmTest.mockResolvedValue({ ...chatResult, text: '', error: 'Out of memory' });
    renderPlayground();
    await screen.findAllByText(MODEL);
    const said = recordStatuses();
    fireEvent.click(screen.getByRole('button', { name: 'Run chat' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Out of memory');
    expect(spoken(said)).toEqual([`Running ${MODEL}`]);
  });

  it.each([
    ['every model answered', [chatResult, { ...chatResult, runId: 'r2' }], 'Comparison finished: 2 results'],
    ['a model failed', [chatResult, { ...chatResult, runId: 'r2', error: 'Out of memory' }], 'Comparison finished: 2 results, 1 failed'],
  ])('announces the end of a comparison when %s', async (_name, results, message) => {
    compareLocalLlmModels.mockResolvedValue({ mode: 'round-robin', prompt: 'p', results });
    renderPlayground(`/local-llm/playground?mode=compare&backend=ollama&model=${encodeURIComponent(MODEL)}`);
    await screen.findAllByText(MODEL);
    const said = recordStatuses();
    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));
    await waitFor(() => expect(spoken(said)).toEqual(['Running comparison', message]));
  });
});

it('reconciles loaded models on events, reconnect and tab show without polling', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  try {
    const view = renderPlayground();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getLoadedLlmModels).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(getLoadedLlmModels).toHaveBeenCalledTimes(1);
    getLoadedLlmModels.mockResolvedValue({ ollama: [{ id: 'command-r-plus:104b' }] });
    await act(async () => { socketEvent('loaded-models:changed'); });
    expect(screen.getByText(/1 in memory/)).toBeInTheDocument();
    getLoadedLlmModels.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => { socketEvent('connect'); });
    expect(screen.getByText(/Memory status unavailable/)).toBeInTheDocument();
    visibility.mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.queryByText(/Memory status unavailable/)).not.toBeInTheDocument();
    expect(getLoadedLlmModels).toHaveBeenCalledTimes(4);
    view.unmount();
    expect(socket.emit).toHaveBeenCalledWith('loaded-models:unsubscribe');
  } finally {
    visibility.mockRestore();
    vi.useRealTimers();
  }
});

describe('LocalLlmPlayground endpoint runtimes', () => {
  const runtimes = [
    { id: 'llama', label: 'llama.cpp', models: [{ id: 'dflash' }], offline: false, error: null },
    { id: 'mtplx', label: 'MTPLX', models: [{ id: 'mlx-community/qwen' }], offline: false, error: null },
    { id: 'splash', label: 'Splash', models: [], offline: true, error: 'not reachable at http://127.0.0.1:1/v1 (refused)' },
  ];

  it('groups a running runtime under its response label, sends its backend id and links stopped runtimes to the Runtimes page', async () => {
    getLocalRuntimeModels.mockResolvedValue({ runtimes });
    streamLocalLlmTest.mockResolvedValue({ backend: 'llama', modelId: 'dflash', text: 'hi', timings: {} });
    renderPlayground();

    expect((await screen.findAllByText('dflash')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('llama.cpp').length).toBeGreaterThan(0);
    const offline = screen.getByTestId('local-llm-offline-runtimes');
    expect(offline.textContent).toContain('Splash');
    expect(offline.textContent).toContain('not running');
    expect(offline.querySelector('a')).toHaveAttribute('href', '/models/llms-runtimes/splash');

    // A runtime coming up pushes `providers:changed`; the sidebar re-reads without a reload.
    getLocalRuntimeModels.mockClear();
    getLocalRuntimeModels.mockResolvedValue({ runtimes: runtimes.map((r) => (r.id === 'splash' ? { ...r, offline: false, error: null, models: [{ id: 'inkling2-mini' }] } : r)) });
    await act(async () => { socketEvent('providers:changed'); });
    expect((await screen.findAllByText('inkling2-mini')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('local-llm-offline-runtimes')).not.toBeInTheDocument();

    // Per-chunk progress frames carry no new inventory; only the terminal frame refreshes.
    getLocalRuntimeModels.mockClear();
    await act(async () => { socketEvent('localLlm:progress', { event: 'progress', runtime: 'mtplx' }); });
    expect(getLocalRuntimeModels).not.toHaveBeenCalled();
    await act(async () => { socketEvent('localLlm:progress', { event: 'complete', runtime: 'mtplx' }); });
    expect(getLocalRuntimeModels).toHaveBeenCalledTimes(1);

    // Select dflash, deselect the URL-selected Ollama model, and run a chat.
    fireEvent.click(screen.getAllByText('dflash')[0]);
    fireEvent.click(screen.getAllByText('command-r-plus:104b')[0]);
    fireEvent.click(screen.getByText('Run chat'));
    await waitFor(() => expect(streamLocalLlmTest).toHaveBeenCalled());
    expect(streamLocalLlmTest.mock.calls[0][0]).toMatchObject({ backend: 'llama', modelId: 'dflash' });
  });

  it('keeps a ?targets= runtime target through the stale-selection prune and compares it', async () => {
    getLocalRuntimeModels.mockResolvedValue({ runtimes });
    const targets = encodeURIComponent(JSON.stringify([{ backend: 'mtplx', modelId: 'mlx-community/qwen' }]));
    compareLocalLlmModels.mockResolvedValue({ mode: 'round-robin', prompt: 'p', results: [] });
    renderPlayground(`/local-llm/playground?mode=compare&targets=${targets}`);

    await screen.findAllByText('mlx-community/qwen');
    fireEvent.click(screen.getByText('Run comparison'));
    await waitFor(() => expect(compareLocalLlmModels).toHaveBeenCalled());
    expect(compareLocalLlmModels.mock.calls[0][0].targets).toEqual([{ backend: 'mtplx', modelId: 'mlx-community/qwen' }]);
  });

  it('names a listing error and an empty catalog instead of calling every runtime stopped', async () => {
    getLocalRuntimeModels.mockResolvedValue({ runtimes: [
      { id: 'vllm', label: 'vLLM', models: [], offline: true, error: 'HTTP 401 from the model listing' },
      { id: 'sglang', label: 'SGLang', models: [], offline: false, error: null },
    ] });
    renderPlayground();
    const panel = await screen.findByTestId('local-llm-offline-runtimes');
    expect(panel.textContent).toContain('(HTTP 401 from the model listing)');
    expect(panel.textContent).toContain('SGLang');
    expect(panel.textContent).toContain('serves no models');
  });

  it('keeps a runtime target selected when the runtime listing request fails', async () => {
    getLocalRuntimeModels.mockRejectedValue(new Error('boom'));
    const targets = encodeURIComponent(JSON.stringify([{ backend: 'llama', modelId: 'dflash' }]));
    streamLocalLlmTest.mockResolvedValue({ backend: 'llama', modelId: 'dflash', text: 'x', timings: {} });
    renderPlayground(`/local-llm/playground?targets=${targets}`);
    await screen.findByText(/could not be listed: boom/);
    fireEvent.click(screen.getByText('Run chat'));
    await waitFor(() => expect(streamLocalLlmTest).toHaveBeenCalled());
    expect(streamLocalLlmTest.mock.calls[0][0]).toMatchObject({ backend: 'llama', modelId: 'dflash' });
  });

  it('keeps a selected runtime target whose own listing errored', async () => {
    getLocalRuntimeModels.mockResolvedValue({ runtimes: [
      { id: 'vllm', label: 'vLLM', models: [], offline: true, error: 'HTTP 401 from the model listing' },
      { id: 'llama', label: 'llama.cpp', models: [{ id: 'dflash' }], offline: false, error: null },
    ] });
    streamLocalLlmTest.mockResolvedValue({ backend: 'vllm', modelId: 'm', text: 'x', timings: {} });
    const targets = encodeURIComponent(JSON.stringify([{ backend: 'vllm', modelId: 'm' }]));
    renderPlayground(`/local-llm/playground?targets=${targets}`);
    await screen.findByTestId('local-llm-offline-runtimes');
    fireEvent.click(screen.getByText('Run chat'));
    await waitFor(() => expect(streamLocalLlmTest).toHaveBeenCalled());
    expect(streamLocalLlmTest.mock.calls[0][0]).toMatchObject({ backend: 'vllm', modelId: 'm' });
  });

  it('lets the user remove a retained unavailable target and run a listed model instead', async () => {
    getLocalRuntimeModels.mockResolvedValue({ runtimes: [
      { id: 'vllm', label: 'vLLM', models: [], offline: true, error: 'HTTP 401 from the model listing' },
      { id: 'llama', label: 'llama.cpp', models: [{ id: 'dflash' }], offline: false, error: null },
    ] });
    streamLocalLlmTest.mockResolvedValue({ backend: 'llama', modelId: 'dflash', text: 'x', timings: {} });
    const targets = encodeURIComponent(JSON.stringify([{ backend: 'vllm', modelId: 'm' }]));
    renderPlayground(`/local-llm/playground?targets=${targets}`);
    const row = await screen.findByTestId('local-llm-unavailable-selected');
    fireEvent.click(screen.getAllByText('dflash')[0]);
    fireEvent.click(row.querySelector('button'));
    fireEvent.click(screen.getByText('Run chat'));
    await waitFor(() => expect(streamLocalLlmTest).toHaveBeenCalled());
    expect(streamLocalLlmTest.mock.calls[0][0]).toMatchObject({ backend: 'llama', modelId: 'dflash' });
  });

  it('renders Ollama models while the runtime listing is still pending', async () => {
    getLocalRuntimeModels.mockReturnValue(new Promise(() => {}));
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));
  });

  it('renders runtime models and names the error when the managed status request fails', async () => {
    getLocalLlmStatus.mockRejectedValue(new Error('status down'));
    getLocalRuntimeModels.mockResolvedValue({ runtimes });
    renderPlayground();
    expect((await screen.findAllByText('dflash')).length).toBeGreaterThan(0);
    expect(screen.getByText(/Ollama and LM Studio could not be listed: status down/)).toBeTruthy();
  });

  it('still lists Ollama models when the runtime listing fails', async () => {
    getLocalRuntimeModels.mockRejectedValue(new Error('boom'));
    renderPlayground();
    await waitFor(() => expect(screen.getAllByText('command-r-plus:104b').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('local-llm-offline-runtimes')).toBeNull();
    expect(screen.getByText(/could not be listed: boom/)).toBeTruthy();
  });
});
