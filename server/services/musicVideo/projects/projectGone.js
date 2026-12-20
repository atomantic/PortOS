/**
 * The one test for "this project write failed because the project is gone": the 404 NOT_FOUND a
 * project mutation answers once the project was deleted.
 *
 * A render or job that settles into a deleted project has nothing left to settle, so it treats this
 * as an expected abort (stdout, no unsettled maintenance permit) rather than a failed write. A leaf
 * with no imports, so suites that mock projects.js keep it.
 */
export const isProjectGoneError = (err) => err?.status === 404 && err?.code === 'NOT_FOUND';
