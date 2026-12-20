import { useSearchParams } from '../../lib/router/index.js';
import {
  MUSIC_VIDEO_SHOT_PARAM, MUSIC_VIDEO_SLOT_PARAM, musicVideoShotOf, musicVideoShotPath,
} from '../../lib/musicVideoFiling.js';
import ShotFilingChipShell from './ShotFilingChipShell';

/**
 * "Rendering for music video shot <id>" on the Image Gen and Video Gen forms while the URL
 * names a shot (a Remix, Continue or Send to Video from one of its takes): the finished render is
 * added to the shot as a candidate take and the chosen take stays. **Don't add to shot** drops the
 * shot but keeps the video, so the next render is filed into its collection only.
 */
export default function MusicVideoShotFilingChip({ disabled = false }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const target = musicVideoShotOf(searchParams);
  if (!target?.sceneId) return null;
  const detach = () => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    next.delete(MUSIC_VIDEO_SHOT_PARAM);
    next.delete(MUSIC_VIDEO_SLOT_PARAM);
    return next;
  }, { replace: true });
  return (
    <ShotFilingChipShell openTo={musicVideoShotPath(target)} clearLabel="Don't add to shot" onClear={detach} disabled={disabled}>
      Rendering for music video shot <span className="font-mono text-port-text">{target.sceneId}</span>{target.slot ? ' (end frame)' : ''}; it is added to the shot as a candidate take.
    </ShotFilingChipShell>
  );
}
