/** Build DAW session records and validate mutations against the current routing graph. */
import { dawSessionSchema } from '../../lib/daw/dawValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';

export function buildSession(input, { id, now }) {
  return { ...validateRequest(dawSessionSchema, input), id, createdAt: now, updatedAt: now, deleted: false };
}

// The server's record of a Suno upload (recordSubmission). A client autosave sends its own ingredient
// list, which lacks these fields after a lost response; keeping them stops a retry from paying twice.
const SUBMISSION_FIELDS = ['style', 'submissionId', 'songIds', 'externalSongId'];

function keepSubmissionRecord(ingredient, stored) {
  const next = { ...ingredient };
  for (const field of SUBMISSION_FIELDS) delete next[field];
  if (!stored) return next;
  next.target = stored.target;
  for (const field of SUBMISSION_FIELDS) {
    if (stored[field] !== undefined) next[field] = stored[field];
  }
  return next;
}

function keepSubmissionRecords(patch, current) {
  if (!Array.isArray(patch?.ingredients)) return patch;
  const stored = new Map((current.ingredients ?? []).map((ingredient) => [ingredient.id, ingredient]));
  return { ...patch, ingredients: patch.ingredients.map((ingredient) => keepSubmissionRecord(ingredient, stored.get(ingredient?.id))) };
}

export function applySessionPatch(current, change) {
  const { id, createdAt, updatedAt: _updatedAt, deleted, bundleImport, ...fields } = current;
  // A function change is server-side (recordSubmission) and keeps full control of its ingredients.
  const patch = typeof change === 'function' ? change(current) : keepSubmissionRecords(change, current);
  return { ...validateRequest(dawSessionSchema, { ...fields, ...patch }), id, createdAt, updatedAt: new Date().toISOString(), deleted,
    ...(bundleImport ? { bundleImport } : {}) };
}

export const sessionSummary = ({ id, title, trackId, bpm, bars, timeSignature, lanes, createdAt, updatedAt }) => ({
  id, title, trackId, bpm, bars, timeSignature, laneCount: lanes.length,
  kinds: [...new Set(lanes.map((lane) => lane.kind))],
  createdAt, updatedAt,
});
