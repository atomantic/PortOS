import { AlertTriangle } from '../../icons';
import { sceneHasAuthoredSpan } from '../../../lib/musicVideoLayers.js';

/**
 * The native clip's usable duration compared with the authored shot span. "Trim to clip" moves the cut
 * (`moveEnd`, as the End field does) so the next shot follows and a linked storyboard is told; a shot
 * with no span has no cut to move and takes the end as a plain patch.
 */
export default function SceneClipCoverageNotice({ scene, playback, onChange, moveEnd }) {
  const { underCovered, spanSec, playedSec, canLoop } = playback;
  const trim = () => {
    const endSec = Math.round((scene.startSec + playedSec) * 1000) / 1000;
    if (moveEnd && sceneHasAuthoredSpan(scene)) moveEnd(scene.sceneId, endSec);
    else onChange({ endSec });
  };
  return underCovered && (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 px-2 py-1.5 text-xs text-port-warning">
      <AlertTriangle size={13} className="shrink-0" />
      <span className="min-w-0 flex-1 basis-48">
        Shot runs {spanSec.toFixed(1)}s but its clip is {playedSec.toFixed(1)}s — the render won&apos;t repeat it.
        Trim the shot, continue or regenerate a longer clip{canLoop ? ', or loop it on purpose.' : '.'}
      </span>
      <button type="button" onClick={trim}
        className="rounded bg-port-bg border border-port-border px-2 py-1 min-h-[44px] pointer-fine:sm:min-h-0 text-port-text">Trim to clip</button>
      {canLoop && (
        <button type="button" onClick={() => onChange({ loop: true })}
          className="rounded bg-port-bg border border-port-border px-2 py-1 min-h-[44px] pointer-fine:sm:min-h-0 text-port-text">Loop clip</button>
      )}
    </div>
  );
}
