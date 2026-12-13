// `MAX_TOTAL_SESSIONS` shell-session cap shared by the shell service and the Shell UI.
//
// Soft ceiling on concurrent user-spawned interactive shells. Each session is a
// single idle PTY (a few MB, one OS process), and the deployment is single-user
// on a private network — so this is a sanity bound against runaway tab-spamming,
// not a resource/abuse defense. External views (TUI runs) don't count.
// Pure leaf: services/shell.js imports node-pty, so the browser cannot import it.
export const MAX_TOTAL_SESSIONS = 20;

// Longest message accepted with a Shell image drop (and shown as the composer's limit).
export const SHELL_IMAGE_MESSAGE_MAX = 5000;
