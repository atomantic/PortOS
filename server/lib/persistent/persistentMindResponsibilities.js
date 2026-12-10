/** Responsibility selections describe work, never new authority or a schedule. */
export const SCHEDULED_FAILURE_RESPONSIBILITY = 'scheduled-failures';

export const PERSISTENT_MIND_RESPONSIBILITIES = Object.freeze([
  Object.freeze({
    id: SCHEDULED_FAILURE_RESPONSIBILITY,
    label: 'Investigate failed scheduled tasks',
    evidence: 'Read recorded failures, retry counts, and matching recovery tasks for the selected scope.',
    action: 'Check new failures, follow existing recovery, or recommend a next step. Does not queue or retry jobs by itself.',
  }),
]);

export const PERSISTENT_MIND_RESPONSIBILITY_IDS = PERSISTENT_MIND_RESPONSIBILITIES.map(({ id }) => id);

export function normalizeMindResponsibilities(value) {
  return PERSISTENT_MIND_RESPONSIBILITY_IDS.filter(id => Array.isArray(value) && value.includes(id));
}

export function recommendedMindResponsibilities(mode) {
  return ['instance-operator', 'portos-maintainer'].includes(mode) ? [SCHEDULED_FAILURE_RESPONSIBILITY] : [];
}
