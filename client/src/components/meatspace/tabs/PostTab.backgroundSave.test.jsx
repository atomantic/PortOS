import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from '../../../lib/router/index.js';

// End-to-end regression through the real PostTab, usePostSession, PostSessionLauncher,
// PostDrillRunner, and PostSessionResults: complete session A so its background save
// starts automatically, navigate to the POST launcher and start session B before A's
// request returns, then settle (resolve or reject) A. Session B and its live snapshot
// must remain completely intact.

const api = vi.hoisted(() => ({
  config: null,
  sessions: [],
  reps: [],
  recommendations: [],
  generatePostDrill: vi.fn(),
  submitPostSession: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: api.reportPostFunnelStep }));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: async () => ({ activeProvider: null, providers: [] }) }));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: async () => ({ timezone: 'UTC' }) }));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostConfig: async () => api.config,
  getPostSessions: async () => api.sessions,
  getPostStats: async () => ({ currentStreak: 0 }),
  getPostReviewReps: async () => ({ reps: api.reps }),
  getPostRecommendations: async () => ({ recommendations: api.recommendations }),
  getMemoryItems: async () => [],
  getLearnDecks: async () => [],
  getPostCognitiveProgress: async () => ({}),
  getPostSession: async (id) => ({ id, date: '2026-05-06', score: 100, tasks: [] }),
  generatePostDrill: api.generatePostDrill,
  submitPostSession: api.submitPostSession,
}));

const PostTab = (await import('./PostTab')).default;
await Promise.all([
  import('../post/PostSessionResults'),
  import('../post/PostSessionDetail'),
]);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

// Mirrors the app's persistent POST nav shell where PostTab stays mounted across
// /post/session/run and /post/launcher transitions.
function PostShell() {
  const { tab, subtab } = useParams();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (
    <>
      <button type="button" onClick={() => navigate('/post/launcher')}>POST Launcher Nav</button>
      <PostTab tab={tab} subtab={subtab} />
      <div data-testid="loc">{pathname}{search}</div>
    </>
  );
}

async function openPost(initialUrl = '/post/launcher') {
  render(
    <MemoryRouter initialEntries={[initialUrl]}>
      <Routes>
        <Route path="/post/:tab" element={<PostShell />} />
        <Route path="/post/:tab/:subtab" element={<PostShell />} />
      </Routes>
    </MemoryRouter>,
  );
  await settle();
}

const answer = async (value) => {
  fireEvent.change(screen.getByLabelText('Your answer'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
  await settle();
};

const loc = () => screen.getByTestId('loc').textContent;

beforeEach(() => {
  vi.clearAllMocks();
  api.generatePostDrill.mockReset();
  api.submitPostSession.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  api.config = {
    mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: true, count: 1 } } },
  };
  api.sessions = [];
  api.reps = [];
  api.recommendations = [];
});

describe('PostTab background save run-generation guard', () => {
  it.each([
    ['resolves', (resolve, body) => resolve({ ...body, id: body.id || 'session-a', score: 100 })],
    ['rejects', (_resolve, _body, reject) => reject(new Error('network timeout'))],
  ])('keeps session B and its snapshot intact when session A background save %s late', async (_outcome, settleA) => {
    api.generatePostDrill
      .mockResolvedValueOnce({ type: 'multiplication', config: { count: 1 }, questions: [{ prompt: '6 × 7', expected: 42 }] })
      .mockResolvedValueOnce({ type: 'multiplication', config: { count: 1 }, questions: [{ prompt: '9 × 8', expected: 72 }] });

    let settleSubmitA;
    api.submitPostSession.mockImplementationOnce((body) => new Promise((resolve, reject) => {
      settleSubmitA = () => settleA(resolve, body, reject);
    }));

    await openPost('/post/launcher');

    // Start standard session A from the launcher.
    fireEvent.click(screen.getByRole('button', { name: 'Full Brain Training' }));
    await settle();
    expect(loc()).toBe('/post/session/run');
    expect(screen.getByText('6 × 7')).toBeInTheDocument();

    // Complete session A; background save starts automatically on results mount.
    await answer('42');
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);
    const runIdA = api.submitPostSession.mock.calls[0][0].id;
    expect(screen.getByRole('status')).toHaveTextContent('Saving results...');

    // Click the POST launcher nav while A's save is still in flight, keeping PostTab mounted.
    fireEvent.click(screen.getByRole('button', { name: 'POST Launcher Nav' }));
    await settle();
    expect(loc()).toBe('/post/launcher');

    // Start session B on the launcher before A's request returns (confirming past the pending-save guard).
    fireEvent.click(screen.getByRole('button', { name: 'Full Brain Training' }));
    expect(screen.getByRole('alert').textContent).toMatch(/currently saving/i);
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await settle();
    expect(loc()).toBe('/post/session/run');
    expect(screen.getByText('9 × 8')).toBeInTheDocument();

    const snapshotBefore = JSON.parse(sessionStorage.getItem('post.activeRun'));
    expect(snapshotBefore).toMatchObject({ state: 'drilling' });
    expect(snapshotBefore.runId).toBeTruthy();
    expect(snapshotBefore.runId).not.toBe(runIdA);

    // Settle session A's deferred background save; B's live drill and snapshot must stay intact.
    settleSubmitA();
    await settle();

    expect(loc()).toBe('/post/session/run');
    expect(screen.getByText('9 × 8')).toBeInTheDocument();
    expect(screen.queryByText('Saved to history')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    const snapshotAfter = JSON.parse(sessionStorage.getItem('post.activeRun'));
    expect(snapshotAfter).toMatchObject({
      runId: snapshotBefore.runId,
      state: 'drilling',
    });
    expect(snapshotAfter.currentDrill.questions[0].prompt).toBe('9 × 8');
  });

  it('does not auto-navigate or reset session B when a one-drill session A save resolves late', async () => {
    api.generatePostDrill
      .mockResolvedValueOnce({ type: 'multiplication', config: { count: 1 }, questions: [{ prompt: '3 × 4', expected: 12 }] })
      .mockResolvedValueOnce({ type: 'multiplication', config: { count: 1 }, questions: [{ prompt: '11 × 12', expected: 132 }] });

    let resolveSubmitA;
    api.submitPostSession.mockImplementationOnce((body) => new Promise((resolve) => {
      resolveSubmitA = () => resolve({ ...body, id: 'one-drill-a', score: 100 });
    }));

    await openPost('/post/launcher?start=one');
    expect(loc()).toBe('/post/session/run?start=one');
    expect(screen.getByText('3 × 4')).toBeInTheDocument();

    await answer('12');
    expect(api.submitPostSession).toHaveBeenCalledTimes(1);

    // Navigate to launcher and start session B before A's one-drill auto-save resolves.
    fireEvent.click(screen.getByRole('button', { name: 'POST Launcher Nav' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Full Brain Training' }));
    expect(screen.getByRole('alert').textContent).toMatch(/currently saving/i);
    fireEvent.click(screen.getByRole('button', { name: 'Replace & start' }));
    await settle();
    expect(loc()).toBe('/post/session/run');
    expect(screen.getByText('11 × 12')).toBeInTheDocument();

    const snapshotBefore = JSON.parse(sessionStorage.getItem('post.activeRun'));
    expect(snapshotBefore.state).toBe('drilling');

    resolveSubmitA();
    await settle();

    expect(loc()).toBe('/post/session/run');
    expect(screen.getByText('11 × 12')).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('post.activeRun'))).toMatchObject({
      runId: snapshotBefore.runId,
      state: 'drilling',
    });
  });
});
