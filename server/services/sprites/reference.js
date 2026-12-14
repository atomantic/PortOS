/** Sprites — public entry point for the turnaround-first reference workflow. */

export {
  attachReferenceCandidate, getReferenceSet, listReferenceSources, listSpriteThumbnails,
  loadManifest, requireAnimatable, requireCharacter, requireTrack,
} from './referenceManifest.js';
export { forkSprite, startReferenceGeneration } from './referenceGeneration.js';
export {
  assertReferenceAnchorUnlockable, assertReferenceMainUnlockable, assertReferenceTurnaroundUnlockable,
  lockReference, patchSpriteRecord, unlockReferenceAnchor, unlockReferenceMain, unlockReferenceTurnaround,
} from './referenceLocking.js';
