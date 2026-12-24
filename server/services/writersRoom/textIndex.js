// Writers Room text index — pure content-hash, segment-outline, evolution-anchor and voice-guide helpers over draft prose (no storage, no I/O).

import { createHash } from 'node:crypto';
import { countWords } from '../../lib/textUtils.js';
import { renderCharacterEvolutionListForPrompt } from '../../lib/characterEvolution.js';
import { sanitizeVoiceExemplars, renderVoiceExemplars } from '../../lib/styleGuide.js';

// `countWords` lives in lib/textUtils.js — the one whitespace word count, on
// both sides of the client/server line. Re-exported here so existing importers keep
// working unchanged. The editorial prose checks count LETTER words instead,
// through lib/editorial/proseTics.js#tokenizeWords — a different rule on
// purpose, owned the same way.
export { countWords };

export function contentHash(text) {
  return createHash('sha256').update(text || '').digest('hex');
}

/**
 * Build a segment index over Markdown-flavored prose.
 *
 * Splits on # / ## / ### headings (### collapses to scene; the outline panel
 * doesn't visually distinguish a separate "beat" tier in Phase 1). Anything
 * before the first heading becomes a "preamble" segment. No headings → one
 * "(untitled)" segment covers the whole body. Empty/missing text → empty
 * array (so a brand-new draft doesn't show a phantom segment in the outline).
 * The index powers the outline panel today and will anchor stale-analysis
 * detection in later phases.
 */
function segId(seq) {
  return `seg-${String(seq).padStart(3, '0')}`;
}

export function buildSegmentIndex(text) {
  // Whitespace-only counts as empty too — otherwise '   ' would emit a
  // phantom "(untitled)" segment in the outline panel of a brand-new draft
  // where the user has only hit space/enter a couple times.
  if (!text || !String(text).trim()) return [];
  const headingRe = /^(#{1,3})\s+(.+)$/gm;
  const matches = [];
  let m;
  while ((m = headingRe.exec(text)) !== null) {
    matches.push({ index: m.index, hashes: m[1], heading: m[2].trim() });
  }
  let seq = 0;
  if (matches.length === 0) {
    return [{ id: segId(++seq), kind: 'paragraph', heading: '(untitled)', start: 0, end: text.length, wordCount: countWords(text) }];
  }
  const segments = [];
  if (matches[0].index > 0 && text.slice(0, matches[0].index).trim().length > 0) {
    segments.push({
      id: segId(++seq), kind: 'paragraph', heading: '(preamble)',
      start: 0, end: matches[0].index, wordCount: countWords(text.slice(0, matches[0].index)),
    });
  }
  matches.forEach((match, i) => {
    const start = match.index;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    segments.push({
      id: segId(++seq),
      kind: match.hashes.length === 1 ? 'chapter' : 'scene',
      heading: match.heading,
      start,
      end,
      wordCount: countWords(text.slice(start, end)),
    });
  });
  return segments;
}

// ---------- retrospective evolution-lens anchors (#6445) ----------

/**
 * The reference set a Writers Room evolution-lens anchor resolves against: a
 * Map of `segmentId` -> that segment's prose, ready for
 * `evolutionEvidenceStatus` / `renderCharacterEvolutionForPrompt`.
 *
 * A Map rather than a Set of ids because a `seg-NNN` is POSITIONAL. The index
 * is rebuilt from scratch by every `saveDraftBody`, so inserting one chapter
 * heading renumbers every segment after it: the id `seg-003` survives the edit
 * while naming a different chapter. Resolving the id alone would therefore
 * report a lens stage as proven against prose it was never written for — the
 * exact "silently verified" failure epic #6418 forbids. Handing the passage
 * text in lets the shared leaf check the stage's `anchorQuote` and report
 * `stale` when the anchor has drifted.
 *
 * A stage with no quote gets the weaker existence check the other hosts get;
 * the editor asks for a quote, and the prompt block reports the resulting
 * status verbatim, so an unquoted anchor is never presented as more than it is.
 */
export function segmentEvidenceRefs(segmentIndex, text) {
  const body = typeof text === 'string' ? text : '';
  const segments = (Array.isArray(segmentIndex) ? segmentIndex : [])
    .filter((segment) => segment && typeof segment.id === 'string');
  // Sentinel, not an empty container: OMITTING the key means "not checked
  // here", which the shared leaf reports as `unverified`. An empty Map would
  // mean "checked, and nothing exists" and would condemn every authored anchor
  // as stale the moment a caller forgot to pass the index.
  if (!segments.length) return {};
  return {
    segmentIds: new Map(segments.map((segment) => [segment.id, body.slice(segment.start, segment.end)])),
  };
}

/**
 * Every authored evolution lens across a work's cast, as one compact prompt
 * block — or `null` when nobody has authored one, which is what keeps a work
 * with no lens byte-identical to its pre-#6445 analysis.
 *
 * The Writers Room companion to `renderCharacterEvolutionsForPrompt`
 * (`seriesCharacterArc.js`): same shared renderer, same stage vocabulary, same
 * `[stale]` / `[unverified]` annotations — only the reference set differs,
 * because this host anchors to manuscript segments instead of authored beats.
 * Nothing here promotes the work to a Pipeline series; it is a read over the
 * per-work cast bible and the draft body.
 */
export function renderWorkCharacterEvolutions(characters, { segmentIndex, text } = {}) {
  const refs = segmentEvidenceRefs(segmentIndex, text);
  return renderCharacterEvolutionListForPrompt(
    (Array.isArray(characters) ? characters : [])
      .map((character) => ({ characterName: character?.name, evolution: character?.evolution })),
    refs,
  );
}

/**
 * Resolve a work's voice exemplars into the rendered "MATCH this voice / NEVER
 * drift toward this" prompt block (#2179 Writers Room parity), or `''` when the
 * work carries no passages. Re-sanitizes on read (defense against a hand-edited
 * manifest) and delegates to the shared styleGuide renderer so the block is
 * byte-identical to the series pipeline's. Consumed by the live-continuation
 * suggest path (liveDirector.js) and the Phase 9 polish loop (polish.js).
 */
export function renderWorkVoiceGuide(manifest) {
  return renderVoiceExemplars({
    voiceExemplars: sanitizeVoiceExemplars(manifest?.voiceExemplars),
    voiceAntiExemplars: sanitizeVoiceExemplars(manifest?.voiceAntiExemplars),
  });
}
