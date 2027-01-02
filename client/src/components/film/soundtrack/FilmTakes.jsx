// The takes one soundtrack track keeps: hear another in place, play it instead, or forget it.
import AnimateVoice from './AnimateVoice.jsx';
import { takeLengthNote } from '../../../lib/filmScript.js';
import { describeTake } from './filmAudioSources.js';

const button = 'port-studio-btn';
const nameOf = (take) => take.label || take.filename;

export default function FilmTakes({ shot, target, track, disabled, auditioning, brokenFiles, filing, onAudition, onStopAudition, onUse, onRemove }) {
  if (!track.takes?.length) return <AnimateVoice target={target} shot={shot} take={track} filing={filing} />;
  return (
    <section aria-label={`Takes for ${target.label}`} className="space-y-1 text-[11px]">
      <h5 className="font-semibold text-port-text-muted">Takes</h5>
      <p className="break-all">Playing: {nameOf(track)}{describeTake(track) && <span className="text-port-text-muted"> · {describeTake(track)}</span>}</p>
      <AnimateVoice target={target} shot={shot} take={track} filing={filing} />
      <ul className="space-y-1.5">
        {track.takes.map((take) => {
          const playing = auditioning === take.filename;
          const lengthNote = takeLengthNote(track, take);
          return (
            <li key={take.filename} className="space-y-1 rounded border border-port-border/60 p-1.5">
              <p className="break-all">{nameOf(take)}{describeTake(take) && <span className="text-port-text-muted"> · {describeTake(take)}</span>}</p>
              {lengthNote && <p className="text-port-warning">{lengthNote}</p>}
              {brokenFiles[take.filename] && <p role="alert" className="text-port-error">This take is missing or could not play on this machine.</p>}
              <div className="flex flex-wrap gap-1.5">
                <AnimateVoice target={target} shot={shot} take={take} filing={filing} />
                {onAudition && <button type="button" className={button} disabled={disabled && !playing} aria-label={`${playing ? 'Stop' : 'Audition'} ${nameOf(take)}`}
                  onClick={() => (playing ? onStopAudition() : onAudition(target, take))}>{playing ? 'Stop' : 'Audition'}</button>}
                <button type="button" className={button} disabled={disabled} aria-label={`Use this take: ${nameOf(take)}`} onClick={() => onUse(take)}>Use this take</button>
                <button type="button" className={button} disabled={disabled} aria-label={`Remove take ${nameOf(take)}`} title="The file stays in the audio library" onClick={() => onRemove(take)}>Remove</button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
