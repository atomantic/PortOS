import RejectUnused from '../../shotStudio/RejectUnused.jsx';
import { takeControl, TAKE_SLOT } from '../../../lib/musicVideoTakes.js';

/** How many of a shot's takes are neither its selected frame, end frame nor clip, nor already rejected. */
const unusedTakeCount = (scene) => (Array.isArray(scene?.takes) ? scene.takes : [])
  .filter((take) => take?.takeId && TAKE_SLOT[take.kind] && take.status !== 'rejected' && scene[TAKE_SLOT[take.kind]] !== take.assetId).length;

/**
 * Rejects every take that is not in use from this scene; other shots can still swap them in.
 * `pending` (useMusicVideoTakes): while its request waits on the reply the button stays disabled.
 */
export default function SceneRejectUnused({ scene, busy = false, pending = null, onReject }) {
  return (
    <RejectUnused count={unusedTakeCount(scene)} busy={busy} saving={Boolean(pending?.has(takeControl.rejectUnused(scene)))}
      onReject={onReject && (() => onReject(scene))}
      title="Keep only the frames and clip in use on this shot; the rest stay available to other shots" />
  );
}
