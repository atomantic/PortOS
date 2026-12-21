/**
 * Music Video cover art — the design brief for one song's single artwork.
 *
 * Each song gets its own look, drafted from the song itself (title, lyrics,
 * the video's concept and visual direction) plus whatever the director typed
 * ("grainy black and white, tiny lowercase type", "make the title bigger").
 * The answer is a lettering design in coverArtCompose.js's vocabulary and a
 * prompt for the cover photo. Pure: project in, prompt out; text in, design out.
 */
import { extractJson } from '../../lib/jsonExtract.js';
import { fenceBlock, fenceBlockReport } from '../../lib/promptFencing.js';
import { promptAddition, shortenedAddition } from '../../lib/modelInput.js';
import { trimTo } from '../../lib/textUtils.js';
import { COVER_DESIGN_OPTIONS, coverTypefaceChoices, customTypeface, normalizeCoverDesign } from '../../lib/musicVideo/musicVideoCoverOverlay.js';

const LYRICS_MAX = 3000;
const lyricsText = (project) => (project?.lyricCues || []).map((c) => (typeof c?.text === 'string' ? c.text.trim() : '')).filter(Boolean).join('\n');

/**
 * The drafting prompt. With a `previous` design the direction is an
 * adjustment to it; without one it is a fresh design (the direction, when
 * given, steering it). `artistStyle` (the artist's saved design) is where a
 * fresh design starts, so a run of singles reads as a set; `fonts` are the
 * typefaces the director uploaded, which the design may use. Returns
 * `{ prompt, promptAdditions }`: the blocks PortOS adds around the artist's
 * direction (their saved style, the song's facts) are labeled, and lyrics cut
 * at their cap say so, so the draft and its preview share one builder.
 */
export function buildCoverDesignPrompt(project, { direction = '', previous = null, artistStyle = null, fonts = [] } = {}) {
  const castDirection = project?.castAndSets?.direction || {};
  const p = castDirection.protagonist || {};
  const facts = [
    `Song title: ${project?.name || 'Untitled'}`,
    project?.concept?.style ? `The video's visual style: ${trimTo(project.concept.style, 800)}` : null,
    castDirection.look ? `The video's photographic look: ${trimTo(castDirection.look, 600)}` : null,
    [p.face, p.hair, p.signature].some(Boolean) ? `The singer: ${trimTo([p.face, p.hair, p.signature].filter(Boolean).join('; '), 600)}` : null,
  ].filter(Boolean).join('\n');
  const lyrics = fenceBlockReport('Lyrics', lyricsText(project) || '(no lyrics)', LYRICS_MAX);
  const style = !previous && artistStyle ? fenceBlock("The artist's saved style (start from it so their singles read as a set; change only what this song calls for)", JSON.stringify(artistStyle), 3000) : '';
  const options = Object.entries({ ...COVER_DESIGN_OPTIONS, typeface: coverTypefaceChoices(fonts) })
    .map(([k, list]) => `  "${k}": one of ${list.map((v) => `"${v}"`).join(', ')}`).join(',\n');
  const uploaded = fonts.map((f) => `"${customTypeface(f.id)}" is the artist's own typeface ${f.family}`);
  const prompt = [
    'You are the art director for a single\'s cover artwork (the square image Spotify shows). Design a look that is this song\'s own: grow it from the song\'s words and its video\'s world, not from a genre template or another artist\'s cover.',
    'The cover is one photograph with the song title and artist name set over it in type. You choose the photo and the type treatment.',
    facts,
    lyrics.block,
    previous ? fenceBlock('The current design (adjust it; keep what the direction does not change)', JSON.stringify(previous), 3000) : '',
    style,
    direction ? fenceBlock(previous ? "The artist's adjustment" : "The artist's direction", direction, 1500) : '',
    'Title treatments: "outline" sets hollow letters, "stencil" cuts each line with a thin gap. Artist name: "with-title" sets it right under the title, "opposite-corner" puts it at the far edge.',
    uploaded.length ? `Typefaces: ${uploaded.join('; ')}. Prefer one when it suits the song.` : '',
    'Return ONLY a JSON object:',
    `{
  "imagePrompt": "the cover photograph to generate, in one paragraph: subject, framing, light, palette, texture. Square. No text or lettering in the image. Leave calm space where the title goes.",
  "design": {
${options},
    "tracking": letter spacing in em from -0.05 to 0.3,
    "titleColor": "#rrggbb",
    "accentColor": "#rrggbb (artist name, rule, band)",
    "rule": true or false (a thin accent line by the title)
  },
  "rationale": "one sentence on why this look fits this song"
}`,
  ].filter(Boolean).join('\n\n');
  const promptAdditions = [
    promptAddition('cover-design-style', 'Artist style', style),
    promptAddition('cover-design-facts', 'Song facts', facts),
    lyrics.shortened ? shortenedAddition('cover-design-lyrics', 'Lyrics', LYRICS_MAX) : null,
  ].filter(Boolean);
  return { prompt, promptAdditions };
}

/** The model's answer as `{ design, imagePrompt, rationale }`, or null when it has no usable design. */
export function parseCoverDesign(text, { fonts = [] } = {}) {
  const { value } = extractJson(text, { blockType: 'object' });
  if (!value || typeof value !== 'object' || !value.design || typeof value.design !== 'object') return null;
  return {
    design: normalizeCoverDesign(value.design, { fonts }),
    imagePrompt: trimTo(typeof value.imagePrompt === 'string' ? value.imagePrompt : '', 1500),
    rationale: trimTo(typeof value.rationale === 'string' ? value.rationale : '', 300),
  };
}
