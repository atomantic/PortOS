import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import PostSessionResults from './PostSessionResults';
import PostSessionSummary from './PostSessionSummary';
import { usePostSession } from './usePostSession';
import { generatePostDrill, getPostRecommendations, submitPostSession } from '../../../services/apiMeatspace.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  generatePostDrill: vi.fn(),
  getPostRecommendations: vi.fn(),
  submitPostSession: vi.fn(),
  scorePostLlmDrill: vi.fn(),
  submitTrainingRun: vi.fn(),
}));
vi.mock('../../ui/Toast');

beforeEach(() => {
  vi.clearAllMocks();
  getPostRecommendations.mockResolvedValue({ recommendations: [], benchmark: { due: false } });
});

// Issue #2093 — the drill-breakdown expansion previously only ever showed
// data for LLM drills (`isLlm && isExpanded && result.evaluation`); math and
// cognitive drills rendered a dead, chevron-less button. These tests guard
// both the fix (per-question review for non-LLM drills) and the regression
// (LLM behavior stays exactly as it was).

function makeSession(overrides = {}) {
  return {
    drillResults: [
      {
        type: 'multiplication',
        score: 60,
        questions: [
          { prompt: '6 x 7', expected: 42, answered: 41, correct: false, responseMs: 2000 },
          { prompt: '3 x 3', expected: 9, answered: 9, correct: true, responseMs: 900 },
        ],
      },
      {
        type: 'word-association',
        score: 80,
        evaluation: { summary: 'Nice variety', scores: [{ score: 80, feedback: 'Good range' }] },
        responses: [{ response: 'apple, banana' }],
      },
    ],
    sessionScore: 70,
    state: 'complete',
    saveSession: vi.fn().mockResolvedValue({ id: 'session-default' }),
    isTraining: false,
    ...overrides,
  };
}

function renderResults(overrides = {}) {
  return render(
    <PostSessionResults session={makeSession({ state: 'saved', ...overrides })} conditions={{}} onSaved={() => {}} />
  );
}

describe('PostSessionResults drill breakdown', () => {
  it('opens a digit-span drill review by default', () => {
    const { container } = renderResults({
      drillResults: [{
        type: 'digit-span',
        score: 80,
        questions: [{ prompt: '123', expected: '123', answered: '123', correct: true, responseMs: 800 }],
      }],
    });

    expect(within(container.querySelector('table')).getAllByText('123')).not.toHaveLength(0);
    expect(container.querySelector('.lucide-chevron-up')).toBeInTheDocument();
    expect(container.querySelector('.lg\\:col-span-2')).toBeInTheDocument();
  });

  it('leaves non-digit-span drills collapsed by default', () => {
    const { container } = renderResults();

    expect(container.querySelector('table')).not.toBeInTheDocument();
    expect(container.querySelectorAll('.lucide-chevron-down')).toHaveLength(2);
  });

  it('renders a chevron on every drill row — including non-LLM ones (regression: dead expand affordance)', () => {
    const { container } = renderResults();
    // Both rows start collapsed, so both show ChevronDown. Previously this
    // icon was gated behind `isLlm &&`, so a math/cognitive row (like
    // "multiplication" here) rendered no chevron at all.
    expect(container.querySelectorAll('.lucide-chevron-down')).toHaveLength(2);
  });

  it('expanding a math drill row reveals its per-question review (regression for the isLlm-only gate)', () => {
    const { container } = renderResults();
    fireEvent.click(screen.getByText('Multiplication'));
    const table = within(container.querySelector('table'));
    expect(table.getByText('6 x 7')).toBeInTheDocument();
    expect(table.getByText('41')).toBeInTheDocument();
    expect(table.getByText('42')).toBeInTheDocument();
  });

  it('leads the math review with a missed-items summary', () => {
    renderResults();
    fireEvent.click(screen.getByText('Multiplication'));
    expect(screen.getByText('1 missed')).toBeInTheDocument();
  });

  it('expanding an LLM drill row still shows its evaluation, unchanged', () => {
    renderResults();
    // "Nice variety" is already visible pre-expansion (it's the row subtitle);
    // expanding adds a second copy in the evaluation block, plus the
    // per-response feedback text which only exists once expanded.
    expect(screen.getAllByText('Nice variety')).toHaveLength(1);
    fireEvent.click(screen.getByText('Word Association'));
    expect(screen.getAllByText('Nice variety')).toHaveLength(2);
    expect(screen.getByText('Good range')).toBeInTheDocument();
  });

  it('does not render the per-question table for an LLM row', () => {
    renderResults();
    fireEvent.click(screen.getByText('Word Association'));
    expect(screen.queryByText('6 x 7')).not.toBeInTheDocument();
  });

  it('surfaces wrong Schulte taps in the saved-performance summary', () => {
    renderResults({
      drillResults: [{
        type: 'schulte-table',
        score: 72,
        accuracy: 2 / 3,
        completion: 1,
        avgResponseMs: 1200,
        errorCount: 1,
        questions: [
          { prompt: '1', expected: 1, answered: 2, correct: false, responseMs: 400 },
          { prompt: '1', expected: 1, answered: 1, correct: true, responseMs: 700 },
          { prompt: '2', expected: 2, answered: 2, correct: true, responseMs: 1200 },
        ],
      }],
    });

    expect(screen.getByText(/67% acc · 1 error · 1\.2s/)).toBeInTheDocument();
  });

  it('collapses the review again on a second click', () => {
    const { container } = renderResults();
    const row = screen.getByText('Multiplication');
    fireEvent.click(row);
    expect(within(container.querySelector('table')).getByText('6 x 7')).toBeInTheDocument();
    fireEvent.click(row);
    expect(container.querySelector('table')).not.toBeInTheDocument();
  });
});

describe('PostSessionResults daily routine actions', () => {
  it('auto-saves on mount and reuses that save when continuing the daily routine', async () => {
    const saved = { id: 'session-example' };
    const saveSession = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({ saveSession })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    // Background save ran on mount without redirecting away from results.
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveSession).toHaveBeenCalledWith({});
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByText('Saved to history')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText("Continue Today's Routine"));
    });

    // Reuses the completed save without issuing a duplicate server request.
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(saved, { continueDaily: true });
  });

  it('shows a subtle status indicator while background save is in flight and stays on results after saving', async () => {
    let resolveSave;
    const saveSession = vi.fn(() => new Promise(resolve => { resolveSave = resolve; }));
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({ saveSession })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(screen.getByRole('status')).toHaveTextContent('Saving results...');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeInTheDocument();

    await act(async () => {
      resolveSave({ id: 'session-bg' });
    });

    expect(screen.getByRole('status')).toHaveTextContent('Saved to history');
    expect(onSaved).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    });
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith({ id: 'session-bg' }, { continueDaily: false });
  });

  it('shows a retryable error banner when background save fails and retries with the same runId on action click', async () => {
    sessionStorage.clear();
    generatePostDrill.mockResolvedValue({ type: 'stroop', trials: [], config: {} });
    submitPostSession
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ id: 'retried-session', score: 90, tasks: [] });

    const onSaved = vi.fn();
    function LiveRetry() {
      const session = usePostSession();
      return (
        <>
          <button onClick={() => session.startSession({ drills: [{ type: 'stroop', config: {} }] })}>Start</button>
          <button onClick={() => session.completeCognitiveDrill({
            type: 'stroop', module: 'cognitive', score: 90, accuracy: 1, avgResponseMs: 500, questions: [],
          })}>Finish</button>
          <PostSessionResults session={session} onSaved={onSaved} />
        </>
      );
    }

    render(<LiveRetry />);
    await act(async () => fireEvent.click(screen.getByText('Start')));
    await act(async () => fireEvent.click(screen.getByText('Finish')));

    expect(submitPostSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not save session/i);
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeEnabled();
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: "Continue Today's Routine" }));
    });

    expect(submitPostSession).toHaveBeenCalledTimes(2);
    expect(submitPostSession.mock.calls[0][0].id).toBeTruthy();
    expect(submitPostSession.mock.calls[1][0].id).toBe(submitPostSession.mock.calls[0][0].id);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'retried-session' }), { continueDaily: true });
  });

  it('submits only once under StrictMode double mount', async () => {
    const saveSession = vi.fn().mockResolvedValue({ id: 'strict-session' });
    await act(async () => {
      render(
        <StrictMode>
          <PostSessionResults session={makeSession({ saveSession })} conditions={{}} onSaved={() => {}} />
        </StrictMode>
      );
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
  });

  it('auto-saves lapsed sessions with recorded partial evidence on mount, shows saved status and lapsed notice, and reuses the save on Done', async () => {
    const saved = { id: 'lapsed-session', status: 'lapsed' };
    const saveSession = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({ saveSession, lapsed: true })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/saved as lapsed/i)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved to history');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(saved, { continueDaily: false });
  });

  it('preserves manual opt-in for lapsed zero-evidence attempts without auto-saving', async () => {
    const saved = { id: 'lapsed-zero', status: 'lapsed' };
    const saveSession = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({
            saveSession,
            lapsed: true,
            sessionScore: 0,
            drillResults: [{
              type: 'multiplication',
              score: 0,
              questions: [
                { prompt: '6 x 7', expected: 42, answered: null, correct: false, responseMs: 0 },
              ],
            }],
          })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(saveSession).not.toHaveBeenCalled();
    expect(screen.getByText(/no recorded answers — not auto-saved/i)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(saved, { continueDaily: false });
  });

  it('preserves manual opt-in for lapsed timed benchmarks even when partial answers exist', async () => {
    const saved = { id: 'lapsed-benchmark', status: 'lapsed' };
    const saveSession = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({
            saveSession,
            lapsed: true,
            benchmark: {
              protocolId: 'post-foundation-battery',
              protocolVersion: 1,
              scorerVersion: 'post-deterministic-v2',
              formId: 'a',
            },
          })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(saveSession).not.toHaveBeenCalled();
    expect(screen.getByText(/Benchmark paused past the time limit — not auto-saved/i)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(saved, { continueDaily: false });
  });

  it('surfaces the error banner and manual retry button when a lapsed auto-save fails', async () => {
    const saved = { id: 'lapsed-retried', status: 'lapsed' };
    const saveSession = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({ saveSession, lapsed: true })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/saved as lapsed/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not save session/i);
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
    });

    expect(saveSession).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledWith(saved, { continueDaily: false });
  });

  it('does not auto-save an on-time zero-evidence timer expiry and requires manual opt-in', async () => {
    const saved = { id: 'on-time-zero' };
    const saveSession = vi.fn().mockResolvedValue(saved);
    const onSaved = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({
            saveSession,
            lapsed: false,
            sessionScore: 0,
            drillResults: [{
              type: 'multiplication',
              score: 0,
              answeredCount: 0,
              totalCount: 2,
              questions: [
                { prompt: '6 x 7', expected: 42, answered: null, correct: false, responseMs: 0 },
                { prompt: '3 x 4', expected: 12, answered: null, correct: false, responseMs: 0 },
              ],
            }],
          })}
          conditions={{}}
          onSaved={onSaved}
        />
      );
    });

    expect(saveSession).not.toHaveBeenCalled();
    expect(screen.getByText(/No recorded answers — not auto-saved/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();
  });

  it('does not auto-save unattended on-time go-no-go or n-back runs, but auto-saves deliberate non-press go-no-go', async () => {
    const saveUnattended = vi.fn().mockResolvedValue({ id: 'unattended-gng' });
    const { unmount } = render(
      <PostSessionResults
        session={makeSession({
          saveSession: saveUnattended,
          lapsed: false,
          sessionScore: 50,
          drillResults: [{
            type: 'go-no-go',
            score: 50,
            answeredCount: 0,
            hits: 0,
            omissions: 2,
            falseAlarms: 0,
            correctRejections: 1,
            questions: [
              { index: 0, expected: 'go', answered: null, correct: false, noGo: false, responseMs: 1400 },
              { index: 1, expected: 'withhold', answered: null, correct: true, noGo: true, responseMs: 1400 },
              { index: 2, expected: 'go', answered: null, correct: false, noGo: false, responseMs: 1400 },
            ],
          }],
        })}
        conditions={{}}
        onSaved={() => {}}
      />
    );
    expect(saveUnattended).not.toHaveBeenCalled();
    expect(screen.getByText(/No recorded answers — not auto-saved/i)).toBeInTheDocument();
    unmount();

    const saveDeliberate = vi.fn().mockResolvedValue({ id: 'deliberate-gng' });
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({
            saveSession: saveDeliberate,
            lapsed: false,
            sessionScore: 75,
            drillResults: [{
              type: 'go-no-go',
              score: 75,
              answeredCount: 0,
              hits: 0,
              omissions: 0,
              falseAlarms: 0,
              correctRejections: 2,
              questions: [
                { index: 0, expected: 'withhold', answered: null, correct: true, noGo: true, responseMs: 1400 },
                { index: 1, expected: 'withhold', answered: null, correct: true, noGo: true, responseMs: 1400 },
              ],
            }],
          })}
          conditions={{}}
          onSaved={() => {}}
        />
      );
    });
    expect(saveDeliberate).toHaveBeenCalledTimes(1);
  });
});

describe('PostSessionResults estimation grading band', () => {
  // A live drill result carries its resolved `config`; a stored history task
  // carries the same map as `difficulty`. Both have to reach the review, or a
  // ✓ beside "600 / Expected 616" reads as a scoring bug.
  const estimationResult = (overrides) => ({
    type: 'estimation',
    score: 80,
    questions: [{ prompt: '925 - 309', expected: 616, answered: 600, correct: true, responseMs: 3000 }],
    ...overrides,
  });

  it('names the band from a live result config', () => {
    renderResults({ drillResults: [estimationResult({ config: { count: 5, tolerancePct: 20 } })] });
    fireEvent.click(screen.getByText('Estimation'));
    expect(screen.getByText('Within 20% counts — 2 significant figures is close enough')).toBeInTheDocument();
  });

  it('names it from a history task, whose config is stored as `difficulty`', () => {
    renderResults({ drillResults: [estimationResult({ difficulty: { count: 5, tolerancePct: 3 } })] });
    fireEvent.click(screen.getByText('Estimation'));
    expect(screen.getByText('Within 3% counts — 3 significant figures is close enough')).toBeInTheDocument();
  });
});


describe('PostSessionResults saved acknowledgement (#9459)', () => {
  it('renders the saved score, metrics, and question review identically to the History summary', async () => {
    sessionStorage.clear();
    const tasks = [{ type: 'stroop', module: 'cognitive', score: 80, accuracy: 1, avgResponseMs: 1500,
      completion: 1, questions: [{ prompt: 'Saved color', expected: 'red', answered: 'red', correct: true, responseMs: 1500 }] }];
    generatePostDrill.mockResolvedValue({ type: 'stroop', trials: [], config: {} });
    submitPostSession.mockResolvedValue({ id: 'example-session', score: 80, tasks });
    function LiveResults() {
      const session = usePostSession();
      return <>
        <button onClick={() => session.startSession({ drills: [{ type: 'stroop', config: {} }] })}>Start example</button>
        <button onClick={() => session.completeCognitiveDrill({
          type: 'stroop', module: 'cognitive', score: 100, accuracy: 1, avgResponseMs: 100,
          questions: [{ prompt: 'Local color', correct: true }],
        })}>Finish example</button>
        <PostSessionResults session={session} onSaved={() => {}} onBack={() => {}} />
      </>;
    }
    const live = render(<LiveResults />);
    await act(async () => fireEvent.click(screen.getByText('Start example')));
    await act(async () => fireEvent.click(screen.getByText('Finish example')));
    expect(submitPostSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeInTheDocument();
    expect(screen.getByText('100% acc · 1.5s')).toBeInTheDocument();
    const drillRow = screen.getByText('Stroop').closest('button');
    expect(within(drillRow).getByText('80')).toBeInTheDocument();
    fireEvent.click(drillRow);
    expect(screen.getByText('Saved color')).toBeInTheDocument();
    expect(screen.queryByText('Local color')).not.toBeInTheDocument();
    const liveTable = live.container.querySelector('table').textContent;
    live.unmount();
    const history = render(<PostSessionSummary drillResults={tasks} sessionScore={80} />);
    expect(screen.getByText('100% acc · 1.5s')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Stroop'));
    expect(history.container.querySelector('table').textContent).toBe(liveTable);
  });
});

describe('PostSessionResults untimed weak-drill practice', () => {
  it('offers Practice untimed for the lowest-scoring drill below 70% after a scored session and invokes onPracticeDrill', async () => {
    const saveSession = vi.fn().mockResolvedValue({ id: 'session-weak' });
    const onPracticeDrill = vi.fn();
    await act(async () => {
      render(
        <PostSessionResults
          session={makeSession({
            saveSession,
            drillResults: [
              { type: 'multiplication', score: 65, questions: [] },
              { type: 'applied-numeracy', score: 50, questions: [] },
              { type: 'stroop', score: 85, questions: [] },
            ],
          })}
          conditions={{}}
          onSaved={() => {}}
          onPracticeDrill={onPracticeDrill}
        />
      );
    });

    expect(screen.getByText('Applied Numeracy scored 50%')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(onPracticeDrill).toHaveBeenCalledWith(expect.objectContaining({
      type: 'applied-numeracy',
      score: 50,
    }));
  });

  it('hides Practice untimed when all drills score 70% or higher or during training runs', async () => {
    const onPracticeDrill = vi.fn();
    const { rerender } = render(
      <PostSessionResults
        session={makeSession({
          state: 'saved',
          drillResults: [
            { type: 'applied-numeracy', score: 70, questions: [] },
            { type: 'stroop', score: 90, questions: [] },
          ],
        })}
        conditions={{}}
        onSaved={() => {}}
        onPracticeDrill={onPracticeDrill}
      />
    );
    expect(screen.queryByRole('button', { name: 'Practice untimed' })).toBeNull();

    rerender(
      <PostSessionResults
        session={makeSession({
          state: 'saved',
          isTraining: true,
          drillResults: [{ type: 'applied-numeracy', score: 40, questions: [] }],
        })}
        conditions={{}}
        onSaved={() => {}}
        onPracticeDrill={onPracticeDrill}
      />
    );
    expect(screen.queryByRole('button', { name: 'Practice untimed' })).toBeNull();
  });
});

describe('PostSessionResults Foundation Benchmark CTA', () => {
  it('shows the optional Foundation Benchmark card when finished, non-benchmark, non-training, and benchmark.due is true, preserving returnPath', async () => {
    getPostRecommendations.mockResolvedValue({
      recommendations: [],
      benchmark: { due: true },
    });

    const { rerender } = render(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'saved' })}
          conditions={{}}
          returnPath="/review?view=today"
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );

    const link = await screen.findByRole('link', { name: 'Start Foundation Benchmark' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=benchmark&returnTo=%2Freview%3Fview%3Dtoday');
    expect(getPostRecommendations).toHaveBeenCalledWith(1, { silent: true });

    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'saved' })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'Start Foundation Benchmark' }))
      .toHaveAttribute('href', '/post/launcher?start=benchmark');
  });

  it('hides the Foundation Benchmark card when benchmark.due is false, fetch fails, or the run is benchmark, training, or unfinished', async () => {
    getPostRecommendations.mockResolvedValue({ recommendations: [], benchmark: { due: false } });
    const { rerender } = render(
      <MemoryRouter>
        <PostSessionResults session={makeSession({ state: 'saved' })} conditions={{}} onSaved={() => {}} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Rejecting recommendations fails closed.
    getPostRecommendations.mockRejectedValueOnce(new Error('network error'));
    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'saved', runGeneration: 2 })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getPostRecommendations).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Hidden for benchmark runs without refetching.
    getPostRecommendations.mockResolvedValue({ recommendations: [], benchmark: { due: true } });
    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({
            state: 'saved',
            runGeneration: 3,
            benchmark: { protocolId: 'post-foundation-battery', protocolVersion: 1, formId: 'a' },
          })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    expect(getPostRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Hidden for training runs without refetching.
    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'saved', runGeneration: 4, isTraining: true })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    expect(getPostRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Hidden when run is not in a finished state.
    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'drilling', runGeneration: 5 })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    expect(getPostRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();
  });

  it('hides the Foundation Benchmark card while saving, when manual save is needed, or on save error, and shows it after save succeeds', async () => {
    getPostRecommendations.mockResolvedValue({
      recommendations: [],
      benchmark: { due: true },
    });

    // Hidden while save is in flight.
    const { rerender } = render(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({ state: 'saving', runGeneration: 1 })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    expect(getPostRecommendations).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Hidden when lapsed with no recorded answers (requires manual opt-in save).
    rerender(
      <MemoryRouter>
        <PostSessionResults
          session={makeSession({
            state: 'complete',
            lapsed: true,
            drillResults: [{ type: 'multiplication', score: 0, questions: [] }],
            runGeneration: 2,
          })}
          conditions={{}}
          onSaved={() => {}}
        />
      </MemoryRouter>,
    );
    expect(getPostRecommendations).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Hidden when auto-save fails with an error; appears once a retry saves the run.
    const saveSession = vi.fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({ id: 'sess-retry' });
    const onSaved = vi.fn();
    rerender(
      <MemoryRouter>
        <PostSessionResults
          key="retry-run"
          session={makeSession({
            state: 'complete',
            runGeneration: 3,
            saveSession,
          })}
          conditions={{}}
          returnPath="/review"
          onSaved={onSaved}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    expect(getPostRecommendations).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Start Foundation Benchmark' })).toBeNull();

    // Retrying via Save Session clears the error, persists the run, and unlocks the benchmark card.
    fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
    const link = await screen.findByRole('link', { name: 'Start Foundation Benchmark' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=benchmark&returnTo=%2Freview');
    expect(getPostRecommendations).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith({ id: 'sess-retry' }, { continueDaily: false });
  });
});
