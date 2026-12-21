/**
 * Re-export of `server/lib/xSavedPosts.js`: the saved-post (likes and bookmarks) action, state and watch vocabulary.
 *
 * Imported rather than copied so the X page's checklist and the server's
 * validation cannot drift.
 */
export {
  X_SAVED_ACTIONS, X_SAVED_ACTION_LABELS, X_SAVED_INTERVALS, X_SAVED_REPLY_LIKE_MODES, X_SAVED_SOURCES, X_SAVED_TRIAGE_MODES, canStudyXSavedVideo, replyLikesMode, xSavedVideoSource,
} from '../../../server/lib/xSavedPosts.js';
