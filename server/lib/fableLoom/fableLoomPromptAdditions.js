/**
 * The labeled text PortOS adds after a FableLoom scene's own render prompt: camera direction and the
 * story's style notes.
 *
 * The scene buttons (`client/src/components/fableloom/sceneMediaRequests.js`) and the episode batch
 * (`fableLoomProduction.js`) both compose here, so one scene gets the same prompt either way. The
 * linked universe and series style is not added here: the visual compiler adds it on the server.
 *
 * Browser code imports this module, so it stays free of `modelInput.js`, which pulls in zod.
 */

import { FABLELOOM_CAMERA_MOVEMENTS } from './fableLoomCameraMovements.js';

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * `authored` plus each addition after it, as `{ prompt, promptAdditions }`. Pass `cameraMovement`
 * only for a clip of the scene itself: a still has no camera move, and an exit clip leaves the scene.
 */
export function composeFableLoomPrompt(authored, { loom, cameraMovement = '' } = {}) {
  const movement = trimmed(cameraMovement);
  const direction = FABLELOOM_CAMERA_MOVEMENTS.find((move) => move.value === movement)?.prompt || movement;
  const style = trimmed(loom?.styleNotes);
  const promptAdditions = [
    ...(direction ? [{ id: 'camera-direction', label: 'Camera direction', text: `Camera direction: ${direction}` }] : []),
    ...(style ? [{ id: 'loom-style', label: 'Loom style', text: `Style: ${style}` }] : []),
  ];
  return {
    prompt: [authored, ...promptAdditions.map((item) => item.text)].filter(Boolean).join('\n\n'),
    ...(promptAdditions.length ? { promptAdditions } : {}),
  };
}
