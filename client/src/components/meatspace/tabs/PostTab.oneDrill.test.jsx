import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from '../../../lib/router/index.js';
import { buildPostLauncherLink } from '../../../lib/returnPath.js';

// `?start=one` from the prompt link to the saved result, through the real launcher,
// session hook and drill runner. Only the HTTP wrappers are stubbed.

const api = vi.hoisted(() => ({
  config: null, sessions: [], reps: [], recommendations: [], recentPractice: null,
  generatePostDrill: vi.fn(), submitPostSession: vi.fn(), submitTrainingRun: vi.fn(),
  getPostSession: vi.fn(), reportPostFunnelStep: vi.fn(),
  getPostRecommendations: vi.fn(), getPostBenchmarkProtocol: vi.fn(),
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: api.reportPostFunnelStep }));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: async () => ({ activeProvider: null, providers: [] }) }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: async () => ({ timezone: 'UTC' }) }));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostConfig: async () => api.config,
  getPostSessions: async () => api.sessions,
  getPostStats: async () => ({ currentStreak: 0 }),
  getPostReviewReps: async () => ({ reps: api.reps }),
  getPostRecommendations: api.getPostRecommendations,
  getMemoryItems: async () => [],
  getLearnDecks: async () => [],
  getPostCognitiveProgress: async () => ({}),
  getPostSession: api.getPostSession,
  getPostBenchmarkProtocol: api.getPostBenchmarkProtocol,
  generatePostDrill: api.generatePostDrill,
  submitPostSession: api.submitPostSession,
  submitTrainingRun: api.submitTrainingRun,
}));

const PostTab = (await import('./PostTab')).default;
await Promise.all([
  import('../post/PostSessionResults'), import('../post/PostSessionDetail'), import('../post/PostCognitiveDrillRunner'), import('../post/PostHistory'),
]);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

let routeNavigate;

function PostRoute() {
  const { tab, subtab } = useParams();
  const navigate = useNavigate();
  routeNavigate = navigate;
  const { pathname, search } = useLocation();
  return (
    <>
      <PostTab tab={tab} subtab={subtab} />
      <div data-testid="loc">{pathname}{search}</div>
      <button type="button" onClick={() => navigate(-1)}>browser back</button>
    </>
  );
}

const RENDER_PAGE = '/music-video/example/shots?shot=3';
const START = `/post/launcher?${new URLSearchParams({ start: 'one', from: 'render', returnTo: RENDER_PAGE })}`;
async function open(url = START) {
  const view = render(
    <MemoryRouter initialEntries={[RENDER_PAGE, url]} initialIndex={1}>
      <Routes>
        <Route path="/" element={<p>dashboard page</p>} />
        <Route path="/music-video/*" element={<p>render page</p>} />
        <Route path="/post/:tab" element={<PostRoute />} />
        <Route path="/post/:tab/:subtab" element={<PostRoute />} />
      </Routes>
    </MemoryRouter>,
  );
  await settle();
  return view;
}
const answer = async (value) => {
  fireEvent.change(screen.getByLabelText('Your answer'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
  await settle();
};
const loc = () => screen.getByTestId('loc').textContent;

const daysAgo = (days, ...types) => ({ startedAt: new Date(Date.now() - days * 86400000).toISOString(), tasks: types.map((type) => ({ type })) });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  api.config = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 10 }, powers: { enabled: true, count: 8 } } },
    llmDrills: { enabled: true, drillTypes: { 'compound-chain': { enabled: true } } },
    cognitive: { enabled: true, drillTypes: { stroop: { enabled: true, count: 20 } } },
  };
  api.sessions = [];
  api.reps = [];
  api.recommendations = [];
  api.recentPractice = null;
  api.generatePostDrill.mockImplementation(async (type, config) => ({ type, config, questions: [{ prompt: '7 × 8', expected: 56 }], trials: [] }));
  api.submitPostSession.mockImplementation(async (body) => ({ ...body, id: 'saved-run', score: 100 }));
  api.submitTrainingRun.mockImplementation(async (body) => ({ ...body, id: 'saved-training', training: true }));
  api.getPostSession.mockImplementation(async (id) => ({ id, date: '2026-05-06', score: 100, tasks: [] }));
  api.getPostRecommendations.mockImplementation(async () => ({
    recommendations: api.recommendations,
    recentPractice: api.recentPractice,
  }));
  api.getPostBenchmarkProtocol.mockResolvedValue({
    protocolId: 'post-foundation-battery',
    protocolVersion: 1,
    scorerVersion: 'post-deterministic-v2',
    nextFormId: 'b',
    forms: [
      {
        formId: 'b',
        tasks: [
          { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 7, steps: 8 }, timeLimitSec: 60 },
          { type: 'task-switching', domain: 'cognitive', config: { seed: 'post-foundation-b', count: 12 } },
        ],
      },
    ],
  });
});

describe('PostTab one-tap drill', () => {
  it('goes from the link to the first question, saves by itself and leads back to the render', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    await open();
    expect(screen.getByText('7 × 8')).toBeInTheDocument();
    expect(api.generatePostDrill.mock.calls[0].slice(0, 2)).toEqual(['multiplication', expect.objectContaining({ count: 5 })]);
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render']]);

    await answer('56');
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(loc()).toBe(`/post/session/saved-run?${new URLSearchParams({ completed: '1', returnTo: RENDER_PAGE })}`);
    expect(screen.getByRole('link', { name: 'Back to Music Video' })).toHaveAttribute('href', RENDER_PAGE);
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeInTheDocument();
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render'], ['started', 'render']]);

    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await settle();
    expect(screen.getByText('render page')).toBeInTheDocument();
  });

  it('opens a drill practiced before without its how-to card, on a browser that never showed it', async () => {
    api.config = { ...api.config, mentalMath: { enabled: false } };
    api.sessions = [daysAgo(3, 'stroop')];
    api.recommendations = [{ id: 'a', drillType: 'stroop' }];
    await open();
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('stroop');
    expect(screen.queryByRole('button', { name: 'Start drill' })).toBeNull();
  });

  it('keeps the result and offers Save when saving fails', async () => {
    api.submitPostSession.mockRejectedValueOnce(new Error('offline'));
    await open('/post/launcher?start=one&returnTo=https://example.com/');
    await answer('56');
    fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
    await settle();
    expect(loc()).toBe('/post/session/saved-run?completed=1');
    expect(screen.queryByRole('link', { name: /^Back to/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Launcher' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeInTheDocument();
  });

  it('continues today\'s routine into the next recommendation after a dashboard one-drill run', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.recommendations = [{ id: 'rec-next', deepLink: '/post/launcher', drillType: 'powers', practicedToday: false }];
    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('56');

    expect(loc()).toBe('/post/session/saved-run?completed=1&returnTo=%2F');
    expect(screen.getByRole('link', { name: 'Back to Dashboard' })).toHaveAttribute('href', '/');

    fireEvent.click(screen.getByRole('button', { name: "Continue Today's Routine" }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2F'));
    expect(api.generatePostDrill.mock.calls.at(-1)[0]).toBe('powers');
  });

  it('opens the launcher from Continue Today\'s Routine when today\'s routine is complete', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.recommendations = [{ id: 'rec-done', deepLink: '/post/launcher', practicedToday: true }];
    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('56');

    fireEvent.click(screen.getByRole('button', { name: "Continue Today's Routine" }));
    await waitFor(() => expect(loc()).toBe('/post/launcher?returnTo=%2F'));
  });

  it('navigates directly to / when clicking Back to Dashboard after a dashboard one-drill run', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('56');

    fireEvent.click(screen.getByRole('link', { name: 'Back to Dashboard' }));
    await settle();
    expect(screen.getByText('dashboard page')).toBeInTheDocument();
  });

  it('does not pull back into POST when Continue recommendations resolve after leaving for the dashboard', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('56');

    let resolveRecs;
    api.getPostRecommendations.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRecs = resolve;
    }));

    fireEvent.click(screen.getByRole('button', { name: "Continue Today's Routine" }));
    await waitFor(() => expect(api.getPostRecommendations).toHaveBeenCalledWith(2));

    fireEvent.click(screen.getByRole('link', { name: 'Back to Dashboard' }));
    await settle();
    expect(screen.getByText('dashboard page')).toBeInTheDocument();

    resolveRecs({
      recommendations: [{ id: 'rec-next', deepLink: '/post/launcher', drillType: 'powers', practicedToday: false }],
    });
    await settle();

    expect(screen.getByText('dashboard page')).toBeInTheDocument();
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
  });

  it('omits continuation bar when opening a past session without completed=1 and returns to history on back', async () => {
    await open('/post/session/past-run');
    expect(screen.getByText('2026-05-06')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Continue Today's Routine" })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Back to/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(loc()).toBe('/post/history'));
  });

  it.each([
    ['a drill is still being made', () => api.generatePostDrill, async () => {}],
    ['the result is still being saved', () => api.submitPostSession, () => answer('56')],
  ])('does not pull back someone who leaves while %s', async (_why, request, proceed) => {
    let finish;
    const reply = request().getMockImplementation();
    request().mockImplementation((...args) => new Promise((resolve) => { finish = () => resolve(reply(...args)); }));
    await open();
    await proceed();
    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await settle();
    finish();
    await settle();
    expect(screen.getByText('render page')).toBeInTheDocument();
    expect(request()).toHaveBeenCalledTimes(1);
  });

  it('preserves manual opt-in when time ran out with zero recorded answers while the page was closed', async () => {
    const { unmount } = await open();
    unmount();
    const run = JSON.parse(localStorage.getItem('post.activeRun'));
    localStorage.setItem('post.activeRun', JSON.stringify({ ...run, drillStartedAt: Date.now() - 3600000 }));
    await open('/post/session/run?start=one');
    expect(api.submitPostSession).not.toHaveBeenCalled();
    expect(screen.getByText(/no recorded answers — not auto-saved/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();
  });

  it('auto-saves with explicit lapsed status when partial answers were recorded before time ran out', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '7 × 8', expected: 56 },
        { prompt: '6 × 9', expected: 54 },
      ],
      trials: [],
    });
    const { unmount } = await open();
    await answer('56');
    unmount();
    const run = JSON.parse(localStorage.getItem('post.activeRun'));
    localStorage.setItem('post.activeRun', JSON.stringify({ ...run, drillStartedAt: Date.now() - 3600000 }));
    await open('/post/session/run?start=one');
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);
    expect(api.submitPostSession.mock.calls[0][0]).toMatchObject({ status: 'lapsed' });
    expect(api.submitPostSession.mock.calls[0][0].tasks).toHaveLength(1);
    expect(loc()).toBe('/post/session/saved-run?completed=1');
  });

  it('does not auto-submit a lapsed timed benchmark restored after time ran out', async () => {
    api.getPostBenchmarkProtocol.mockResolvedValueOnce({
      protocolId: 'post-foundation-battery',
      protocolVersion: 1,
      scorerVersion: 'post-deterministic-v2',
      nextFormId: 'b',
      forms: [
        {
          formId: 'b',
          tasks: [
            { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 7, steps: 2 }, timeLimitSec: 60 },
          ],
        },
      ],
    });
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'doubling-chain',
      config: { startValue: 7, steps: 2 },
      questions: [
        { prompt: '7 × 2', expected: 14 },
        { prompt: '14 × 2', expected: 28 },
      ],
      trials: [],
    });
    const { unmount } = await open('/post/launcher?start=benchmark');
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    await answer('14');
    unmount();
    const run = JSON.parse(localStorage.getItem('post.activeRun'));
    localStorage.setItem('post.activeRun', JSON.stringify({ ...run, drillStartedAt: Date.now() - 3600000 }));
    await open('/post/session/run');
    expect(api.submitPostSession).not.toHaveBeenCalled();
    expect(screen.getByText(/Benchmark paused past the time limit — not auto-saved/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Session' })).toBeInTheDocument();
  });

  it('opens the launcher when no drill can run while stripping start=one and preserving returnTo', async () => {
    api.config = { ...api.config, mentalMath: { enabled: false }, cognitive: { enabled: false } };
    await open();
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    expect(loc()).toBe(`/post/launcher?${new URLSearchParams({ returnTo: RENDER_PAGE })}`);
  });

  it.each([
    ['a due review before anything else', () => {
      api.sessions = [daysAgo(1, 'stroop')];
      api.reps = [{ skillId: 'powers:2', label: 'Powers of 2', type: 'powers', config: { count: 5, review: true, reviewSkillId: 'powers:2' } }];
    }, 'powers'],
    ['the drill not practiced lately, however often the others were', () => {
      api.sessions = [daysAgo(20, 'stroop'), ...[...Array(5)].map(() => daysAgo(1, 'multiplication', 'powers'))];
      api.recentPractice = { dayKey: '2026-05-06', drillTypes: ['multiplication', 'powers'], memoryItemIds: [] };
    }, 'stroop'],
    ['the first recommended drill without history', () => {
      api.recommendations = [{ id: 'a', drillType: 'compound-chain' }, { id: 'b', drillType: 'powers' }, { id: 'default:full-post' }];
    }, 'powers'],
    ['a drill that needs no how-to card without history', () => {
      api.recommendations = [{ id: 'a', drillType: 'stroop' }];
    }, 'multiplication'],
  ])('picks %s', async (_why, arrange, type) => {
    arrange();
    await open();
    expect(api.generatePostDrill.mock.calls.map(([picked]) => picked)).toEqual([type]);
  });

  it('starts the fixed benchmark once for ?start=benchmark and clears the query param so Back does not restart it', async () => {
    await open('/post/launcher?start=benchmark');
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('doubling-chain');

    // Navigating back lands on /post/launcher (query param replaced), not ?start=benchmark.
    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await settle();
    expect(loc()).toBe('/post/launcher');
    expect(api.getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);
  });

  it('excludes a top benchmark-due rec from one-drill selection and Continue Today\'s Routine after a daily drill', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.recommendations = [
      {
        id: 'benchmark:foundation',
        kind: 'benchmark-due',
        title: 'Run baseline benchmark',
        deepLink: '/post/launcher?start=benchmark',
        drillType: null,
        practicedToday: false,
      },
      {
        id: 'weak-skill:powers',
        kind: 'weak-skill',
        title: 'Shore up Powers',
        deepLink: '/post/launcher',
        drillType: 'powers',
        practicedToday: false,
      },
    ];
    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    // One-drill selects the regular daily drill, never launching the benchmark battery.
    expect(api.getPostBenchmarkProtocol).not.toHaveBeenCalled();
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('powers');

    await answer('56');
    expect(loc()).toBe('/post/session/saved-run?completed=1&returnTo=%2F');

    // Pressing Continue Today's Routine skips benchmark:foundation and continues to the regular drill.
    fireEvent.click(screen.getByRole('button', { name: "Continue Today's Routine" }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2F'));
    expect(api.getPostBenchmarkProtocol).not.toHaveBeenCalled();
    expect(api.generatePostDrill.mock.calls.at(-1)[0]).toBe('powers');
  });

  it('guards ?start=benchmark with inline overwrite confirmation when an active run is already in progress', async () => {
    // Seed an active in-progress run in localStorage before opening ?start=benchmark.
    localStorage.setItem('post.activeRun', JSON.stringify({
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));

    await open('/post/launcher?start=benchmark');
    const banner = await screen.findByRole('region', { name: 'In-progress session' });
    expect(banner.textContent).toMatch(/1 of 2 drills completed/);
    expect(screen.getByRole('alert').textContent).toMatch(/replace your saved Scored run/i);
    expect(api.getPostBenchmarkProtocol).not.toHaveBeenCalled();

    // Confirming overwrite consumes ?start=benchmark and starts the benchmark battery.
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('doubling-chain');
  });

  it('ignores a deferred benchmark protocol response when same-page ?start=one navigation supersedes it before drill generation finishes', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.recommendations = [
      {
        id: 'benchmark:foundation',
        kind: 'benchmark-due',
        title: 'Run baseline benchmark',
        deepLink: '/post/launcher?start=benchmark',
        drillType: null,
        practicedToday: false,
      },
      {
        id: 'weak-skill:powers',
        kind: 'weak-skill',
        title: 'Shore up Powers',
        deepLink: '/post/launcher',
        drillType: 'powers',
        practicedToday: false,
      },
    ];

    let resolveProtocol;
    api.getPostBenchmarkProtocol.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProtocol = resolve;
    }));
    let resolveDrill;
    api.generatePostDrill.mockImplementationOnce((type, config) => new Promise((resolve) => {
      resolveDrill = () => resolve({ type, config, questions: [{ prompt: '2^5', expected: 32 }], trials: [] });
    }));

    await open('/post/launcher');
    await waitFor(() => expect(screen.getByText('Start: Run baseline benchmark')).toBeInTheDocument());

    // Start a slow benchmark launch, then navigate same-page to ?start=one while the launcher stays mounted.
    fireEvent.click(screen.getByText('Start: Run baseline benchmark'));
    expect(api.getPostBenchmarkProtocol).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    await act(async () => {
      routeNavigate('/post/launcher?start=one');
    });
    await waitFor(() => expect(api.generatePostDrill).toHaveBeenCalledTimes(1));
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('powers');

    // Resolve the stale benchmark protocol BEFORE one-drill generation finishes.
    await act(async () => {
      resolveProtocol({
        protocolId: 'post-foundation-battery',
        protocolVersion: 1,
        scorerVersion: 'post-deterministic-v2',
        nextFormId: 'b',
        forms: [
          {
            formId: 'b',
            tasks: [
              { type: 'doubling-chain', domain: 'mental-math', config: { startValue: 7, steps: 8 }, timeLimitSec: 60 },
              { type: 'task-switching', domain: 'cognitive', config: { seed: 'post-foundation-b', count: 12 } },
            ],
          },
        ],
      });
    });
    await settle();

    // The stale benchmark must be ignored and must not kick off its own drill generation.
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);

    // Finish generating the requested one-drill and verify only that run opens.
    await act(async () => {
      resolveDrill();
    });
    await waitFor(() => expect(loc()).toBe('/post/session/run?start=one'));
    expect(screen.getByText('2^5')).toBeInTheDocument();
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('powers');
  });

  it('offers Practice untimed on PostSessionDetail after a weak one-tap drill and records a training entry on completion', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.submitPostSession.mockResolvedValueOnce({
      id: 'weak-run',
      score: 0,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 0, difficulty: { count: 5, review: true, reviewSkillId: 'mult:7x8' } }],
    });
    api.getPostSession.mockResolvedValueOnce({
      id: 'weak-run',
      date: '2026-12-26',
      score: 0,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 0, difficulty: { count: 5, review: true, reviewSkillId: 'mult:7x8' } }],
    });

    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('55'); // wrong answer -> 0%

    expect(loc()).toBe('/post/session/weak-run?completed=1&returnTo=%2F');
    expect(await screen.findByText('Multiplication scored 0%')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Dashboard' })).toHaveAttribute('href', '/');

    fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2F'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(2);
    expect(api.generatePostDrill.mock.calls[1].slice(0, 2)).toEqual(['multiplication', { count: 5 }]);

    // Complete the untimed training run (immediate feedback + Next) and verify a training entry is submitted.
    expect(screen.getByText(/Multiplication — Training/)).toBeInTheDocument();
    await answer('56');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
  });

  it('omits Practice untimed on PostSessionDetail when a one-tap drill scores 70% or higher', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.getPostSession.mockResolvedValueOnce({
      id: 'saved-run',
      date: '2026-12-26',
      score: 100,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 100, difficulty: { count: 5 } }],
    });

    await open('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    await answer('56');

    expect(loc()).toBe('/post/session/saved-run?completed=1&returnTo=%2F');
    await screen.findByRole('button', { name: "Continue Today's Routine" });
    expect(screen.queryByRole('button', { name: 'Practice untimed' })).toBeNull();
  });

  it('shows Open Launcher and Continue Today\'s Routine with no Back to link after a wait-time offer drill', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    api.getPostSession.mockResolvedValueOnce({
      id: 'saved-run',
      date: '2026-12-26',
      score: 60,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 60, difficulty: { count: 5 } }],
    });

    await open('/post/launcher?start=one&from=render');
    await answer('55');

    expect(loc()).toBe('/post/session/saved-run?completed=1');
    expect(await screen.findByText('Multiplication scored 60%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Launcher' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Continue Today's Routine" })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Back to/ })).toBeNull();
  });

  it('launches untimed practice from a weak past session opened from History without showing routine buttons', async () => {
    api.getPostSession.mockResolvedValueOnce({
      id: 'history-weak',
      date: '2026-12-20',
      score: 40,
      tasks: [{ type: 'powers', module: 'mental-math', score: 40, difficulty: { count: 6 } }],
    });

    await open('/post/session/history-weak');
    expect(await screen.findByText('Powers scored 40%')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Continue Today's Routine" })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open Launcher' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.generatePostDrill).toHaveBeenCalledWith('powers', { count: 6 }, undefined, undefined, expect.anything());
  });

  it('uses saved task config instead of an unrelated active same-type drill and retains replacement confirmation', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));
    api.getPostSession.mockResolvedValueOnce({
      id: 'history-weak-mult',
      date: '2026-12-20',
      score: 40,
      tasks: [{ type: 'multiplication', module: 'mental-math', score: 40, difficulty: { count: 6 } }],
    });

    await open('/post/session/history-weak-mult');
    expect(await screen.findByText('Multiplication scored 40%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher'));
    expect(await screen.findByRole('region', { name: 'In-progress session' })).toBeInTheDocument();
    expect(screen.getByRole('alert').textContent).toMatch(/replace your saved Scored run/i);
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill).toHaveBeenCalledWith('multiplication', { count: 6 }, undefined, undefined, expect.anything());
  });

  it('uses saved memory item and provider settings and confirms before replacing an unsaved complete run', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      state: 'complete',
      drills: [
        {
          type: 'pun-wordplay',
          domain: 'llm-drills',
          config: { count: 1 },
          providerId: 'active-provider',
          model: 'active-model',
          timeLimitSec: 90,
        },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'pun-wordplay', domain: 'llm-drills', score: 85 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));
    api.getPostSession.mockResolvedValueOnce({
      id: 'history-weak-llm',
      date: '2026-12-20',
      score: 45,
      tasks: [{
        type: 'pun-wordplay',
        module: 'llm-drills',
        score: 45,
        difficulty: { count: 4 },
        providerId: 'saved-provider',
        model: 'saved-model',
      }],
    });

    await open('/post/session/history-weak-llm');
    expect(await screen.findByText('Pun & Wordplay scored 45%')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher'));
    expect(await screen.findByRole('region', { name: 'In-progress session' })).toBeInTheDocument();
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill).toHaveBeenCalledWith(
      'pun-wordplay',
      { count: 4 },
      'saved-provider',
      'saved-model',
      expect.anything(),
    );
  });

  it('uses saved memoryItemId instead of an unrelated active memory-recall drill', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      state: 'between-drills',
      drills: [
        { type: 'memory-recall', domain: 'memory', config: { memoryItemId: 'active-item', count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'memory-recall', domain: 'memory', memoryItemId: 'active-item', score: 90 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));
    api.getPostSession.mockResolvedValueOnce({
      id: 'history-weak-memory',
      date: '2026-12-20',
      score: 50,
      tasks: [{
        type: 'memory-recall',
        module: 'memory',
        score: 50,
        memoryItemId: 'saved-item',
        difficulty: { count: 6 },
      }],
    });

    await open('/post/session/history-weak-memory');
    expect(await screen.findByRole('button', { name: 'Practice untimed' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Practice untimed' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher'));
    expect(await screen.findByRole('region', { name: 'In-progress session' })).toBeInTheDocument();
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill).toHaveBeenCalledWith(
      'memory-recall',
      { count: 6, memoryItemId: 'saved-item' },
      undefined,
      undefined,
      expect.anything(),
    );
  });

  it('guards ?start=one with inline overwrite confirmation, preserves returnTo on replace, and defers started until first answer', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: 'active-run-1',
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));
    api.sessions = [daysAgo(3, 'multiplication')];

    await open('/post/launcher?start=one&from=render&returnTo=%2Fmusic-video%2Fexample%2Fshots');
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    expect(loc()).toBe('/post/launcher?start=one&returnTo=%2Fmusic-video%2Fexample%2Fshots');
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render']]);

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?start=one&returnTo=%2Fmusic-video%2Fexample%2Fshots'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render']]);

    await answer('56');
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render'], ['started', 'render']]);
    expect(loc()).toBe('/post/session/saved-run?completed=1&returnTo=%2Fmusic-video%2Fexample%2Fshots');
  });

  it('strips start=one while preserving returnTo when cancelling ?start=one overwrite confirmation', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: 'active-run-2',
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));
    api.sessions = [daysAgo(3, 'multiplication')];

    await open('/post/launcher?start=one&from=render&returnTo=%2Fmusic-video%2Fexample%2Fshots');
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher?returnTo=%2Fmusic-video%2Fexample%2Fshots'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render']]);
  });

  it('detects a cross-tab active run via syncFromStorage in handleStartOne and preserves pendingStart and returnTo', async () => {
    api.sessions = [daysAgo(3, 'multiplication')];
    let resolveRecs;
    api.getPostRecommendations.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRecs = resolve;
    }));

    await open('/post/launcher?start=one&from=render&returnTo=%2Fmusic-video%2Fexample%2Fshots');

    // Another tab writes an active run while launcher drill sources are still settling.
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: 'other-tab-run',
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));

    await act(async () => {
      resolveRecs({ recommendations: [], recentPractice: null });
    });
    await settle();

    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    expect(loc()).toBe('/post/launcher?start=one&returnTo=%2Fmusic-video%2Fexample%2Fshots');
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?start=one&returnTo=%2Fmusic-video%2Fexample%2Fshots'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['opened', 'render']]);
  });

  it('defers direct started reporting until the first submitted answer on a direct launcher start', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'multiplication',
      config: { count: 2 },
      questions: [
        { prompt: '7 × 8', expected: 56 },
        { prompt: '6 × 9', expected: 54 },
      ],
      trials: [],
    });

    await open('/post/launcher');
    fireEvent.click(await screen.findByRole('button', { name: 'Full Test' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run'));
    expect(api.reportPostFunnelStep).not.toHaveBeenCalled();

    await answer('56');
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['started']]);

    await answer('54');
    expect(api.reportPostFunnelStep.mock.calls).toEqual([['started']]);
  });

  it('starts an untimed drill once for ?mode=train&drill=applied-numeracy, clears drill from URL, logs training, and returns to /post/explore', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'applied-numeracy',
      config: { count: 1 },
      questions: [{ prompt: '10% of 200', expected: 20 }],
      trials: [],
    });

    await open('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('applied-numeracy');
    expect(screen.getByText(/Applied Numeracy — Training/)).toBeInTheDocument();

    // Going Back lands on /post/launcher?mode=train&returnTo=... (drill cleared) and does not restart the drill.
    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await settle();
    expect(loc()).toBe('/post/launcher?mode=train&returnTo=%2Fpost%2Fexplore');
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Train' })).toHaveAttribute('aria-pressed', 'true');

    // Resume, answer in untimed training mode, log training, and return to /post/explore.
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    fireEvent.change(screen.getByLabelText('Your numeric answer'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(loc()).toBe('/post/explore'));
  });

  it('guards ?mode=train&drill=<type> with overwrite confirmation when an active run exists and clears drill on confirm or cancel', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: 'active-run-train-guard',
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));

    const { unmount } = await open('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    // Cancelling clears `drill` while preserving `mode=train` and `returnTo`.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher?mode=train&returnTo=%2Fpost%2Fexplore'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    unmount();

    // Confirming overwrite replaces the active run with the requested untimed drill.
    await open('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('applied-numeracy');
  });

  it('launches the exact untimed drill and logs training-only when opened via buildPostLauncherLink({ mode: train, drill, returnTo })', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'applied-numeracy',
      config: { count: 1 },
      questions: [{ prompt: '15% of 200', expected: 30 }],
      trials: [],
    });

    const url = buildPostLauncherLink({
      mode: 'train',
      drill: 'applied-numeracy',
      returnTo: '/post/explore',
    });
    expect(url).toBe('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');

    await open(url);
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('applied-numeracy');
    expect(screen.getByText(/Applied Numeracy — Training/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your numeric answer'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(loc()).toBe('/post/explore'));
  });

  it('prioritizes the requested untimed drill on conflicting ?start=one&mode=train&drill=<type> deep links and clears both intents so Back/reload never launches scored work', async () => {
    api.generatePostDrill.mockResolvedValueOnce({
      type: 'applied-numeracy',
      config: { count: 1 },
      questions: [{ prompt: '25% of 80', expected: 20 }],
      trials: [],
    });

    await open('/post/launcher?start=one&mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);
    expect(api.generatePostDrill.mock.calls[0][0]).toBe('applied-numeracy');
    expect(screen.getByText(/Applied Numeracy — Training/)).toBeInTheDocument();

    // Back lands on /post/launcher with BOTH `drill` and `start` stripped, so neither intent replays.
    fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
    await settle();
    expect(loc()).toBe('/post/launcher?mode=train&returnTo=%2Fpost%2Fexplore');
    expect(api.generatePostDrill).toHaveBeenCalledTimes(1);

    // Resuming and completing logs training only and never submits a scored session.
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(loc()).toBe('/post/session/run?returnTo=%2Fpost%2Fexplore'));
    fireEvent.change(screen.getByLabelText('Your numeric answer'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.submitTrainingRun).toHaveBeenCalledTimes(1));
    expect(api.submitPostSession).not.toHaveBeenCalled();
  });

  it('clears both drill and conflicting start=one when cancelling overwrite on a conflicting deep link', async () => {
    localStorage.setItem('post.activeRun', JSON.stringify({
      runId: 'active-run-conflict-cancel',
      state: 'between-drills',
      drills: [
        { type: 'multiplication', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
        { type: 'powers', domain: 'mental-math', config: { count: 1 }, timeLimitSec: 60 },
      ],
      currentDrillIndex: 0,
      drillResults: [{ type: 'multiplication', domain: 'mental-math', score: 90, accuracy: 1 }],
      isTraining: false,
      benchmark: null,
      runStartedAt: new Date().toISOString(),
    }));

    await open('/post/launcher?start=one&mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(await screen.findByRole('alert')).toHaveTextContent(/replace your saved Scored run/i);
    expect(api.generatePostDrill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(loc()).toBe('/post/launcher?mode=train&returnTo=%2Fpost%2Fexplore'));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.generatePostDrill).not.toHaveBeenCalled();
    expect(api.submitPostSession).not.toHaveBeenCalled();
  });
});
