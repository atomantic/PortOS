// Maps a job or run state to its Pill tone, so one state has one colour everywhere; amber is kept for states that need attention.

const STATES_BY_TONE = {
  muted: ['queued', 'pending', 'canceled', 'cancelled'],
  accent: ['running', 'rendering', 'encoding', 'generating'],
  success: ['completed', 'complete', 'done'],
  error: ['failed', 'error'],
  warning: ['paused', 'interrupted', 'blocked', 'stale', 'partial', 'orphaned', 'held'],
};

const TONE_BY_STATE = new Map(
  Object.entries(STATES_BY_TONE).flatMap(([tone, states]) => states.map((state) => [state, tone])),
);

/** The `Pill` tone for a job state; an unknown or missing state is muted. */
export function jobStatusTone(status) {
  return TONE_BY_STATE.get(status) || 'muted';
}
