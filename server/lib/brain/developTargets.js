/**
 * What an idea can be developed as: each `target`'s thread ref kind and the first next action its thread carries, plus `isDevelopedRef` and `isLinkNextAction`.
 */

import { canonicalThreadRefKind } from '../threadRefKinds.js';

export const DEVELOP_TARGETS = Object.freeze({
  screenplay: { refKind: 'work', nextAction: 'Write the opening scene' },
  'music-video': { refKind: 'music-video', nextAction: 'Choose the song' },
  storyboard: { refKind: 'storyboard', nextAction: 'Sketch the first beats' },
  'story-builder': { refKind: 'story-builder', nextAction: 'Lock the idea' },
});

/** The next action of a Music Video that already has its song. */
export const PLAN_SCENES_ACTION = 'Plan the scenes';

export const DEVELOPED_REF_KIND_IDS = Object.freeze([...new Set(Object.values(DEVELOP_TARGETS).map(({ refKind }) => refKind))]);
const DEVELOPED_REF_KINDS = new Set(DEVELOPED_REF_KIND_IDS);

/** Does this thread ref point at a project an idea was developed into? */
export const isDevelopedRef = (ref) => DEVELOPED_REF_KINDS.has(canonicalThreadRefKind(ref?.kind));

const LINK_NEXT_ACTIONS = new Set([PLAN_SCENES_ACTION, ...Object.values(DEVELOP_TARGETS).map(({ nextAction }) => nextAction)]);

/** Did linking an idea write this next action, rather than the user? */
export const isLinkNextAction = (text) => LINK_NEXT_ACTIONS.has(text);
