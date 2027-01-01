/** How each state of a research run is named and coloured. */
export const RESEARCH_STATUS_PILL = {
  running: { label: 'Researching', tone: 'accent' },
  complete: { label: 'Complete', tone: 'success' },
  partial: { label: 'Partial', tone: 'warning' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
  interrupted: { label: 'Interrupted', tone: 'warning' },
};

export const RESEARCH_EVENTS = ['brain:research:changed'];
