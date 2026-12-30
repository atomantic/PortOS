import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from '../../../lib/router/index.js';

// End-to-end regression through the real PostTab, usePostSession,
// PostSessionLauncher, DrillTransition, and PostSessionResults.

const api = vi.hoisted(() => ({
  generatePostDrill: vi.fn(),
  submitPostSession: vi.fn(),
  submitTrainingRun: vi.fn(),
  reportPostFunnelStep: vi.fn(),
  getPostRecommendations: vi.fn(),
}));

vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: api.reportPostFunnelStep }));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: async () => ({ activeProvider: null, providers: [] }) }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: async () => ({ timezone: 'UTC' }) }));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostConfig: async () => ({
    mentalMath: {
      enabled: true,
      drillTypes: {
        multiplication: { enabled: true, count: 1, timeLimitSec: 60 },
        powers: { enabled: true, count: 1, timeLimitSec: 60 },
      },
    },
    cognitive: { enabled: false, drillTypes: {} },
    llmDrills: { enabled: false, drillTypes: {} },
    goals: {},
  }),
  getPostSessions: async () => [],
  getPostSession: async (id) => ({ id, date: '2026-12-25', score: 92, tasks: [] }),
  getPostStats: async () => ({ currentStreak: 0 }),
  getPostReviewReps: async () => ({ reps: [] }),
  getPostRecommendations: api.getPostRecommendations,
  getMemoryItems: async () => [],
  getLearnDecks: async () => [{ id: 'deck-1', title: 'Capital Cities', cardCount: 2, dueCount: 2, learnedCount: 0 }],
  getStarterDecks: async () => [],
  getPostCognitiveProgress: async () => ({}),
  getMorseProgress: async () => ({ settings: { wpm: 18, farnsworthWpm: 12 } }),
  getPostProgress: async () => ({ series: { byDay: [] } }),
  generatePostDrill: api.generatePostDrill,
  submitPostSession: api.submitPostSession,
  submitTrainingRun: api.submitTrainingRun,
}));

const PostTab = (await import('./PostTab')).default;
await Promise.all([
  import('../post/DrillTransition'),
  import('../post/PostSessionResults'),
  import('../post/PostSessionDetail'),
  import('../post/LearnCards'),
]);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function PostShell() {
  const { tab, subtab } = useParams();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (
    <>
      <button type="button" onClick={() => navigate('/post/launcher')}>Go to launcher</button>
      <button type="button" onClick={() => navigate('/post/launcher?start=one&returnTo=%2Freview')}>Open one-drill with returnTo</button>
      <button type="button" onClick={() => navigate('/post/launcher?start=one')}>Open one-drill link</button>
      <button type="button" onClick={() => navigate('/post/learn')}>Go to learn</button>
      <PostTab tab={tab} subtab={subtab} />
      <div data-testid="loc">{pathname}{search}</div>
    </>
  );
}

async function openLauncher(initialEntry = '/post/launcher') {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/" element={<div data-testid="loc">/</div>} />
        <Route path="/review" element={<div data-testid="loc">/review</div>} />
        <Route path="/post/:tab" element={<PostShell />} />
        <Route path="/post/:tab/:subtab" element={<PostShell />} />
      </Routes>
    </MemoryRouter>,
  );
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  api.generatePostDrill.mockImplementation(async (type, config) => ({
    type,
    config,
    questions: [{ prompt: '6 × 7', expected: 42 }],
  }));
  api.submitPostSession.mockImplementation(async (body) => ({ ...body, id: 'saved-early', score: 92 }));
  api.getPostRecommendations.mockResolvedValue({ recommendations: [], benchmark: { due: false } });
});

describe('PostTab launcher resume banner and early-save transition', () => {
  it('shows the resume banner when navigating away mid-run, resumes with state intact, and discards cleanly', async () => {
    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(screen.getByText('6 × 7')).toBeInTheDocument();

    // Complete first drill to reach between-drills (1 of 2 drills completed).
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finish & save completed drills' })).toBeInTheDocument());

    const snapshotBeforeNav = JSON.parse(localStorage.getItem('post.activeRun'));
    expect(snapshotBeforeNav.drillResults).toHaveLength(1);

    // Navigate back to the launcher.
    fireEvent.click(screen.getByRole('button', { name: 'Go to launcher' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher'));

    const banner = screen.getByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/Scored/);
    expect(banner.textContent).toMatch(/1 of 2 drills completed/);

    // Resume returns to /post/session/run with the completed drill and timer anchor intact.
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(screen.getByRole('button', { name: 'Finish & save completed drills' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('post.activeRun')).runStartedAt).toBe(snapshotBeforeNav.runStartedAt);

    // Navigate back to launcher and discard: clears localStorage snapshot.
    fireEvent.click(screen.getByRole('button', { name: 'Go to launcher' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'In-progress session' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'In-progress session' })).toBeNull());
    expect(localStorage.getItem('post.activeRun')).toBeNull();
  });

  it('finishes early from DrillTransition, opens PostSessionResults, and auto-saves the completed drills', async () => {
    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));

    const finishEarlyBtn = await screen.findByRole('button', { name: 'Finish & save completed drills' });
    fireEvent.click(finishEarlyBtn);

    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(api.submitPostSession.mock.calls[0][0].tasks[0].type).toBe('multiplication');
    expect(await screen.findByText('Saved to history')).toBeInTheDocument();
  });

  it('holds ?start=one and preserves completed results when leaving while next-drill generation is deferred', async () => {
    let resolveNextDrill;
    api.generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1, timeLimitSec: 60 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockImplementationOnce((type, config) => new Promise((resolve) => {
        resolveNextDrill = () => resolve({
          type,
          config,
          questions: [{ prompt: '2^5', expected: 32 }],
        });
      }));

    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());

    // Complete drill 1 to reach between-drills.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    const continueBtn = await screen.findByRole('button', { name: /Continue/i });

    // Start generating drill 2 (enters transient `loading` state while keeping drill 1 results).
    fireEvent.click(continueBtn);
    await waitFor(() => expect(api.generatePostDrill).toHaveBeenCalledTimes(2));

    // Leave during deferred next-drill generation and open a one-drill link.
    fireEvent.click(screen.getByRole('button', { name: 'Open one-drill link' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?start=one'));
    await settle();

    // Auto-starter must be held behind confirmation; existing results stay intact.
    expect(api.generatePostDrill).toHaveBeenCalledTimes(2);
    const banner = screen.getByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/Loading next drill/);
    expect(banner.textContent).toMatch(/1 of 2 drills completed/);
    expect(screen.getByRole('alert').textContent).toMatch(/replace your saved Scored run/i);
    expect(JSON.parse(localStorage.getItem('post.activeRun')).drillResults).toHaveLength(1);

    // Resolve drill 2 generation while still on the launcher, cancel overwrite, and resume.
    await act(async () => { resolveNextDrill(); });
    await settle();
    expect(api.generatePostDrill).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher'));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(screen.getByText('2^5')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('post.activeRun')).drillResults).toHaveLength(1);
  });

  it('distinguishes a pending save and holds ?start=one until confirmed or the save finishes', async () => {
    let resolveSave;
    api.submitPostSession.mockImplementationOnce((body) => new Promise((resolve) => {
      resolveSave = () => resolve({ ...body, id: 'saved-pending', score: 95 });
    }));

    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());

    // Finish drill 1 and trigger early save so the run enters `saving`.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & save completed drills' }));
    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));

    // Open ?start=one while the save is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Open one-drill link' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?start=one'));
    await settle();

    // Must not silently overwrite the saving run; banner distinguishes pending save.
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    const banner = screen.getByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/Saving Scored run/);
    expect(banner.textContent).toMatch(/Save in progress/);
    expect(screen.getByRole('alert').textContent).toMatch(/currently saving/i);

    // Once the pending save finishes, the held ?start=one proceeds cleanly.
    await act(async () => { resolveSave(); });
    await waitFor(() => expect(api.generatePostDrill).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?start=one'));
  });

  it('preserves validated returnTo from launcher start through run and saved summary, and honors it on training completion', async () => {
    api.submitTrainingRun.mockResolvedValue({ id: 'train-1', attempts: [{ id: 'a1', drillType: 'multiplication' }] });
    await openLauncher('/post/launcher?from=dashboard&returnTo=%2F');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?returnTo=%2F'));

    // Scored run started from launcher preserves returnTo on /post/session/run and /post/session/:id.
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?returnTo=%2F'));

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & save completed drills' }));
    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/saved-early?returnTo=%2F'));
    expect(await screen.findByRole('link', { name: 'Back to Dashboard' })).toHaveAttribute('href', '/');
  });

  it('navigates training runs directly to validated returnTo on save', async () => {
    api.submitTrainingRun.mockResolvedValue({ id: 'train-return', attempts: [{ id: 'a1', drillType: 'multiplication' }] });
    await openLauncher('/post/launcher?from=review&returnTo=%2Freview');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?returnTo=%2Freview'));

    fireEvent.click(screen.getByRole('button', { name: 'Train' }));
    fireEvent.click(screen.getByRole('button', { name: 'Full Training' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?returnTo=%2Freview'));

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish and save' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/review'));
  });

  it('routes Learn Cards practice clicks during an active run to the launcher overwrite banner and returns to /post/learn after save', async () => {
    api.generatePostDrill.mockImplementation(async (type, config) => {
      if (type === 'learn-cards') {
        return {
          type: 'learn-cards',
          selfPaced: true,
          config,
          questions: [{ prompt: 'France?', expected: 'Paris', cardId: 'c1' }],
        };
      }
      return {
        type,
        config,
        questions: [
          { prompt: '6 × 7', expected: 42 },
          { prompt: '8 × 9', expected: 72 },
        ],
      };
    });
    api.submitTrainingRun.mockResolvedValue({
      id: 'learn-train-1',
      attempts: [{ id: 'a1', drillType: 'learn-cards' }],
    });

    await openLauncher();
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());

    // Leave mid-drill to Learn Cards and click Practice while the scored run is active.
    fireEvent.click(screen.getByRole('button', { name: 'Go to learn' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/learn'));

    const practiceBtn = await screen.findByRole('button', { name: /Review 2 due cards/i });
    fireEvent.click(practiceBtn);

    // Lands on launcher with overwrite confirmation banner pre-populated for the Learn Cards run.
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher'));
    expect(screen.getByRole('alert').textContent).toMatch(/replace your saved Scored run/i);

    // Confirming Replace & start launches the Learn Cards run.
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(await screen.findByText('France?')).toBeInTheDocument();

    // Complete and finish the Learn Cards training run -> returns to /post/learn.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Paris' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/learn'));
  });

  it('enables Finish and save during drill 1 after one answer and pads remaining questions as unanswered', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 3, timeLimitSec: 60 },
      questions: [
        { prompt: '6 × 7', expected: 42 },
        { prompt: '8 × 9', expected: 72 },
        { prompt: '9 × 9', expected: 81 },
      ],
    });

    await openLauncher();
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Finish and save' })).toBeNull();

    // Answer question 1 -> Finish and save appears on question 2.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    expect(await screen.findByText('8 × 9')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Finish and save' }));
    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    const savedQuestions = api.submitPostSession.mock.calls[0][0].tasks[0].questions;
    expect(savedQuestions).toHaveLength(3);
    expect(savedQuestions[0]).toMatchObject({ prompt: '6 × 7', answered: 42, correct: true });
    expect(savedQuestions.slice(1)).toEqual([
      { prompt: '8 × 9', expected: 72, answered: null, correct: false, responseMs: 0, unseen: true },
      { prompt: '9 × 9', expected: 81, answered: null, correct: false, responseMs: 0, unseen: true },
    ]);
    expect(await screen.findByText('Saved to history')).toBeInTheDocument();
  });

  it('prevents a stale idle tab from silently replacing a newer live run written in another tab', async () => {
    await openLauncher();

    // Simulate another open tab starting a live run after this tab mounted idle.
    const foreignRun = {
      runId: 'foreign-tab-run-1',
      state: 'drilling',
      drills: [{ type: 'multiplication', config: { count: 2 }, timeLimitSec: 60 }],
      currentDrillIndex: 0,
      currentDrill: {
        type: 'multiplication',
        config: { count: 2 },
        timeLimitSec: 60,
        questions: [{ prompt: '7 × 8', expected: 56 }, { prompt: '8 × 8', expected: 64 }],
      },
      currentQuestionIndex: 0,
      answers: [],
      drillResults: [],
      sessionScore: 0,
      isTraining: false,
      conditions: {},
      savedAt: Date.now(),
    };
    localStorage.setItem('post.activeRun', JSON.stringify(foreignRun));

    // Clicking Full Test in the stale tab must surface the overwrite banner instead of overwriting.
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('post.activeRun')).runId).toBe('foreign-tab-run-1');

    // Explicit overwrite proceeds and replaces the snapshot.
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(api.generatePostDrill).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(JSON.parse(localStorage.getItem('post.activeRun')).runId).not.toBe('foreign-tab-run-1');
  });

  it('offers Finish & save in the loading view after drill 1 and ignores late deferred drill resolution', async () => {
    let resolveDrill2;
    api.generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1, timeLimitSec: 60 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockImplementationOnce((type, config) => new Promise((resolve) => {
        resolveDrill2 = () => resolve({
          type,
          config,
          questions: [{ prompt: '2^5', expected: 32 }],
        });
      }));

    await openLauncher();
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    expect(await screen.findByText('6 × 7')).toBeInTheDocument();

    // Complete drill 1 -> between-drills -> advance into deferred drill-2 generation.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    // Loading view now shows Finish & save for the completed drill 1.
    expect(await screen.findByText('Loading next drill...')).toBeInTheDocument();
    const finishBtn = screen.getByRole('button', { name: 'Finish & save completed drills' });
    fireEvent.click(finishBtn);

    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(api.submitPostSession.mock.calls[0][0].tasks[0].type).toBe('multiplication');
    expect(await screen.findByText('Saved to history')).toBeInTheDocument();

    // Late resolution of drill 2 must NOT replace COMPLETE/saved results.
    await act(async () => { resolveDrill2(); });
    await settle();
    expect(screen.getByText('Saved to history')).toBeInTheDocument();
    expect(screen.queryByText('2^5')).not.toBeInTheDocument();
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);
  });

  it('finishes early during deferred loading and ignores late drill-2 rejection', async () => {
    let rejectDrill2;
    api.generatePostDrill
      .mockResolvedValueOnce({
        type: 'multiplication',
        config: { count: 1, timeLimitSec: 60 },
        questions: [{ prompt: '6 × 7', expected: 42 }],
      })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectDrill2 = reject;
      }));

    await openLauncher();
    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    expect(await screen.findByText('6 × 7')).toBeInTheDocument();

    // Complete drill 1 and enter deferred loading of drill 2.
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    expect(await screen.findByText('Loading next drill...')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save completed drills' }));

    await waitFor(() => expect(api.submitPostSession).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(api.submitPostSession.mock.calls[0][0].tasks[0].type).toBe('multiplication');
    expect(await screen.findByText('Saved to history')).toBeInTheDocument();

    // Late rejection of drill 2 must NOT revert COMPLETE/saved results or show retry state.
    await act(async () => { rejectDrill2(new Error('network boom')); });
    await settle();
    expect(screen.getByText('Saved to history')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry drill/i })).not.toBeInTheDocument();
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);
  });

  it('preserves only validated returnTo on resume and shows normal full-test results instead of auto-navigating', async () => {
    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByText('6 × 7')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open one-drill with returnTo' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?start=one&returnTo=%2Freview'));
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?returnTo=%2Freview'));

    // Complete the resumed full test and verify normal results stay on screen (no one-drill auto-navigation).
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & save completed drills' }));

    expect(await screen.findByText('Saved to history')).toBeInTheDocument();
    expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?returnTo=%2Freview');

    // Completing via Done navigates to the saved session detail while retaining returnTo.
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/saved-early?returnTo=%2Freview'));
  });

  it('shows the Foundation Benchmark card on live PostSessionResults with preserved returnTo when benchmark is due', async () => {
    api.getPostRecommendations.mockResolvedValue({ recommendations: [], benchmark: { due: true } });
    await openLauncher('/post/launcher?from=dashboard&returnTo=%2Freview');
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/launcher?returnTo=%2Freview'));

    fireEvent.click(screen.getByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run?returnTo=%2Freview'));

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish & save completed drills' }));

    const benchmarkLink = await screen.findByRole('link', { name: 'Start Foundation Benchmark' });
    expect(benchmarkLink).toHaveAttribute('href', '/post/launcher?start=benchmark&returnTo=%2Freview');
  });
});
