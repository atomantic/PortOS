// Single source of truth for Writers Room enums. Imported by pipelineValidation.js
// (Zod) and services/writersRoom/local.js (membership checks) so the schema
// and the storage layer can never drift.
//
// Writers Room enums (WORK_KINDS, WORK_STATUSES, ANALYSIS_KINDS).

export const WORK_KINDS = ['novel', 'short-story', 'screenplay', 'essay', 'treatment', 'other'];
export const WORK_STATUSES = ['idea', 'drafting', 'revision', 'adaptation', 'rendering', 'complete', 'archived'];
// Library status filter (`?status=`): a comma list of WORK_STATUSES, or `active`
// meaning every work that is neither complete nor archived (a work with no status included).
export const WORK_STATUS_FILTER_ACTIVE = 'active';
const INACTIVE_STATUSES = ['complete', 'archived'];

/** `{ include }`, `{ exclude }`, or null when the value is not a valid filter. */
export function parseWorkStatusFilter(value) {
  if (value === WORK_STATUS_FILTER_ACTIVE) return { exclude: INACTIVE_STATUSES };
  const include = typeof value === 'string' ? value.split(',').map(item => item.trim()) : [];
  return include.length && include.every(item => WORK_STATUSES.includes(item)) ? { include } : null;
}

export function workMatchesStatusFilter(work, filter) {
  return filter.include ? filter.include.includes(work.status) : !filter.exclude.includes(work.status);
}

export const ANALYSIS_KINDS = ['evaluate', 'format', 'script', 'characters', 'places', 'objects'];
