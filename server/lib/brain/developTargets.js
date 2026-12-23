/**
 * What an idea can be developed as: each `target`'s thread ref kind and the first next action its thread carries, plus `isDevelopedRef` and `isLinkNextAction`.
 */

import { canonicalThreadRefKind } from '../threadRefKinds.js';

export const DEVELOP_TARGETS = Object.freeze({
  screenplay: { refKind: 'work', nextAction: 'Write the opening scene' },
  'music-video': { refKind: 'music-video', nextAction: 'Choose the song' },
  storyboard: { refKind: 'storyboard', nextAction: 'Sketch the first beats' },
  'story-builder': { refKind: 'story-builder', nextAction: 'Lock the idea' },
  // Steps on the way, for a creative sketch: they ask for nothing next, and the idea stays open for a project.
  'mood-board': { refKind: 'mood-board', nextAction: '' },
  track: { refKind: 'track', nextAction: '' },
  'catalog-idea': { refKind: 'catalog.ingredient', nextAction: '' },
});

/** The next action of a Music Video that already has its song. */
export const PLAN_SCENES_ACTION = 'Plan the scenes';

/** Only a finished sketch can be made into one of these. */
export const SKETCH_ONLY_TARGETS = Object.freeze(Object.keys(DEVELOP_TARGETS).filter((target) => !DEVELOP_TARGETS[target].nextAction));

export const DEVELOPED_REF_KIND_IDS = Object.freeze(Object.values(DEVELOP_TARGETS).map(({ refKind }) => refKind));
const PROJECT_REF_KINDS = new Set(Object.values(DEVELOP_TARGETS).filter(({ nextAction }) => nextAction).map(({ refKind }) => refKind));

/** Does this thread ref point at a project an idea was developed into? */
export const isDevelopedRef = (ref) => PROJECT_REF_KINDS.has(canonicalThreadRefKind(ref?.kind));

const LINK_NEXT_ACTIONS = new Set([PLAN_SCENES_ACTION, ...Object.values(DEVELOP_TARGETS).map(({ nextAction }) => nextAction).filter(Boolean)]);

/** Did linking an idea write this next action, rather than the user? */
export const isLinkNextAction = (text) => LINK_NEXT_ACTIONS.has(text);
