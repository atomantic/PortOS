/**
 * Read a research answer strictly: a Markdown body with numbered citations, then the source list
 * `prompt.js` asks for. Nothing is repaired or guessed. An answer that is off in any way is
 * reported as unreadable with the reason, and the caller keeps its raw text.
 */

const SOURCES_HEADING = /^##\s+Sources\s*$/i;
const MAX_SOURCES = 200;
const MAX_FIELD_CHARS = 4000;

const httpUrl = (value) => {
  let url;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
};

/** The source numbers the text cites, ignoring code: `[2]` and `[1, 3]`. */
function citedNumbers(body) {
  const prose = body.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
  return new Set([...prose.matchAll(/\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g)].flatMap((match) => match[1].split(',').map(Number)));
}

const unreadable = (problem) => ({ ok: false, problem });

/**
 * @param {string} text - the agent's answer, not blank
 * @returns {{ ok: true, body: string, sources: Array<{ number: number, title: string, url: string, quote: string }> }
 *   | { ok: false, problem: string }}
 */
export function parseResearchReport(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const heading = lines.findLastIndex((line) => SOURCES_HEADING.test(line));
  if (heading === -1) return unreadable('The answer has no source list.');
  const body = lines.slice(0, heading).join('\n').trim();
  if (!body) return unreadable('The answer has a source list but no text.');

  const entries = lines.slice(heading + 1).map((line) => line.trim()).filter(Boolean);
  if (!entries.length) return unreadable('The source list is empty.');
  const sources = [];
  for (let i = 0; i < entries.length; i += 3) {
    const number = sources.length + 1;
    if (number > MAX_SOURCES) return unreadable(`The source list has more than ${MAX_SOURCES} entries.`);
    const title = /^\[(\d+)\]\s+(.+)$/.exec(entries[i]);
    const address = /^Address:\s+(\S+)$/.exec(entries[i + 1] ?? '');
    const quote = /^Quote:\s+(.+)$/.exec(entries[i + 2] ?? '');
    if (!title || Number(title[1]) !== number) return unreadable(`Source ${number} does not start with its number and title.`);
    const url = address && httpUrl(address[1]);
    if (!url) return unreadable(`Source ${number} has no web address.`);
    if (!quote) return unreadable(`Source ${number} has no quote.`);
    if ([title[2], url, quote[1]].some((field) => field.length > MAX_FIELD_CHARS)) return unreadable(`Source ${number} is too long.`);
    sources.push({ number, title: title[2], url, quote: quote[1] });
  }

  const cited = citedNumbers(body);
  if (!cited.size) return unreadable('The text cites none of its sources.');
  const missing = [...cited].filter((number) => number < 1 || number > sources.length);
  if (missing.length) return unreadable(`The text cites source ${missing.join(', ')}, which is not in the source list.`);
  return { ok: true, body, sources };
}
