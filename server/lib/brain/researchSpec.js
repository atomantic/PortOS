/** Limits, depths and states of a web research question, shared by the server and the Brain page. */

export const RESEARCH_QUESTION_MAX_CHARS = 4000;

/** What a depth gives the agent: its time limit, and the number of lookups PortOS advises (not enforced). */
export const RESEARCH_DEPTHS = Object.freeze({
  quick: Object.freeze({ label: 'Quick', minutes: 8, lookups: 10 }),
  thorough: Object.freeze({ label: 'Thorough', minutes: 30, lookups: 40 }),
});
export const RESEARCH_DEPTH_IDS = Object.freeze(Object.keys(RESEARCH_DEPTHS));

/** Runs at the same time on this machine. */
export const RESEARCH_MAX_ACTIVE = 2;

/**
 * `partial` is an answer whose format could not be read: its raw text is kept and it has no
 * sources. `interrupted` is a run a restart ended; it is never started again on its own.
 */
export const RESEARCH_STATUSES = Object.freeze(['running', 'complete', 'partial', 'failed', 'cancelled', 'interrupted']);

/**
 * What PortOS found when it looked for a source's quote on its page. `unchecked` means the page could
 * not be read or there was nothing to look for, and says nothing against the source. A source
 * without a `check` has not been looked at.
 */
export const SOURCE_CHECK_RESULTS = Object.freeze(['found', 'not_found', 'unchecked']);

/** How often a report can be researched again on its own. No schedule exists until the user sets one. */
export const RESEARCH_CADENCES = Object.freeze(['weekly', 'monthly']);

/** Complete versions kept for each report, and as many that did not complete. Pinned versions are kept as well. */
export const RESEARCH_MAX_VERSIONS = 10;
