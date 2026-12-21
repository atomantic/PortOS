import { describe, expect, it, vi } from 'vitest';

vi.mock('../writersRoom/local.js', () => ({ listWorks: vi.fn(async () => [
  { id: 'wr-work-1', title: 'Linked film', moodBoardId: 'board-1' },
  { id: 'wr-work-2', title: 'Other film', moodBoardId: 'board-2' },
  { id: 'wr-work-3', title: 'Unlinked film', moodBoardId: null },
]) }));
vi.mock('../musicVideo/projects/projects.js', () => ({ listProjectFields: vi.fn(async () => [
  { id: 'mv-1', name: 'Linked video', moodBoardId: 'board-1' },
  { id: 'mv-2', name: 'Other video', moodBoardId: null },
]) }));
vi.mock('../storyboards/store.js', () => ({ listRaw: vi.fn(async () => [
  { id: 'sb-1', name: 'Linked board', moodBoardId: 'board-1' },
  { id: 'sb-2', name: 'Other board', moodBoardId: 'board-2' },
  { id: 'sb-3', name: 'Deleted board', moodBoardId: 'board-1', deleted: true },
]) }));
vi.mock('../codeAnimation/jobStore.js', () => ({ listCodeAnimationJobsByMoodBoard: vi.fn(async () => [{ id: 'ca-1', title: 'Linked animation' }]) }));

const { listMoodBoardUsages } = await import('./usages.js');

describe('listMoodBoardUsages', () => {
  it('lists only the records of each suite that link the board', async () => {
    expect(await listMoodBoardUsages('board-1')).toEqual({
      films: [{ id: 'wr-work-1', name: 'Linked film' }],
      musicVideos: [{ id: 'mv-1', name: 'Linked video' }],
      storyboards: [{ id: 'sb-1', name: 'Linked board' }],
      codeAnimations: [{ id: 'ca-1', name: 'Linked animation' }],
    });
  });

  it('returns empty groups for a board nothing links', async () => {
    const usages = await listMoodBoardUsages('board-9');
    expect(usages.films).toEqual([]);
    expect(usages.musicVideos).toEqual([]);
    expect(usages.storyboards).toEqual([]);
  });
});
