/**
 * Creative Director scenes that wait for the user (`scene.renderHold`, #25880): which
 * scenes are held, what may still render around them, and when Resume can do nothing.
 *
 * Dependency-free so the project page reads the same rule as the server.
 */

/** A scene that waits for the user's decision and must not be rendered without it. */
export const isHeldScene = (scene) => scene?.status === 'failed' && Boolean(scene.renderHold);

/**
 * The first scene that may render now. A scene that continues from a held one
 * waits with it: its start frame is the last frame of the clip still undecided.
 */
export function nextRunnableScene(sortedScenes) {
  let waiting = false;
  for (const scene of sortedScenes) {
    const chained = waiting && scene.useContinuationFromPrior === true;
    if (scene.status === 'pending' && !chained) return scene;
    waiting = isHeldScene(scene) || (chained && scene.status !== 'accepted');
  }
  return undefined;
}

export const heldScenesReason = (scenes) => scenes.filter(isHeldScene).map((scene) => scene.renderHold.reason).join(' ');

/** The reason Resume can do nothing until the user decides on a held scene, or null. */
export function resumeBlockedByHeldScenes(project) {
  if (project.directive) return null;
  const scenes = [...(project.treatment?.scenes || [])].sort((a, b) => a.order - b.order);
  if (!scenes.some(isHeldScene) || nextRunnableScene(scenes)) return null;
  return scenes.some((scene) => scene.status === 'rendering' || scene.status === 'evaluating') ? null : heldScenesReason(scenes);
}
