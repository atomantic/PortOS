// SongBook editor save/dirty boundary: `buildSongBookPatch(draft, savedDraft)` holds only
// the fields that changed.
//
// `songBookDraftsEqual(a, b)` compares the same serialized values. Exports `SCROLL_DURATION_MIN/MAX`
// for the form. Page owns defaults and lifecycle; add save normalization here so the navigation guard
// follows.
//
// SongBook editor serialization. Save and the unsaved-changes guard share this
// boundary so a field has exactly one definition of its persisted value.
// Pure: the page owns record-to-form defaults, requests, and navigation.
import { changedFields } from './changedFields.js';

// "Fit to duration" target bounds — client mirror of `scrollDurationSec` in
// server/lib/brainValidation.js (songInputSchema). Keep the two in step: a value
// the input accepts but the schema rejects 400s the whole save.
export const SCROLL_DURATION_MIN = 15;
export const SCROLL_DURATION_MAX = 3600;

// Scroll-duration input (a string, like every number input) → what a save sends:
// null for "no target" (blank, or anything non-numeric), otherwise a whole
// second count inside the schema bounds. null is a real value here — it CLEARS a
// stored target on PATCH — so it must never collapse into "field absent".
const parseScrollDurationSec = (raw) => {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(SCROLL_DURATION_MIN, Math.min(SCROLL_DURATION_MAX, Math.trunc(n)));
};

const serializeDraft = (draft) => ({
  title: draft.title.trim(),
  artist: draft.artist.trim(),
  instrument: draft.instrument,
  stage: draft.stage,
  key: draft.key.trim(),
  capo: Math.max(0, Math.min(12, Math.trunc(Number(draft.capo) || 0))),
  tuning: draft.tuning.trim(),
  tags: draft.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
  sourceUrl: draft.sourceUrl.trim(),
  links: draft.links,
  notes: draft.notes,
  // null explicitly clears a stored target; omission would preserve it.
  scrollDurationSec: parseScrollDurationSec(draft.scrollDurationSec),
  content: { format: draft.format, text: draft.text },
});

// Compare known link fields by value, independently of object key order from
// sync peers. Tuples avoid collisions with delimiters inside free-text labels.
const comparableLinks = (links) => (links || []).map((link) => [link.type, link.id, link.label || '']);
const comparableDraft = (draft) => {
  const fields = serializeDraft(draft);
  return JSON.stringify({ ...fields, links: comparableLinks(fields.links) });
};

export const songBookDraftsEqual = (a, b) => comparableDraft(a) === comparableDraft(b);

// Untouched fields stay out of the patch: the stored value may be newer than this form, and a newer peer
// may have stored more links or longer labels than this version accepts. The server merges `content` by key.
export const buildSongBookPatch = (draft, savedDraft) => {
  const current = serializeDraft(draft);
  const saved = serializeDraft(savedDraft);
  const { links: _links, content, ...patch } = changedFields(current, saved);
  if (content) patch.content = changedFields(current.content, saved.content);
  // Changed links are sent whole, including [] to clear the last one.
  if (JSON.stringify(comparableLinks(current.links)) !== JSON.stringify(comparableLinks(saved.links))) patch.links = current.links;
  return patch;
};
