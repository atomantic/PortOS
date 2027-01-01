import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiPipeline', () => ({
  getIssueJudge: vi.fn(),
  judgeIssue: vi.fn(),
}));
vi.mock('../ui/Toast');

import { getIssueJudge, judgeIssue } from '../../services/apiPipeline';
import IssueJudgePanel from './IssueJudgePanel';

const proseIssue = (text = 'Some drafted prose.') => ({
  id: 'iss-1',
  stages: { prose: { output: text } },
});

const completeJudge = (over = {}) => ({
  status: 'complete',
  overall: 7,
  slopPenalty: 1.5,
  qualityScore: 5.5,
  sceneVsSummaryRatio: 0.7,
  oneLineVerdict: 'Tighten the middle.',
  dimensions: { voiceAdherence: { score: 6, weakestMoment: 'flat', fix: 'vary rhythm' } },
  topRevisions: ['cut the exposition'],
  weakestSentences: ['a weak line'],
  strongestSentences: ['a strong line'],
  completedAt: new Date().toISOString(),
  stale: false,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  getIssueJudge.mockResolvedValue(null);
  judgeIssue.mockResolvedValue(completeJudge());
});

describe('IssueJudgePanel', () => {
  it('renders nothing when no text stage has content', async () => {
    const { container } = render(<IssueJudgePanel issue={{ id: 'iss-x', stages: {} }} stageId="prose" />);
    expect(container.firstChild).toBeNull();
    // Drain the mount getIssueJudge fetch inside act so its state update
    // can't land outside it after the test body.
    await act(async () => {});
  });

  it('shows the not-judged state then the quality chip after a stored score loads', async () => {
    getIssueJudge.mockResolvedValue(completeJudge());
    render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('5.5')).toBeInTheDocument());
    expect(screen.getByText('Quality judge')).toBeInTheDocument();
  });

  it('dispatches judgeIssue with the resolved stage on click and shows the result', async () => {
    // The panel reads again after the verdict lands, and the server has saved it by then.
    getIssueJudge.mockResolvedValueOnce(null).mockResolvedValue(completeJudge());
    render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText(/Judge quality/)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Judge quality/));
    await waitFor(() => expect(judgeIssue).toHaveBeenCalledWith(
      'iss-1', { stageId: 'prose', force: true }, { silent: true },
    ));
    await waitFor(() => expect(screen.getByText('5.5')).toBeInTheDocument());
  });

  it('flags a stale score', async () => {
    getIssueJudge.mockResolvedValue(completeJudge({ stale: true }));
    render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('stale')).toBeInTheDocument());
  });
  it("drops the previous issue's score on an issue switch and shows a failed read with a retry", async () => {
    getIssueJudge
      .mockResolvedValueOnce(completeJudge())
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValueOnce(completeJudge({ qualityScore: 8.2, overall: 9 }));
    const { rerender } = render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('5.5')).toBeInTheDocument());

    rerender(<IssueJudgePanel issue={{ ...proseIssue(), id: 'iss-2' }} stageId="prose" />);
    expect(screen.queryByText('5.5')).toBeNull();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/server down/));
    expect(screen.queryByText('not judged yet')).toBeNull();
    expect(screen.queryByText('5.5')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('8.2')).toBeInTheDocument());
    expect(getIssueJudge).toHaveBeenLastCalledWith('iss-2', { silent: true });
  });

  it('does not apply a judge verdict to the issue the user switched to', async () => {
    getIssueJudge.mockResolvedValue(null);
    let resolveJudge;
    judgeIssue.mockImplementationOnce(() => new Promise((resolve) => { resolveJudge = resolve; }));
    const { rerender } = render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('not judged yet')).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Judge quality/));
    await waitFor(() => expect(judgeIssue).toHaveBeenCalled());

    rerender(<IssueJudgePanel issue={{ ...proseIssue(), id: 'iss-2' }} stageId="prose" />);
    await waitFor(() => expect(getIssueJudge).toHaveBeenLastCalledWith('iss-2', { silent: true }));
    await act(async () => { resolveJudge(completeJudge()); });

    expect(screen.queryByText('5.5')).toBeNull();
    expect(screen.getByText('not judged yet')).toBeInTheDocument();
  });
  it('keeps a fresh verdict when a stored-score read started before it lands afterwards', async () => {
    const pending = [];
    getIssueJudge.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
    let resolveJudge;
    judgeIssue.mockImplementationOnce(() => new Promise((resolve) => { resolveJudge = resolve; }));
    const { rerender } = render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await act(async () => { pending.shift()(null); });
    fireEvent.click(screen.getByText(/Judge quality/));
    await waitFor(() => expect(judgeIssue).toHaveBeenCalled());

    // Away and back while the judge runs: a new stored-score read for iss-1 starts.
    rerender(<IssueJudgePanel issue={{ ...proseIssue(), id: 'iss-2' }} stageId="prose" />);
    rerender(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await act(async () => { resolveJudge(completeJudge()); });
    expect(screen.getByText('5.5')).toBeInTheDocument();

    // The post-verdict re-read returns the saved snapshot; the pre-judge read
    // that started earlier lands after it and must not replace the verdict.
    const reread = pending.pop();
    await act(async () => { reread(completeJudge()); });
    await act(async () => { pending.forEach((resolve) => resolve(null)); });
    expect(screen.getByText('5.5')).toBeInTheDocument();
  });

  it('re-reads the stored score when the judged draft changes so a stale score says so', async () => {
    getIssueJudge.mockResolvedValueOnce(completeJudge()).mockResolvedValueOnce(completeJudge({ stale: true }));
    const { rerender } = render(<IssueJudgePanel issue={proseIssue()} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('5.5')).toBeInTheDocument());
    expect(screen.queryByText('stale')).toBeNull();

    rerender(<IssueJudgePanel issue={proseIssue('An edited draft.')} stageId="prose" />);
    await waitFor(() => expect(screen.getByText('stale')).toBeInTheDocument());
    expect(screen.getByText('5.5')).toBeInTheDocument();
  });
});
