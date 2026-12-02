/** Accepted provider reasoning-effort values and per-CLI ladders shared by validation and execution. */
export const CLAUDE_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const CODEX_EFFORT_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const CODEX_ULTRA_EFFORT_LEVELS = Object.freeze([...CODEX_EFFORT_LEVELS, 'ultra']);
export const ANTIGRAVITY_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

// Cursor Agent's ladder.
export const CURSOR_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// Grok Build CLI.
export const GROK_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

/** Union of every accepted effort value across effort-capable CLIs, low→high. */
export const EFFORT_LEVELS = Object.freeze([...new Set([
  ...CODEX_ULTRA_EFFORT_LEVELS,
  ...CLAUDE_EFFORT_LEVELS,
  ...ANTIGRAVITY_EFFORT_LEVELS,
  ...CURSOR_EFFORT_LEVELS,
])]);
