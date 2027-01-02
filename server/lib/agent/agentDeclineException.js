/**
 * The one way around a declined tool permission, worded once for every text that declines one.
 *
 * Claude Code refuses a whole shell command when it cannot rule out a dangerous deletion, so a plain
 * file edit can be refused for its shape alone. This must stay limited to files the run may already
 * change, and must never reach the text sent after an operator's own "deny".
 */
export const DECLINE_FILE_EDIT_EXCEPTION = 'One exception: when the refused command only created or changed files inside this run\'s own checkout or scratch folder, make those changes with the Write or Edit tool, if this run is already allowed to use it, and run any harmless remaining steps of the command on their own. Deletion, credentials, other folders and anything an operator denied stay refused.';
