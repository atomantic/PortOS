/**
 * The Activity Digest section of a Daily Log entry, and the entry text that a model may read.
 *
 * The Daily Log lists the whole day. Google Calendar and Gmail details stay out of every model
 * (`googleWorkspaceAccess.js`), and a digest line does not say which account it came from. So the writer puts the part
 * a model may read in its own marked region, and a reader for a model takes only that region. A digest from before the
 * region existed has nothing a model may read. The text decides, so it holds on another machine that got the entry by
 * sync and has no Timeline for the day.
 */
import { buildMarkers, neutralizeSectionMarkers, readMarkedSection, replaceMarkedSection } from '../markedSection.js';

// Stable marker pair: a re-run replaces only this region of the journal entry.
export const DIGEST_MARKERS = buildMarkers('activity-digest');
const MODEL_TEXT_MARKERS = buildMarkers('activity-digest-for-ai');
const GOOGLE_HEADING = '_From Google Calendar and Gmail, kept out of AI features:_';

/** The digest text for the Daily Log: the part a model may read, then the Google events. Either can be null. */
export function joinDigestParts({ forModels, google }) {
  // Escape the outer pair before adding the nested model section. Its writer
  // escapes the inner pair in the model text and writes the real delimiters.
  const modelText = forModels && neutralizeSectionMarkers(forModels, DIGEST_MARKERS)
    .replaceAll(GOOGLE_HEADING, GOOGLE_HEADING.replace(':', '&#58;'));
  const googleText = google && neutralizeSectionMarkers(
    neutralizeSectionMarkers(google, DIGEST_MARKERS), MODEL_TEXT_MARKERS,
  );
  return [
    modelText && replaceMarkedSection('', modelText, MODEL_TEXT_MARKERS),
    googleText && `${GOOGLE_HEADING}\n\n${googleText}`,
  ].filter(Boolean).join('\n\n');
}

/** The text of a Daily Log entry, or of a copy of it, without the whole digest. */
export const dailyLogTextWithoutDigest = (content) => replaceMarkedSection(content, null, DIGEST_MARKERS);

/** The text of a Daily Log entry without the digest lines that come from Google. */
export const dailyLogTextForModels = (content) => {
  const digest = readMarkedSection(content, DIGEST_MARKERS);
  return digest === null ? content
    : replaceMarkedSection(content, readMarkedSection(digest, MODEL_TEXT_MARKERS), DIGEST_MARKERS);
};

/** Whether the entry shows digest lines no model may read. A digest without the model region counts as Google. */
export const dailyLogHasGoogleText = (content) => {
  const digest = readMarkedSection(content, DIGEST_MARKERS);
  return digest !== null
    && (digest.includes(GOOGLE_HEADING) || readMarkedSection(digest, MODEL_TEXT_MARKERS) === null);
};
