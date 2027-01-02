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
import socket from '../services/socket';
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
const NONE = { models: [], totalVotes: 0, latestId: null, minComparisonsToRank: 5, latestVote: null };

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

  it('highlights only the picked winner card and supports inline undo with confirmation toast', async () => {
    api.recordPreferenceVote.mockResolvedValue({
      ...NONE,
      totalVotes: 1,
      latestId: 'vote-inline-1',
      latestVote: {
        id: 'vote-inline-1',
        outcome: 'winner',
        winner: { backend: 'mtplx', modelId: 'secret-bravo' },
        models: [
          { backend: 'mtplx', modelId: 'secret-bravo' },
          { backend: 'mtplx', modelId: 'secret-alpha' },
        ],
        at: '2027-01-01T00:00:00.000Z',
      },
    });
    api.deletePreferenceVote.mockResolvedValue(NONE);

    await runBlind([ALPHA, BRAVO, BROKEN]);
    fireEvent.click(screen.getByRole('button', { name: 'Pick Answer A' }));
    await screen.findByText('Vote saved: Answer A was best.');

    const cardA = screen.getByRole('region', { name: 'Answer A' });
    const cardB = screen.getByRole('region', { name: 'Answer B' });
    const cardC = screen.getByRole('region', { name: 'Answer C' });
    expect(cardA.className).toContain('border-port-accent');
    expect(within(cardA).getByText('Picked')).toBeTruthy();
    expect(cardB.className).not.toContain('border-port-accent');
    expect(within(cardB).queryByText('Picked')).toBeNull();
    expect(cardC.className).not.toContain('border-port-accent');
    expect(within(cardC).queryByText('Picked')).toBeNull();

    const undoButton = screen.getByRole('button', { name: 'Undo vote' });
    fireEvent.click(undoButton);
    await screen.findByText('Vote undone.');
    expect(api.deletePreferenceVote).toHaveBeenCalledWith('vote-inline-1', { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Vote undone');
    expect(cardA.className).not.toContain('border-port-accent');
    expect(within(cardA).queryByText('Picked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo vote' })).toBeNull();
  });

  it('shows inline undo without winner highlight on tie or none outcomes', async () => {
    api.recordPreferenceVote.mockResolvedValue({ ...NONE, totalVotes: 1, latestId: 'vote-tie-1' });
    await runBlind([ALPHA, BRAVO]);
    fireEvent.click(screen.getByRole('button', { name: 'Tie' }));
    await screen.findByText('Vote saved: tie.');

    expect(screen.queryByText('Picked')).toBeNull();
    expect(screen.getByRole('region', { name: 'Answer A' }).className).not.toContain('border-port-accent');
    expect(screen.getByRole('region', { name: 'Answer B' }).className).not.toContain('border-port-accent');
    expect(screen.getByRole('button', { name: 'Undo vote' })).toBeTruthy();
  });

  it('records nothing on reveal, and offers no vote with one successful answer', async () => {
    await runBlind([ALPHA, BROKEN]);
    expect(screen.getByText('No vote: fewer than two answers succeeded.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pick|Tie|None are good/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal without voting' }));
    expect(screen.getByText('secret-charlie exploded')).toBeTruthy();
    expect(screen.queryByText('Picked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo vote' })).toBeNull();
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

  it('lists your votes, shows ranking threshold, labels undo target and updates summary count', async () => {
    api.getPreferenceVotes.mockResolvedValue({
      totalVotes: 9,
      latestId: 'vote-9',
      minComparisonsToRank: 5,
      latestVote: {
        id: 'vote-9',
        outcome: 'winner',
        winner: { backend: 'ollama', modelId: 'example-alpha' },
        models: [
          { backend: 'ollama', modelId: 'example-alpha' },
          { backend: 'ollama', modelId: 'example-beta' },
        ],
        at: '2027-01-01T00:00:00.000Z',
      },
      models: [
        { backend: 'ollama', modelId: 'example-alpha', wins: 7, comparisons: 9, ranked: true },
        { backend: 'ollama', modelId: 'example-beta', wins: 1, comparisons: 2, ranked: false },
      ],
    });
    api.deletePreferenceVote.mockResolvedValue(NONE);
    renderPage();
    // Lazy read preserved: no fetch until opened.
    expect(api.getPreferenceVotes).not.toHaveBeenCalled();

    const votesToggle = screen.getByRole('button', { name: /Your votes/ });
    fireEvent.click(votesToggle);
    expect(await screen.findByText(/won 7 of 9 \(78%\)/)).toBeTruthy();
    expect(screen.getByText(/2 of 5 to rank/)).toBeTruthy();

    // Collapse to verify vote count appears in collapsed summary once loaded.
    fireEvent.click(votesToggle);
    expect(votesToggle.textContent).toContain('9 votes');

    // Reopen and undo latest vote.
    fireEvent.click(votesToggle);
    const undoLatest = await screen.findByRole('button', { name: /Undo latest vote: example-alpha over example-beta/ });
    fireEvent.click(undoLatest);
    expect(await screen.findByText(/No votes yet/)).toBeTruthy();
    expect(api.deletePreferenceVote).toHaveBeenCalledWith('vote-9', { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Vote undone');
  });

  it('preserves Your votes open state across blind runs without leaking before reveal and syncs panel undo', async () => {
    const afterVoteSummary = {
      totalVotes: 1,
      latestId: 'vote-sync-1',
      minComparisonsToRank: 5,
      latestVote: {
        id: 'vote-sync-1',
        outcome: 'winner',
        winner: { backend: 'mtplx', modelId: 'secret-bravo' },
        models: [
          { backend: 'mtplx', modelId: 'secret-bravo' },
          { backend: 'mtplx', modelId: 'secret-alpha' },
        ],
        at: '2027-01-01T00:00:00.000Z',
      },
      models: [
        { backend: 'mtplx', modelId: 'secret-bravo', wins: 1, comparisons: 1, ranked: false },
        { backend: 'mtplx', modelId: 'secret-alpha', wins: 0, comparisons: 1, ranked: false },
      ],
    };
    api.getPreferenceVotes.mockResolvedValueOnce(NONE).mockResolvedValue(afterVoteSummary);
    api.recordPreferenceVote.mockResolvedValue(afterVoteSummary);
    api.deletePreferenceVote.mockResolvedValue(NONE);
    api.compareLocalLlmModels.mockResolvedValue({ mode: 'round-robin', prompt: 'p', results: [ALPHA, BRAVO] });

    renderPage(['secret-alpha', 'secret-bravo']);
    // Expand Your votes before running a blind comparison.
    fireEvent.click(screen.getByRole('button', { name: /Your votes/ }));
    expect(await screen.findByText(/No votes yet/)).toBeTruthy();

    fireEvent.click(await screen.findByRole('switch', { name: 'Hide model names' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run comparison' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run comparison' }));

    // While awaiting vote: Your votes is unmounted and zero identifying strings leak.
    await screen.findByRole('group', { name: 'Vote on this comparison' });
    expect(screen.queryByRole('button', { name: /Your votes/ })).toBeNull();
    expect(resultsMarkup()).not.toMatch(FORBIDDEN);

    // After voting: Your votes remounts still expanded and displays the saved vote.
    fireEvent.click(screen.getByRole('button', { name: 'Pick Answer A' }));
    await screen.findByText('Vote saved: Answer A was best.');
    expect(screen.getByRole('button', { name: /Your votes/ })).toHaveAttribute('aria-expanded', 'true');
    const panelUndo = await screen.findByRole('button', { name: /Undo latest vote: secret-bravo over secret-alpha/ });

    // Undoing from Your votes clears the winner highlight and updates the comparison banner in sync.
    const cardA = screen.getByRole('region', { name: 'Answer A' });
    expect(within(cardA).getByText('Picked')).toBeTruthy();
    fireEvent.click(panelUndo);
    await screen.findByText('Vote undone.');
    expect(within(cardA).queryByText('Picked')).toBeNull();
    expect(cardA.className).not.toContain('border-port-accent');
    expect(screen.queryByRole('button', { name: 'Undo vote' })).toBeNull();
  });

  it('updates collapsed Your votes count on inline undo without triggering a lazy-violating fetch', async () => {
    const oneVoteSummary = {
      totalVotes: 1,
      latestId: 'vote-collapsed-1',
      minComparisonsToRank: 5,
      latestVote: {
        id: 'vote-collapsed-1',
        outcome: 'winner',
        winner: { backend: 'mtplx', modelId: 'secret-bravo' },
        models: [
          { backend: 'mtplx', modelId: 'secret-bravo' },
          { backend: 'mtplx', modelId: 'secret-alpha' },
        ],
        at: '2027-01-01T00:00:00.000Z',
      },
      models: [
        { backend: 'mtplx', modelId: 'secret-bravo', wins: 1, comparisons: 1, ranked: false },
        { backend: 'mtplx', modelId: 'secret-alpha', wins: 0, comparisons: 1, ranked: false },
      ],
    };
    api.recordPreferenceVote.mockResolvedValue(oneVoteSummary);
    api.getPreferenceVotes.mockResolvedValue(oneVoteSummary);
    api.deletePreferenceVote.mockResolvedValue(NONE);

    await runBlind([ALPHA, BRAVO]);
    expect(api.getPreferenceVotes).not.toHaveBeenCalled();

    // Reveal via vote, open Your votes, then collapse it so the tally body unmounts.
    fireEvent.click(screen.getByRole('button', { name: 'Pick Answer A' }));
    await screen.findByText('Vote saved: Answer A was best.');

    const votesToggle = screen.getByRole('button', { name: /Your votes/ });
    expect(votesToggle.textContent).toContain('1 vote');
    expect(api.getPreferenceVotes).not.toHaveBeenCalled();

    fireEvent.click(votesToggle);
    expect(await screen.findByText(/won 1 of 1/)).toBeTruthy();
    expect(api.getPreferenceVotes).toHaveBeenCalledTimes(1);

    fireEvent.click(votesToggle);
    expect(votesToggle).toHaveAttribute('aria-expanded', 'false');
    expect(votesToggle.textContent).toContain('1 vote');

    // Inline undo updates the collapsed tally count from the authoritative DELETE response.
    fireEvent.click(screen.getByRole('button', { name: 'Undo vote' }));
    await screen.findByText('Vote undone.');
    expect(api.deletePreferenceVote).toHaveBeenCalledWith('vote-collapsed-1', { silent: true });
    expect(votesToggle.textContent).toContain('0 votes');
    expect(votesToggle.textContent).not.toContain('1 vote');
    expect(api.getPreferenceVotes).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached collapsed Your votes count on external socket change without refetching', async () => {
    api.getPreferenceVotes.mockResolvedValue({
      ...NONE,
      totalVotes: 4,
      latestId: 'vote-4',
      models: [{ backend: 'ollama', modelId: 'example-alpha', wins: 3, comparisons: 4, ranked: false }],
    });
    renderPage();

    const votesToggle = screen.getByRole('button', { name: /Your votes/ });
    fireEvent.click(votesToggle);
    expect(await screen.findByText(/won 3 of 4/)).toBeTruthy();
    expect(api.getPreferenceVotes).toHaveBeenCalledTimes(1);

    fireEvent.click(votesToggle);
    expect(votesToggle.textContent).toContain('4 votes');

    const voteChangeListeners = socket.on.mock.calls
      .filter(([event]) => event === 'localLlm:preference-votes:changed')
      .map(([, handler]) => handler);
    expect(voteChangeListeners.length).toBeGreaterThan(0);

    act(() => {
      for (const handler of voteChangeListeners) handler({});
    });

    expect(votesToggle.textContent).not.toContain('4 votes');
    expect(votesToggle.textContent).toContain('your own blind comparisons, not benchmarks');
    expect(api.getPreferenceVotes).toHaveBeenCalledTimes(1);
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
