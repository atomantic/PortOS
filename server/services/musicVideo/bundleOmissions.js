/**
 * What a Music Video bundle leaves out: rebuildable or install-bound state.
 *
 * One pure transform serves the export (and its check) and the import, which applies it again
 * because a manifest is untrusted.
 */
import { isDeepStrictEqual } from 'node:util';

// The publish kit's written work. Posts, encodes, frames and thumbnails are rebuilt from the final render.
const KEPT_KIT_FIELDS = new Set(['copy', 'draftedTags', 'draftOptions', 'links', 'notes', 'flyer', 'postOptions', 'skippedTargets', 'crossLinks', 'copyDraftedAt', 'copyEditedAt']);
// The composed cover and how it was lettered. Its source image and generated candidates stay behind.
const KEPT_COVER_FIELDS = ['filename', 'title', 'tag', 'focusX', 'lettering', 'design', 'imagePrompt', 'rationale', 'direction', 'designedAt', 'composedAt'];

const THUMBNAIL_FIELDS = ['youtubeThumbnail', 'youtubeThumbnailTests'];

const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const present = value => (Array.isArray(value) ? value.length > 0 : record(value) ? Object.keys(value).length > 0 : !!value);

function keptPublishKit(kit) {
  const kept = Object.fromEntries(Object.entries(kit).filter(([key]) => KEPT_KIT_FIELDS.has(key)));
  if (record(kit.coverArt)) {
    const cover = Object.fromEntries(KEPT_COVER_FIELDS.filter(key => kit.coverArt[key] !== undefined).map(key => [key, kit.coverArt[key]]));
    if (Object.keys(cover).length) kept.coverArt = cover;
  }
  return Object.keys(kept).length ? kept : null;
}

// A draft render is rebuilt; the director's notes and verdicts on it are not.
function keptExcerpts(excerpts) {
  const noted = excerpts.map(excerpt => ({ ...excerpt, notes: (Array.isArray(excerpt?.notes) ? excerpt.notes : [])
    .filter(note => typeof note?.id === 'string' && typeof note.note === 'string' && Number.isFinite(note.atSec))
    .map(note => (['approved', 'flagged', null].includes(note.verdict) ? note : { ...note, verdict: null })) }))
    .filter(excerpt => typeof excerpt.id === 'string' && Number.isFinite(excerpt.startSec) && Number.isFinite(excerpt.endSec) && excerpt.notes.length);
  return noted.map(({ id, startSec, endSec, aspect = null, fade = false, sections, notes, createdAt = null, updatedAt = null }) => ({
    id, startSec, endSec, aspect, fade, status: 'complete', jobId: null, filename: null, contactSheetFilename: null,
    // What a flagged note needs to find its shot. The takes played are named by ids of the source install.
    sections: Array.isArray(sections) ? sections.filter(record).map(({ sceneId = null, layer = null, startSec: from = null, endSec: to = null }) => ({ sceneId, layer, startSec: from, endSec: to })) : null,
    notes, createdAt, updatedAt,
  }));
}

/** The project without its vocal stem. A shot must not wait for a stem that is not there. */
export function withoutVocalStem(project) {
  const { vocalStemFilename: _stem, vocalStemMasterFilename: _master, vocalStemDerived: _derived, ...next } = project;
  if (next.performanceConditioningSource) next.performanceConditioningSource = 'master';
  return next;
}

/** Returns a copy of `project` with the left-out state cleared, and the user-facing list of what had content. */
export function omitFromMusicVideoBundle(project) {
  const omitted = new Set();
  let next = { ...project };
  // A stem the director uploaded cannot be separated from the song again, so only a separated one stays behind.
  if (next.vocalStemFilename && next.vocalStemDerived === true) {
    omitted.add('Vocal stem (separate it from the song again)');
    next = withoutVocalStem(next);
  }
  const drop = (key, label, cleared) => {
    if (next[key] === undefined) return;
    if (present(next[key])) omitted.add(label);
    if (cleared === undefined) delete next[key];
    else next[key] = cleared;
  };
  if (Array.isArray(next.excerpts)) {
    const kept = keptExcerpts(next.excerpts);
    if (!isDeepStrictEqual(kept, next.excerpts)) omitted.add(kept.length ? 'Excerpt renders (your notes and verdicts are kept)' : 'Excerpt renders');
    next.excerpts = kept;
  }
  drop('dcpExports', 'DCP exports', []);
  drop('midiTranscription', 'MIDI transcription', null);
  delete next.midiTranscriptionError;
  drop('autonomousRun', 'Finished or stopped run records');
  drop('productionRuns', 'Finished or stopped run records', []);
  drop('autoReviews', 'Finished or stopped run records', []);
  drop('songRevision', 'Song revision history');
  drop('songRevisionHistory', 'Song revision history', []);
  drop('sourceFilm', 'Link to the source film');
  if (record(next.publishKit)) {
    if (THUMBNAIL_FIELDS.some(key => present(next.publishKit[key]))) omitted.add('YouTube thumbnail design');
    if (Object.entries(next.publishKit).some(([key, value]) => !KEPT_KIT_FIELDS.has(key) && !THUMBNAIL_FIELDS.includes(key) && key !== 'coverArt' && present(value))) omitted.add('Publish kit posts and built files');
    next.publishKit = keptPublishKit(next.publishKit);
  }
  if (record(next.concept)) {
    const { universeId, characterStyleId, ...concept } = next.concept;
    if (universeId) omitted.add('Link to a universe');
    if (characterStyleId) omitted.add('Link to a character style');
    // A subject's canon id points into the universe that stays behind.
    if (Array.isArray(concept.subjects)) concept.subjects = concept.subjects.map(subject => {
      if (!record(subject) || subject.canonId === undefined) return subject;
      const { canonId: _canonId, ...rest } = subject;
      return rest;
    });
    next.concept = concept;
  }
  for (const key of ['visualSpec', 'automation']) {
    if (!next[key]?.moodBoardId) continue;
    omitted.add('Link to a Mood Board');
    next[key] = { ...next[key], moodBoardId: null };
  }
  if (Array.isArray(next.devArtifacts)) next.devArtifacts = next.devArtifacts.filter(artifact => !artifact?.deleted);
  // A festival's own lines are written work. Its render and upload are named by ids of the source install.
  if (Array.isArray(next.festivalVariants)) {
    if (next.festivalVariants.some(variant => variant?.render || present(variant?.published))) omitted.add('Which render and upload belong to each festival version (its text is kept)');
    next.festivalVariants = next.festivalVariants.map(variant => (record(variant) ? { ...variant, render: null, published: {} } : variant));
  }
  // The pins that tie a check-in, a proof or a revision to the dropped runs and excerpts.
  if (record(next.castAndSets)) next.castAndSets = { ...next.castAndSets, processId: null, productionRunId: null };
  if (record(next.productionReview) && (next.productionReview.proof || next.productionReview.approvals?.proof)) {
    omitted.add('Production proof and its approval');
    const { proof: _proof, ...approvals } = next.productionReview.approvals || {};
    next.productionReview = { ...next.productionReview, proof: null, approvals };
  }
  if (Array.isArray(next.revisions)) next.revisions = next.revisions.map(revision => (record(revision) && (revision.excerptId || revision.renderExcerptId)
    ? { ...revision, excerptId: null, renderExcerptId: null } : revision));
  return { project: next, omitted: [...omitted] };
}
