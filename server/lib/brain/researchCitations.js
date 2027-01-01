/** Find the numbered citations in a research report, for the parser and the report page alike. */

/** `[2]` or `[1, 3]`. The capture group keeps the citations when splitting text. */
export const CITATION_RE = /(\[\d{1,3}(?:\s*,\s*\d{1,3})*\])/;

/** The source numbers the text cites, in order of first use, ignoring code. */
export function citedNumbers(body) {
  const prose = body.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
  return [...new Set([...prose.matchAll(new RegExp(CITATION_RE, 'g'))].flatMap((match) => match[1].match(/\d+/g).map(Number)))];
}
