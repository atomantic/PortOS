/**
 * What an idea can be developed as: each `target`'s thread ref kind and the first next action its thread carries, plus `isDevelopedRef`.
 */

import { canonicalThreadRefKind } from '../threadRefKinds.js';

export const DEVELOP_TARGETS = Object.freeze({
  screenplay: { refKind: 'work', nextAction: 'Write the opening scene' },
  'music-video': { refKind: 'music-video', nextAction: 'Choose the song' },
  storyboard: { refKind: 'storyboard', nextAction: 'Sketch the first beats' },
  'story-builder': { refKind: 'story-builder', nextAction: 'Lock the idea' },
});

const DEVELOPED_REF_KINDS = new Set(Object.values(DEVELOP_TARGETS).map(({ refKind }) => refKind));

/** Does this thread ref point at a project an idea was developed into? */
export const isDevelopedRef = (ref) => DEVELOPED_REF_KINDS.has(canonicalThreadRefKind(ref?.kind));
