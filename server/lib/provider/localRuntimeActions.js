/**
 * Side-effect-free local runtime setup actions, split from `localRuntimeSetup.js`.
 *
 * `providerReadiness.js` reads them to point an unmet check at its fixing button without importing the installers.
 */

/** Names the download so the click IS the consent. */
export const PULL_START_LABEL = (label) => `Download the default model & start ${label}`;

/**
 * What each action DOES and what it is called on the button. Capabilities are declared rather than inferred from the
 * action name, so a new action must answer the three axes and `describeRuntimeSetup` can hand the client `provisions`
 * instead of the client re-deriving it. `localRuntimeSetup.js` refuses to load when one of its provision steps is missing here.
 */
export const ACTION_CAPABILITIES = Object.freeze({
  install: Object.freeze({ label: (label) => `Install ${label}`, installs: true, starts: false, provisions: false }),
  start: Object.freeze({ label: (label) => `Start ${label}`, installs: false, starts: true, provisions: false }),
  'install-start': Object.freeze({ label: (label) => `Install & start ${label}`, installs: true, starts: true, provisions: false }),
  'pull-start': Object.freeze({ label: PULL_START_LABEL, installs: false, starts: true, provisions: true }),
});

/** Does this action cover `installs` / `starts` / `provisions`? `providerReadiness.js` asks this table for the button that fixes each unmet check. */
export const actionCovers = (action, capability) => ACTION_CAPABILITIES[action]?.[capability] === true;

/** The cache states that make a start impossible. */
export const weightsBlockStart = (weights) => weights === 'empty' || weights === 'partial';
