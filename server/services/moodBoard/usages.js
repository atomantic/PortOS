/**
 * Where a Mood Board is used (#25023): the films, music videos, storyboards and code animations that link it.
 *
 * Each suite is read once and filtered by board id: summary projections where they carry the link, otherwise the
 * suite's raw list (storyboards, whose stored list summary predates the link). Suites load late so the board routes do not pull every suite's stack at boot.
 */

const LIMIT = 50;

const pick = (items, keep) => items.filter(keep).slice(0, LIMIT);

/** `{ films, musicVideos, storyboards, codeAnimations }`, each `[{ id, name }]` (newest first where the suite orders). */
export async function listMoodBoardUsages(boardId) {
  const [films, musicVideos, storyboards, codeAnimations] = await Promise.all([
    import('../writersRoom/local.js').then(({ listWorks }) => listWorks()),
    import('../musicVideo/projects/projects.js').then(({ listProjectFields }) => listProjectFields('moodBoard')),
    import('../storyboards/store.js').then(({ listRaw }) => listRaw()),
    import('../codeAnimation/jobStore.js').then(({ listCodeAnimationJobsByMoodBoard }) => listCodeAnimationJobsByMoodBoard(boardId, { limit: LIMIT })),
  ]);
  return {
    films: pick(films, (work) => work.moodBoardId === boardId).map(({ id, title }) => ({ id, name: title })),
    musicVideos: pick(musicVideos, (project) => project?.moodBoardId === boardId).map(({ id, name }) => ({ id, name })),
    storyboards: pick(storyboards, (board) => board?.deleted !== true && board?.moodBoardId === boardId).map(({ id, name }) => ({ id, name })),
    codeAnimations: codeAnimations.map(({ id, title }) => ({ id, name: title })),
  };
}
