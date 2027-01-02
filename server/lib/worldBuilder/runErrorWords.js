/**
 * Turns the error of a failed World Builder run into words for the person reading it.
 * Only the run record gets these: provider cooldown reads the milliseconds from the
 * thrown text (`lib/provider/providerCooldown.js`), which stays as it is.
 */
const TIMEOUT_RE = /timed out after +([0-9]+) *ms/i;
const UNAVAILABLE_RE = /^Provider (.+?) is unavailable \((.*)\) and fallback is disabled$/;

const duration = (ms) => {
  const [count, unit] = ms < 60_000 ? [Math.max(1, Math.round(ms / 1000)), 'second'] : [Math.round(ms / 60_000), 'minute'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
};

export function runErrorWords(text) {
  const timeout = text.match(TIMEOUT_RE);
  if (timeout) return `It took longer than ${duration(Number(timeout[1]))} and was stopped.`;
  const unavailable = text.match(UNAVAILABLE_RE);
  // The reason stays: a used-up limit and a lost sign-in need different answers.
  if (unavailable) return `${unavailable[1]} is not available right now (${unavailable[2].replaceAll('-', ' ')}). Choose another one or try again later.`;
  return text;
}
