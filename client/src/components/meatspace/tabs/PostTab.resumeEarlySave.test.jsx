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
  getPostStats: async () => ({ currentStreak: 0 }),
  getPostReviewReps: async () => ({ reps: [] }),
  getPostRecommendations: async () => ({ recommendations: [] }),
  getMemoryItems: async () => [],
  getLearnDecks: async () => [],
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
]);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function PostShell() {
  const { tab, subtab } = useParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <>
      <button type="button" onClick={() => navigate('/post/launcher')}>Go to launcher</button>
      <PostTab tab={tab} subtab={subtab} />
      <div data-testid="loc">{pathname}</div>
    </>
  );
}

async function openLauncher() {
  render(
    <MemoryRouter initialEntries={['/post/launcher']}>
      <Routes>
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
});

describe('PostTab launcher resume banner and early-save transition', () => {
  it('shows the resume banner when navigating away mid-run, resumes with state intact, and discards cleanly', async () => {
    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full POST' }));
    await waitFor(() => expect(screen.getByTestId('loc').textContent).toBe('/post/session/run'));
    expect(screen.getByText('6 × 7')).toBeInTheDocument();

    // Complete first drill to reach between-drills (1 of 2 drills completed).
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enter' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finish & save completed drills' })).toBeInTheDocument());

    const snapshotBeforeNav = JSON.parse(sessionStorage.getItem('post.activeRun'));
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
    expect(JSON.parse(sessionStorage.getItem('post.activeRun')).runStartedAt).toBe(snapshotBeforeNav.runStartedAt);

    // Navigate back to launcher and discard: clears sessionStorage snapshot.
    fireEvent.click(screen.getByRole('button', { name: 'Go to launcher' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'In-progress session' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'In-progress session' })).toBeNull());
    expect(sessionStorage.getItem('post.activeRun')).toBeNull();
  });

  it('finishes early from DrillTransition, opens PostSessionResults, and auto-saves the completed drills', async () => {
    await openLauncher();

    fireEvent.click(screen.getByRole('button', { name: 'Full POST' }));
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
});
