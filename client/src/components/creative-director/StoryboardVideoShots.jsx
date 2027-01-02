import { formatTimecode, plural } from '../../lib/formatters';
import { STORYBOARD_VIDEO_LIMITS } from '../../../../server/lib/storyboard/storyboardVideo.js';

/**
 * The shots a storyboard gives a new Video draft, exactly as they are written:
 * each panel's prompt, length and drawing. The draft runs their total.
 * `useDrawings` is the choice to start each shot from its drawing.
 */
export default function StoryboardVideoShots({ plan, useDrawings, onUseDrawingsChange }) {
  const trimmed = plan.shots.filter((shot) => shot.trimmed).length;
  const drawn = plan.shots.filter((shot) => shot.image).length;
  return (
    <section aria-label="Shots from the storyboard" className="space-y-2">
      <p className="text-sm text-port-text-muted">
        {plural(plan.shots.length, 'shot')}, one per panel, <span className="tabular-nums">{formatTimecode(plan.totalSeconds)}</span> in all.
        {' '}Changing the brief, style or production settings later has the director rewrite them.
      </p>
      {plan.problem && <p role="alert" className="text-sm text-port-error">{plan.problem}</p>}
      {trimmed > 0 && <p className="text-sm text-port-warning">{plural(trimmed, 'panel')} longer than {STORYBOARD_VIDEO_LIMITS.shotMaxSec} s {trimmed === 1 ? 'is' : 'are'} cut to {STORYBOARD_VIDEO_LIMITS.shotMaxSec} s, the longest Video shot.</p>}
      <ol className="space-y-1.5 max-h-80 overflow-auto" aria-label="Shot prompts">
        {plan.shots.map((shot, index) => (
          <li key={shot.sceneId} className="rounded border border-port-border p-2 text-xs text-gray-400">
            <p className="flex items-baseline gap-2 text-sm text-white">
              <span className="min-w-0 flex-1 truncate">{index + 1}. {shot.label}</span>
              <span className="shrink-0 tabular-nums text-gray-400">{shot.durationSeconds} s</span>
            </p>
            <div className="flex items-start gap-2">
              {shot.image && <img src={`/data/images/${encodeURIComponent(shot.image)}`} alt={`Drawing for shot ${index + 1}`} loading="lazy" className="w-16 h-11 shrink-0 rounded border border-port-border object-cover" />}
              <p className="min-w-0 break-words">{shot.prompt}</p>
            </div>
          </li>
        ))}
      </ol>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={useDrawings && drawn > 0} disabled={drawn === 0} onChange={(event) => onUseDrawingsChange(event.target.checked)} />
        Start each shot from its drawing
      </label>
      <p className="text-sm text-port-text-muted">
        {drawn} of {plural(plan.shots.length, 'shot')} {drawn === 1 ? 'has' : 'have'} a drawing.
        {!useDrawings && ' The drawings stay on the board; clips are made from the words.'}
      </p>
    </section>
  );
}
