/**
 * The frame vs motion text choice and the camera-move cue a shot prompt carries, shared by the Film and Music Video composers (#25114).
 *
 * A shot has a frame text (what the still shows) and a motion text (what happens from that still). A still
 * reads its frame text, a clip its motion text, and either falls back to the other when its own is empty.
 * The camera move is one labelled addition whose wording comes from the shared camera catalog, so the same
 * move, shot size and authored viewpoint read the same in both editors.
 */

import { CAMERA_FRAMINGS, shotCameraPrompt } from '../cameraMovements.js';
import { promptAddition } from '../modelInput.js';

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

/** The director's text for `view` ('frame' or 'clip'): that view's own text, else the other's, else ''. */
export function shotViewText(view, { frame = '', motion = '' } = {}) {
  const [own, other] = view === 'clip' ? [motion, frame] : [frame, motion];
  return trimmed(own) || trimmed(other);
}

/**
 * The shot context the camera-move wording yields composition to: the authored shot size when it is a catalog
 * framing and whether a viewpoint is already authored. Null when neither is, so the move keeps its stock framing.
 */
export function shotCameraMoveContext({ framing = null, viewpoint = false } = {}) {
  const size = CAMERA_FRAMINGS.includes(framing) ? framing : null;
  return size || viewpoint ? { framing: size, viewpoint: Boolean(viewpoint) } : null;
}

/** The `camera-move` addition for a catalog move (`{ move, speed, endFraming, onBeat, reason }`), or null. */
export const cameraMoveAddition = (camera, context = null) => promptAddition('camera-move', 'Camera move', shotCameraPrompt(camera, context));
