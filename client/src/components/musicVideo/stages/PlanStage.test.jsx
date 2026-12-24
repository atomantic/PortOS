import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PlanStage from './PlanStage.jsx';
import { getMusicVideoProject } from '../../../services/apiMusicVideo.js';
import { groupStoryboardBySong } from '../../../services/apiStoryboards.js';
import toast from '../../ui/Toast';

let latestOnBoard = null;

vi.mock('../../../lib/router/index.js', () => ({
  useParams: () => ({}),
}));

vi.mock('../../../services/apiMusicVideo.js', () => ({
  getMusicVideoProject: vi.fn(),
}));

vi.mock('../../../services/apiStoryboards.js', () => ({
  groupStoryboardBySong: vi.fn(),
}));

vi.mock('../../ui/Toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../StoryboardLinkPanel.jsx', () => ({
  default: () => <div data-testid="storyboard-link-panel" />,
  useStoryboardLink: () => ({ linkStoryboard: vi.fn(), linkError: null }),
}));

vi.mock('../StoryboardFitPanel.jsx', () => ({
  default: () => <div data-testid="storyboard-fit-panel" />,
}));

vi.mock('../StoryboardSyncPanel.jsx', () => ({
  default: () => <div data-testid="storyboard-sync-panel" />,
}));

vi.mock('../../storyboards/StoryboardEditor', () => ({
  default: ({ onBoard, actions, refreshKey }) => {
    latestOnBoard = onBoard;
    return (
      <div data-testid="storyboard-editor" data-refresh-key={String(refreshKey)}>
        {actions}
      </div>
    );
  },
}));

const makeBoard = (projectOverrides = {}, boardOverrides = {}) => ({
  project: {
    id: 'proj-1',
    name: 'Test Song',
    storyboardId: 'board-1',
    storyboardSync: true,
    storyboardReopenedAt: null,
    scenes: [{ id: 'scene-1' }],
    audioAnalysis: { sections: [{ label: 'Intro', startSec: 0, endSec: 10 }] },
    ...projectOverrides,
  },
  locked: false,
  busy: {},
  audioUrl: null,
  replaceProject: vi.fn(),
  editProjectLocal: vi.fn(),
  saveProjectFields: vi.fn().mockResolvedValue(true),
  ...boardOverrides,
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  vi.clearAllMocks();
  latestOnBoard = null;
});

describe('PlanStage', () => {
  it('folds an unlinked storyboard under a title of its own once the video has shots', () => {
    const { rerender } = render(<PlanStage board={makeBoard({ storyboardId: null })} />);
    expect(screen.getByText('No storyboard for this video').closest('details').open).toBe(false);
    expect(screen.queryByText('Start the storyboard')).toBeNull();
    rerender(<PlanStage key="empty" board={makeBoard({ storyboardId: null, scenes: [] })} />);
    expect(screen.getByText('Start the storyboard').closest('details').open).toBe(true);
    expect(screen.getByTestId('storyboard-link-panel')).toBeInTheDocument();
  });

  it('ignores out-of-order getMusicVideoProject responses on rapid board edits', async () => {
    const first = deferred();
    const second = deferred();
    getMusicVideoProject
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const board = makeBoard();
    render(<PlanStage board={board} />);

    await act(async () => {
      latestOnBoard({ id: 'board-1', updatedAt: '2026-01-01T00:00:00.000Z', beats: [] });
    });
    expect(getMusicVideoProject).not.toHaveBeenCalled();

    await act(async () => {
      latestOnBoard({ id: 'board-1', updatedAt: '2026-01-01T00:00:01.000Z', beats: [] });
    });
    expect(getMusicVideoProject).toHaveBeenCalledTimes(1);

    await act(async () => {
      latestOnBoard({ id: 'board-1', updatedAt: '2026-01-01T00:00:02.000Z', beats: [] });
    });
    expect(getMusicVideoProject).toHaveBeenCalledTimes(2);

    const newerProject = { id: 'proj-1', scenes: [{ id: 'newer' }] };
    const staleProject = { id: 'proj-1', scenes: [{ id: 'stale' }] };

    await act(async () => {
      second.resolve(newerProject);
      await second.promise;
    });
    expect(board.replaceProject).toHaveBeenCalledTimes(1);
    expect(board.replaceProject).toHaveBeenCalledWith(newerProject);

    await act(async () => {
      first.resolve(staleProject);
      await first.promise;
    });
    expect(board.replaceProject).toHaveBeenCalledTimes(1);
  });

  it('resets boardSeen when project.id changes so initial board load does not trigger a refetch', async () => {
    const board1 = makeBoard({ id: 'proj-1', storyboardId: 'board-1' });
    const { rerender } = render(<PlanStage board={board1} />);

    await act(async () => {
      latestOnBoard({ id: 'board-1', updatedAt: '2026-01-01T00:00:00.000Z', beats: [] });
    });
    expect(getMusicVideoProject).not.toHaveBeenCalled();

    const board2 = makeBoard({ id: 'proj-2', storyboardId: 'board-2' });
    rerender(<PlanStage board={board2} />);

    await act(async () => {
      latestOnBoard({ id: 'board-2', updatedAt: '2026-01-02T00:00:00.000Z', beats: [] });
    });
    expect(getMusicVideoProject).not.toHaveBeenCalled();
  });

  it('reverts storyboardReopenedAt when Reopen saveProjectFields returns false', async () => {
    const saveProjectFields = vi.fn().mockResolvedValue(false);
    const editProjectLocal = vi.fn();
    const board = makeBoard(
      { storyboardReopenedAt: null },
      { editProjectLocal, saveProjectFields },
    );

    render(<PlanStage board={board} />);
    fireEvent.click(screen.getByRole('button', { name: /Reopen for rework/i }));

    await waitFor(() => expect(saveProjectFields).toHaveBeenCalledTimes(1));
    expect(editProjectLocal).toHaveBeenNthCalledWith(1, { storyboardReopenedAt: expect.any(String) });
    await waitFor(() => {
      expect(editProjectLocal).toHaveBeenNthCalledWith(2, { storyboardReopenedAt: null });
    });
  });

  it('reverts storyboardReopenedAt to its previous timestamp when Approve saveProjectFields returns false', async () => {
    const prevTimestamp = '2026-03-01T12:00:00.000Z';
    const saveProjectFields = vi.fn().mockResolvedValue(false);
    const editProjectLocal = vi.fn();
    const board = makeBoard(
      { storyboardReopenedAt: prevTimestamp },
      { editProjectLocal, saveProjectFields },
    );

    render(<PlanStage board={board} />);
    fireEvent.click(screen.getByRole('button', { name: /Rework done/i }));

    await waitFor(() => expect(saveProjectFields).toHaveBeenCalledWith({ storyboardReopenedAt: null }));
    expect(editProjectLocal).toHaveBeenNthCalledWith(1, { storyboardReopenedAt: null });
    await waitFor(() => {
      expect(editProjectLocal).toHaveBeenNthCalledWith(2, { storyboardReopenedAt: prevTimestamp });
    });
  });

  it('guards groupBySong against rapid double-clicks and unmounts cleanly while in flight', async () => {
    const req = deferred();
    groupStoryboardBySong.mockReturnValue(req.promise);

    const board = makeBoard();
    render(<PlanStage board={board} />);

    fireEvent.click(screen.getByRole('button', { name: /Group by song sections/i }));
    const confirmBtn = screen.getByRole('button', { name: 'Group' });

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(groupStoryboardBySong).toHaveBeenCalledTimes(1);

    await act(async () => {
      req.resolve({ beats: [{ id: 'b1' }, { id: 'b2' }] });
      await req.promise;
    });

    expect(toast.success).toHaveBeenCalledWith('Grouped into 2 song sections');
    expect(screen.getByTestId('storyboard-editor')).toHaveAttribute('data-refresh-key', '1');
  });

  it('does not toast when unmounted while groupBySong is in flight', async () => {
    const req = deferred();
    groupStoryboardBySong.mockReturnValue(req.promise);

    const board = makeBoard();
    const { unmount } = render(<PlanStage board={board} />);

    fireEvent.click(screen.getByRole('button', { name: /Group by song sections/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Group' }));
    expect(groupStoryboardBySong).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      req.resolve({ beats: [{ id: 'b1' }] });
      await req.promise;
    });

    expect(toast.success).not.toHaveBeenCalled();
  });
});
