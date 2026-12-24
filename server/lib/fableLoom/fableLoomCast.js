/**
 * The cast of a scene: one answer for the production plan, the continuity review and the render.
 *
 * `resolveSceneCast` applies the story's protagonist, outfit and on-screen rules to the characters that a
 * scene names, and `castWithoutIdentity` lists the ones a canon-locked image cannot be made with.
 */

import { characterIdentityPackReadiness } from '../story/storyBibleIdentityPack.js';
import { resolveFableLoomProtagonistPresence } from './fableLoomPlayback.js';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * `appearances` are the characters in the picture and `offscreenAppearances` the ones left out of it, both
 * as `{ characterId, wardrobeId, … }`. `named` holds what the scene itself lists. An on-screen protagonist
 * of the story is always in the picture, also when the scene does not list them.
 */
export function resolveSceneCast(named, { node, loom, characterById }) {
  const storyProtagonistId = loom?.protagonistCharacterId;
  const protagonistIds = [...new Set([
    storyProtagonistId, node.interactionWindow?.protagonistCharacterId,
  ].map(text).filter(Boolean))];
  const protagonistPresence = resolveFableLoomProtagonistPresence(node, loom);
  const addsProtagonist = storyProtagonistId
    && protagonistPresence !== 'offscreen'
    && characterById.has(storyProtagonistId)
    && !named.some((appearance) => appearance?.characterId === storyProtagonistId);
  const cast = (addsProtagonist ? [...named, { characterId: storyProtagonistId }] : named).map((appearance) => {
    if (appearance?.characterId !== storyProtagonistId || !loom?.protagonistWardrobeId) return appearance;
    // A selected wardrobe is the default for the protagonist. A locked
    // wardrobe also overrides a stale scene-local selection so a re-render
    // cannot silently change clothes between episodes.
    return loom.protagonistWardrobeLocked || !appearance.wardrobeId
      ? { ...appearance, wardrobeId: loom.protagonistWardrobeId }
      : appearance;
  });
  const isOffscreen = (appearance) => protagonistPresence === 'offscreen'
    && protagonistIds.includes(appearance?.characterId);
  return {
    protagonistId: protagonistIds[0] || null,
    protagonistPresence,
    appearances: cast.filter((appearance) => !isOffscreen(appearance)),
    offscreenAppearances: cast.filter(isOffscreen),
  };
}

/** The characters in the picture whose approved identity images are not complete. */
export const castWithoutIdentity = (appearances, characterById) => appearances
  .map(({ characterId }) => characterById.get(characterId))
  .filter((character) => character && characterIdentityPackReadiness(character).status !== 'ready');
