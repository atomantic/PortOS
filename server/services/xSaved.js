/**
 * Watch the owner's X likes and bookmarks, keep a triage inbox of them, and run the approved actions chosen for each post.
 *
 * Storage: `db-primary` — `x_saved_posts` plus the `saved_*` columns on
 * `x_accounts`, machine-local and never federated. Each install reads its own
 * signed-in managed browser, so a peer replaying this inbox would download the
 * same media and queue the same agent work twice.
 *
 * Reads go through the closed X browser reader (`integrations/x`) and X's
 * public syndication endpoint; nothing here writes to X. Actions reuse the
 * existing PortOS paths: the video downloader, the mood-board X post importer
 * and CoS tasks. The first check of an account records what is already saved
 * as `baseline`, so turning the watch on never floods the queue with old likes.
 *
 * This file is the public barrel; the implementation lives in `xSaved/`:
 * `store` (rows, locks, notifications), `polling` (syndication and watch
 * checks), `triage` (screening and dispatch) and `actions` (action runners and
 * settlement).
 */
export {
  getSavedWatch, onXSavedChanged, updateSavedWatch,
} from './xSaved/store.js';
export {
  addSavedPost, checkDueSavedWatches, checkSavedPosts, refreshSavedPost,
} from './xSaved/polling.js';
export {
  listMindSavedPosts, readMindSavedPost, listSavedPosts, listSavedPostPage, requireScreenedSavedPost,
} from './xSaved/triage.js';
export {
  queueSavedPostRender, reportStyleStudyResult, runSavedPostAction, settleXSavedTaskChange, updateSavedPost,
} from './xSaved/actions.js';
