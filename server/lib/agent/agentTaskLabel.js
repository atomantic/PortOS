/**
 * Short human labels for agent runs, derived from the raw prompt and the saved run summary.
 *
 * A task description is the agent's full prompt, so its first characters are scaffolding shared by every run of a
 * schedule. These helpers reduce it to the topic. Display only: prompts are never rewritten. Mirrored at
 * `client/src/lib/agentTaskLabel.js`; pure and dependency-free so both sides import it.
 */

// Peels, in order: a markdown heading marker, a leading emoji / symbol run, a `[Tag: App]` label, `**bold**`
// markers and the `SWARM MODE —` label.
const cleanTopicLine = (line) => line
  .trim()
  .replace(/^#+\s*/, '')
  .replace(/^[^\p{L}\p{N}[]+/u, '')
  .replace(/^\[[^\]]*\]\s*/, '')
  .replace(/\*\*/g, '')
  .replace(/^SWARM MODE\s*[—–-]\s*/i, '')
  .replace(/\s+/g, ' ')
  .trim();

/** First meaningful, de-scaffolded line of a task description, or `''` when there is none. */
export function taskTopicLabel(description) {
  for (const line of String(description ?? '').split('\n')) {
    const cleaned = cleanTopicLine(line);
    if (cleaned) return cleaned;
  }
  return '';
}

/** First non-heading, non-empty line of a saved run summary without markdown marks, or `null`. */
export function taskResultLine(summary) {
  if (typeof summary !== 'string') return null;
  for (const line of summary.split('\n')) {
    if (/^\s*(#{1,6}(\s|$)|```|~~~)/.test(line)) continue;
    const cleaned = line
      .replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|~~|`/g, '')
      .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*]*[^\s*])\*(?![\p{L}\p{N}*])/gu, '$1$2')
      .replace(/\s+/g, ' ')
      .trim();
    if (/[\p{L}\p{N}]/u.test(cleaned)) return cleaned;
  }
  return null;
}
