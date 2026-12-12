import { useEffect, useState } from 'react';
import CodePanel from '../music/CodePanel';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { ensureCodeAnimationSoundtrackTrack } from '../../services/apiCodeAnimation.js';
import { formatCount } from '../../lib/formatters';

// Mirrors MAX_SCENE in server/services/musicCode.js.
const SCRIPT_MAX = 20000;

const inputClass = 'w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-port-accent focus:outline-none';
const labelClass = 'mb-1 block text-xs text-gray-400';

/** The animation's own words, offered as the coding model's script. */
export function animationScript(job) {
  const input = job?.input || {};
  return [
    input.title || job?.title || '',
    input.concept || '',
    input.onScreenText ? `On-screen text:\n${input.onScreenText}` : '',
  ].map((part) => part.trim()).filter(Boolean).join('\n\n');
}

/**
 * A coding model writes the soundtrack as Strudel, Tone.js or SuperCollider
 * code from the animation script, at the film's length. The take saves onto
 * the animation's soundtrack track (created on the first save), which then
 * becomes the animation's audio.
 */
export default function CodeAnimationCodeScore({
  job, trackId, description, filmSec, onSaved,
}) {
  const [script, setScript] = useState(() => animationScript(job));
  useEffect(() => { setScript(animationScript(job)); }, [job?.id]);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);
  const providerPicker = <DefaultModelRunsOn />;

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="ca-soundtrack-script" className={labelClass}>Animation script (sent to the coding model)</label>
        <textarea id="ca-soundtrack-script" rows={4} value={script} maxLength={SCRIPT_MAX}
          onChange={(event) => setScript(event.target.value)}
          className={`${inputClass} resize-y`} />
        {script.length > SCRIPT_MAX && (
          <p role="alert" className="text-xs text-port-warning">The script has {formatCount(script.length)} characters; the limit is {formatCount(SCRIPT_MAX)}.</p>
        )}
      </div>
      <CodePanel
        trackId={trackId || null}
        draftKey={`code-animation:${job.id}`}
        resolveTrackId={async () => (await ensureCodeAnimationSoundtrackTrack(job.id, { silent: true }))?.trackId}
        description={description}
        scene={script}
        fixedLengthSec={filmSec || null}
        title=""
        providerId={selection.providerId}
        model={selection.model}
        effort={selection.effort}
        providerPicker={providerPicker}
        onRendered={onSaved}
      />
    </div>
  );
}
