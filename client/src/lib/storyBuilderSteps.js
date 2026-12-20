/**
 * Story Builder step vocabulary and the "every step locked" completion rule.
 *
 * Re-export of `server/lib/story/storyBuilderSteps.js` — the one definition of the ordered steps and of
 * when a session counts as finished, imported rather than copied so the server's `status=in-progress`
 * list filter and the dashboard's phase mapping cannot drift ("One pure module, one definition").
 */
export { STEPS, isStorySessionComplete } from '../../../server/lib/story/storyBuilderSteps.js';
