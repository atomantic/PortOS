import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostSession: vi.fn(),
}));

import PostSessionDetail from './PostSessionDetail';
import { getPostSession } from '../../../services/apiMeatspace.js';

const SESSION = {
  id: 'c', date: '2026-06-03', score: 70, durationMs: 60000, modules: ['mental-math'],
  tasks: [
    {
      module: 'mental-math', type: 'multiplication', score: 50,
      questions: [
        { prompt: '6 x 7', expected: 42, answered: 41, correct: false, responseMs: 2000 },
        { prompt: '3 x 3', expected: 9, answered: 9, correct: true, responseMs: 1200 },
      ],
    },
    { module: 'llm-drills', type: 'pun-wordplay', score: 64, responses: [{}] },
  ],
};

beforeEach(() => vi.clearAllMocks());

describe('PostSessionDetail (deep-linkable saved session, issue #2098)', () => {
  it('renders the saved session score and drill breakdown', async () => {
    getPostSession.mockResolvedValue(SESSION);
    render(<PostSessionDetail id="c" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('2026-06-03')).toBeTruthy());
    expect(screen.getByText('70')).toBeTruthy(); // session score
    expect(screen.getByText('Multiplication')).toBeTruthy();
  });

  it('reuses DrillQuestionReview when a non-LLM drill is expanded (preserves #2093 review)', async () => {
    getPostSession.mockResolvedValue(SESSION);
    render(<PostSessionDetail id="c" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('Multiplication')).toBeTruthy());
    // Expand the multiplication drill to reveal the per-question review.
    fireEvent.click(screen.getByText('Multiplication'));
    await waitFor(() => expect(screen.getByText('1 missed')).toBeTruthy());
    expect(screen.getByText('42')).toBeTruthy(); // the correct answer surfaced in the review
  });

  it('renders an accessible loading skeleton while fetching the session', () => {
    getPostSession.mockReturnValue(new Promise(() => {}));
    render(<PostSessionDetail id="pending" onBack={() => {}} />);
    const status = screen.getByRole('status', { name: 'Loading session summary' });
    expect(status.getAttribute('aria-busy')).toBe('true');
  });

  it('renders a not-found fallback for a stale/deleted id', async () => {
    getPostSession.mockResolvedValue(null);
    render(<PostSessionDetail id="gone" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('Session not found')).toBeTruthy());
  });

  it('renders a not-found fallback on HTTP 404', async () => {
    getPostSession.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    render(<PostSessionDetail id="gone-404" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('Session not found')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('renders ListLoadError with Retry and Back to History on 500 or network error and recovers on retry', async () => {
    getPostSession
      .mockRejectedValueOnce(Object.assign(new Error('Service unavailable'), { status: 500 }))
      .mockResolvedValueOnce(SESSION);
    const onBack = vi.fn();
    render(<PostSessionDetail id="c" onBack={onBack} />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load this session');
    expect(alert.textContent).toContain('Service unavailable');
    expect(screen.queryByText('Session not found')).toBeNull();

    const backBtn = screen.getByRole('button', { name: 'Back to History' });
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('2026-06-03')).toBeTruthy());
    expect(getPostSession).toHaveBeenCalledTimes(2);
  });

  it('omits fresh-completion actions when viewing a past session from history', async () => {
    getPostSession.mockResolvedValue(SESSION);
    const onBack = vi.fn();
    render(
      <PostSessionDetail
        id="c"
        onBack={onBack}
        onContinue={vi.fn()}
        onOpenLauncher={vi.fn()}
      />
    );
    await waitFor(() => expect(screen.getByText('2026-06-03')).toBeTruthy());
    expect(screen.queryByRole('button', { name: "Continue Today's Routine" })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open Launcher' })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Back to/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('shows Continue Today\'s Routine and Back to Dashboard when justCompleted with returnPath="/"', async () => {
    getPostSession.mockResolvedValue(SESSION);
    const onContinue = vi.fn();
    render(
      <MemoryRouter>
        <PostSessionDetail
          id="c"
          onBack={() => {}}
          returnPath="/"
          justCompleted
          onContinue={onContinue}
          onOpenLauncher={vi.fn()}
        />
      </MemoryRouter>
    );
    const continueBtn = await screen.findByRole('button', { name: "Continue Today's Routine" });
    expect(screen.getByRole('link', { name: 'Back to Dashboard' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('button', { name: 'Open Launcher' })).toBeNull();
    fireEvent.click(continueBtn);
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('shows Continue Today\'s Routine and Open Launcher when justCompleted without returnPath', async () => {
    getPostSession.mockResolvedValue(SESSION);
    const onContinue = vi.fn();
    const onOpenLauncher = vi.fn();
    render(
      <PostSessionDetail
        id="c"
        onBack={() => {}}
        justCompleted
        onContinue={onContinue}
        onOpenLauncher={onOpenLauncher}
      />
    );
    const continueBtn = await screen.findByRole('button', { name: "Continue Today's Routine" });
    const launcherBtn = screen.getByRole('button', { name: 'Open Launcher' });
    fireEvent.click(launcherBtn);
    expect(onOpenLauncher).toHaveBeenCalledTimes(1);
    fireEvent.click(continueBtn);
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });
});
