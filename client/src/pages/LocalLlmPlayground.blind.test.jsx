import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../services/apiLocalLlm.js', () => ({
  getLocalLlmStatus: vi.fn(),
  getLocalRuntimeModels: vi.fn(),
  getLocalLlmCatalog: vi.fn(),
  getLoadedLlmModels: vi.fn(),
  streamLocalLlmTest: vi.fn(),
  compareLocalLlmModels: vi.fn(),
  getPreferenceVotes: vi.fn(),
  recordPreferenceVote: vi.fn(),
  deletePreferenceVote: vi.fn(),
  clearPreferenceVotes: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import LocalLlmPlayground from './LocalLlmPlayground';
import toast from '../components/ui/Toast';
import * as api from '../services/apiLocalLlm.js';

const answer = (name, extra) => ({
  backend: 'mtplx',
  modelId: `secret-${name}`,
  runId: `runid-${name}`,
  text: `Reply ${name.length}`,
  reasoning: `Thoughts from secret-${name}`,
  timings: { ttftMs: 123, totalMs: 4567, tokensPerSecond: 42.5 },
  ...extra,
});
const ALPHA = answer('alpha', { text: 'First reply' });
const BRAVO = answer('bravo', { text: 'Second reply' });
const BROKEN = answer('charlie', { text: 'partial words', error: 'secret-charlie exploded' });
const FORBIDDEN = /secret|runid|mtplx|tok\/s|4\.57|123 ms|TTFT|\/cos\/runs|exploded|partial words/i;
const NONE = { models: [], totalVotes: 0, latestId: null };

const targets = (ids) => encodeURIComponent(JSON.stringify(ids.map((modelId) => ({ backend: 'mtplx', modelId }))));
const renderPage = (ids = ['secret-alpha', 'secret-bravo', 'secret-charlie']) => render(
  <MemoryRouter initialEntries={[`/local-llm/playground?mode=compare&targets=${targets(ids)}`]}>
    {/* 0 makes the shuffle deterministic: [a, b, c] becomes [b, c, a]. */}
    <LocalLlmPlayground random={() => 0} />
  </MemoryRouter>,
);

const runBlind = async (results) => {
  api.compareLocalLlmModels.mockResolvedValue({ mode: 'round-robin', prompt: 'p', results });
  const view = renderPage();
  fireEvent.click(await screen.findByRole('switch', { name: 'Hide model names' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run comparison' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));
  // While running: no per-model progress.
  expect(resultsMarkup()).not.toMatch(FORBIDDEN);
  await screen.findByRole('group', { name: 'Vote on this comparison' });
  return view;
};

// Text, every attribute and every tooltip or accessible name in the results panel (the model picker is outside it).
const resultsMarkup = () => screen.getByRole('tabpanel', { name: 'Compare' }).outerHTML;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.getLocalLlmStatus.mockResolvedValue({ backend: 'ollama', ollama: { models: [] }, lmstudio: { models: [] } });
  api.getLoadedLlmModels.mockResolvedValue({ ollama: [] });
  api.getLocalLlmCatalog.mockResolvedValue({ models: [] });
  api.getLocalRuntimeModels.mockResolvedValue({
    runtimes: [{ id: 'mtplx', label: 'MTPLX', models: ['secret-alpha', 'secret-bravo', 'secret-charlie'].map((id) => ({ id })) }],
  });
  api.getPreferenceVotes.mockResolvedValue(NONE);
  api.recordPreferenceVote.mockResolvedValue(NONE);
});

describe('blind comparison', () => {
  it('leaks nothing identifying in the text, attributes or copied text before the vote', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await runBlind([ALPHA, BRAVO, BROKEN]);

    expect(resultsMarkup()).not.toMatch(FORBIDDEN);
    expect(screen.getByText('This answer failed')).toBeTruthy();
    for (const button of screen.getAllByRole('button', { name: 'Copy' })) fireEvent.click(button);
    expect(writeText.mock.calls.flat()).toEqual(['Second reply', 'First reply']);
    const said = [...Object.values(toast).flatMap((fn) => fn?.mock?.calls.flat() ?? []), screen.getByRole('status').textContent];
    expect(said.join(' ')).not.toMatch(FORBIDDEN);
    expect(screen.getAllByText('Show thinking (it may name the model)')).toHaveLength(2);
  });

  it('shuffles once per run, keeps that order, and reveals in place after one vote', async () => {
    await runBlind([ALPHA, BRAVO, BROKEN]);
    const answerA = () => screen.getByRole('region', { name: 'Answer A' });
    expect(within(answerA()).getByText('Second reply')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pick Answer B' })).toBeNull(); // the failed one

    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Compare' }));
    expect(within(answerA()).getByText('Second reply')).toBeTruthy();

    const pick = screen.getByRole('button', { name: 'Pick Answer A' });
    act(() => { pick.click(); pick.click(); });
    await screen.findByText('Vote saved: Answer A was best.');
    expect(api.recordPreferenceVote).toHaveBeenCalledTimes(1);
    expect(api.recordPreferenceVote.mock.calls[0][0]).toEqual({
      outcome: 'winner',
      models: [BRAVO, ALPHA].map(({ backend, modelId, runId }) => ({ backend, modelId, runId })),
      winner: { backend: 'mtplx', modelId: 'secret-bravo' },
    });
    expect(screen.getByText('secret-charlie exploded')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Run runid-br' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Vote on this comparison' })).toBeNull();
  });

  it('records nothing on reveal, and offers no vote with one successful answer', async () => {
    await runBlind([ALPHA, BROKEN]);
    expect(screen.getByText('No vote: fewer than two answers succeeded.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pick|Tie|None are good/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal without voting' }));
    expect(screen.getByText('secret-charlie exploded')).toBeTruthy();
    expect(api.recordPreferenceVote).not.toHaveBeenCalled();
  });

  it('needs two selected models and remembers the switch', async () => {
    const first = renderPage(['secret-alpha']);
    fireEvent.click(await screen.findByRole('switch', { name: 'Hide model names' }));
    expect(screen.getByRole('button', { name: 'Run comparison' })).toBeDisabled();
    expect(screen.getByText('Select at least two models to hide names.')).toBeTruthy();
    first.unmount();
    renderPage();
    expect(await screen.findByRole('switch', { name: 'Hide model names' })).toBeChecked();
  });

  it('lists your votes, marks small samples and undoes the latest', async () => {
    api.getPreferenceVotes.mockResolvedValue({
      totalVotes: 9,
      latestId: 'vote-9',
      models: [
        { backend: 'ollama', modelId: 'example-alpha', wins: 7, comparisons: 9, ranked: true },
        { backend: 'ollama', modelId: 'example-beta', wins: 1, comparisons: 2, ranked: false },
      ],
    });
    api.deletePreferenceVote.mockResolvedValue(NONE);
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Your votes/ }));
    expect(await screen.findByText(/won 7 of 9 \(78%\)/)).toBeTruthy();
    expect(screen.getByText(/too few to rank/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo latest vote' }));
    expect(await screen.findByText(/No votes yet/)).toBeTruthy();
    expect(api.deletePreferenceVote).toHaveBeenCalledWith('vote-9', { silent: true });
  });

  it('shows an anonymous loading panel during a blind run and stays masked if Hide model names is toggled mid-run', async () => {
    const run = Promise.withResolvers();
    api.compareLocalLlmModels.mockReturnValueOnce(run.promise);

    renderPage();
    const toggle = await screen.findByRole('switch', { name: 'Hide model names' });
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run comparison' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));

    expect(screen.getByText('Running blind comparison across 3 models')).toBeInTheDocument();
    expect(screen.getByText(/Round robin/)).toBeInTheDocument();
    expect(resultsMarkup()).not.toMatch(FORBIDDEN);

    // Flipping the switch off while the blind run is still in flight must not unmask it.
    fireEvent.click(toggle);
    expect(screen.getByText('Running blind comparison across 3 models')).toBeInTheDocument();
    expect(resultsMarkup()).not.toMatch(FORBIDDEN);

    await act(async () => {
      run.resolve({ mode: 'round-robin', prompt: 'p', results: [ALPHA, BRAVO, BROKEN] });
    });
    expect(await screen.findByRole('group', { name: 'Vote on this comparison' })).toBeInTheDocument();
    expect(resultsMarkup()).not.toMatch(FORBIDDEN);
  });
});
