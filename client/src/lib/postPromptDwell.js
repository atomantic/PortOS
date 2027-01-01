// Default continuous visibility dwell window before recording a POST prompt
// as shown, filtering out brief pass-through renders on dashboard navigation.
export const POST_PROMPT_DWELL_MS = 1500;

let defaultDwellMs = POST_PROMPT_DWELL_MS;

export function getPostPromptDwellMs() {
  return defaultDwellMs;
}

export function __setPostPromptDwellMsForTests(ms) {
  defaultDwellMs = ms;
}

export function __resetPostPromptDwellMsForTests() {
  defaultDwellMs = POST_PROMPT_DWELL_MS;
}
