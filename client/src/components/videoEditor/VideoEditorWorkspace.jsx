import { useId, useRef, useState } from 'react';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import { formatTimecode } from '../../lib/formatters.js';
import { Mic, Square, Trash2 } from '../icons';
import { CaptionedAudio } from '../media/CaptionedMedia.jsx';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import { EditorAudioContext, useEditorAudio } from '../../hooks/useEditorMonitor.js';
import { passPointerFocusProps } from '../../lib/a11yKeyboard';
import useVoiceover from './useVoiceover.js';
import GlitchPreview from './GlitchPreview.jsx';

const small = 'port-studio-btn min-h-7 pointer-coarse:min-h-11';
const strip = 'flex min-w-0 shrink-0 flex-wrap items-center gap-2 rounded border border-port-border bg-port-card px-2 py-1.5 text-xs text-port-text';

function TakeReview({ voice, seek }) {
  const id = useId();
  const { file, startSec, target, durationSec } = voice.take;
  const url = useFileObjectUrl(file);
  const player = useRef(null);
  const [name, setName] = useState((target ? 'Recording ' : 'Voiceover ') + formatTimecode(startSec).replaceAll(':', '-'));
  const saving = voice.phase === 'saving';
  const save = (keep) => { player.current?.pause(); void voice.save(name, keep); };
  const lengthNote = target?.lengthNote?.(durationSec);
  return (
    <div className={strip}>
      <label htmlFor={id}>{target ? `Take for ${target.label}` : `Take at ${formatTimecode(startSec)}`}</label>
      <input id={id} className="min-h-8 w-40 max-w-full rounded border border-port-border bg-port-bg px-2" value={name}
        disabled={saving} maxLength={110} onChange={e => setName(e.target.value)} />
      <CaptionedAudio
        ref={player}
        src={url || undefined}
        transcript={target?.script || target?.text || undefined}
        transcriptLabel="Target script"
        showTranscriptToggle
        aria-label="Review recording"
        controls
        showUnavailableNotice
        wrapperClassName="flex flex-wrap items-center gap-2"
        className="h-9 w-56 max-w-full"
        onPlay={() => seek(startSec, false)}
      />
      <button type="button" className="port-btn port-btn-primary" disabled={saving || !!voice.blocked}
        onClick={() => save(false)}>{saving ? 'Saving…' : !target ? 'Save as new track' : target.key ? 'Use this take' : 'Add to soundtrack'}</button>
      {target?.key && <button type="button" disabled={saving || !!voice.blocked} className={small} onClick={() => save(true)}>Keep as alternative</button>}
      {target && <button type="button" disabled={saving || !!voice.blocked} className={small} onClick={voice.retry}>Record again</button>}
      <button type="button" disabled={saving} className={small} onClick={voice.discard}>Discard take</button>
      {lengthNote && <span role="status" className="text-port-warning">{lengthNote}</span>}
      {voice.blocked && <span role="status">{voice.blocked}</span>}
    </div>
  );
}

export function RecordButton() {
  const editor = useEditorAudio();
  if (!editor) return null;
  const { voice } = editor;
  const arming = voice.phase === 'arming';
  const capturing = voice.capturing;
  return (
    <>
      <button type="button" className={small + ' gap-1' + (capturing ? ' text-port-error' : '')}
        disabled={!capturing && (!!voice.blocked || !!voice.take || voice.phase !== 'idle')}
        aria-label={capturing ? (arming ? 'Cancel recording on timeline' : 'Stop recording on timeline') : undefined}
        title={capturing ? undefined : 'Record a new audio track from the playhead with the picture playing silently'}
        onClick={capturing ? voice.stop : voice.start}>
        {capturing
          ? <><Square size={12} aria-hidden="true" /> {arming ? 'Cancel recording' : 'Stop recording'}</>
          : <><Mic size={15} className="text-port-error" aria-hidden="true" /> Record</>}
      </button>
      {voice.blocked && !voice.take && !capturing && <span className="text-xs text-port-text-muted">{voice.blocked}</span>}
    </>
  );
}

export function RemoveTrack({ name, disabled, onRemove, compact = false, children }) {
  const [confirm, setConfirm] = useState(false);
  if (confirm) return (
    <span className="flex shrink-0 items-center gap-1">
      <button type="button" className={small + ' text-port-error'} disabled={disabled}
        aria-label={'Confirm remove ' + name} onClick={() => { setConfirm(false); onRemove(); }}>Remove</button>
      <button type="button" className={small} onClick={() => setConfirm(false)}>Keep</button>
    </span>
  );
  return (
    <>
      {children}
      <button type="button" aria-label={'Remove ' + name} title={'Remove ' + name} disabled={disabled}
        className={compact ? 'grid size-6 shrink-0 place-items-center rounded text-port-text-muted hover:bg-port-error/10 hover:text-port-error pointer-coarse:size-11' : small}
        onClick={() => setConfirm(true)}>{compact ? <Trash2 size={13} aria-hidden="true" /> : 'Remove'}</button>
    </>
  );
}

export function TrackHeader({ name, trackKey, layer, onMute, onRemove, onEdit }) {
  const { monitor } = useEditorAudio();
  const muted = layer ? layer.muted : monitor.muted.includes(trackKey);
  const solo = monitor.solo === trackKey;
  const toggle = (letter, action, active, fn) => (
    <button type="button" aria-pressed={!!active} aria-label={action + ' ' + name}
      title={action + ' ' + name + (letter === 'S' || !layer ? ' (preview only)' : '')}
      onClick={fn} disabled={!fn}
      className={'grid size-6 shrink-0 place-items-center rounded border font-semibold pointer-coarse:size-11 ' +
        (active ? 'border-port-accent bg-port-accent/20 text-port-accent' : 'border-port-border text-port-text-muted hover:border-port-accent')}>
      {letter}
    </button>
  );
  const controls = (
    <>
      {toggle('M', muted ? 'Unmute' : 'Mute', muted, layer ? onMute : () => monitor.toggleMute(trackKey))}
      {toggle('S', 'Solo', solo, () => monitor.toggleSolo(trackKey))}
    </>
  );
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      {onEdit ? (
        <button type="button" aria-label={`Adjust level for ${name}`} title={`${name} · adjust level`}
          className="min-h-7 min-w-0 flex-1 truncate rounded text-left hover:text-port-accent pointer-coarse:min-h-11"
          onClick={onEdit}>{name}</button>
      ) : <span title={name} className="min-w-0 flex-1 truncate">{name}</span>}
      {onRemove ? <RemoveTrack compact name={name} onRemove={onRemove}>{controls}</RemoveTrack> : controls}
    </div>
  );
}

// Keep the transport outside the movable panes. Stop and unsaved takes must
// stay reachable even with the timeline folded or the stage maximized.
export default function VideoEditorWorkspace({ monitor, recording, ...dock }) {
  const voice = useVoiceover({ ...recording, setSilent: monitor.setSilent });
  return (
    <EditorAudioContext value={{ monitor, voice }}>
      {voice.capturing && (
        <div className={strip}>
          <Mic size={16} className="text-port-error" aria-hidden="true" />
          <span role="status">{voice.phase === 'arming' ? 'Waiting for microphone and picture…' : 'Recording'}</span>
          {voice.phase !== 'arming' && <span className="tabular-nums" ref={voice.elapsed} />}
          <span className="text-port-text-muted">Preview audio off</span>
          <button type="button" className="port-btn port-btn-danger" onClick={voice.stop}>
            <Square size={12} aria-hidden="true" /> {voice.phase === 'arming' ? 'Cancel' : 'Stop recording'}
          </button>
        </div>
      )}
      {voice.phase === 'encoding' && <div className={strip} role="status">Preparing recording…</div>}
      {voice.take && <TakeReview key={voice.take.startSec + (voice.take.target?.label ?? '')} voice={voice} seek={recording.seek} />}
      {voice.error && <div className={strip} role="alert">{voice.error}<button type="button" className={small} onClick={voice.dismiss}>Dismiss</button></div>}
      {/* A mouse press leaves no control holding Space or the arrows; Tab still continues from the clicked control. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" {...passPointerFocusProps}>
        <GlitchPreview>
          <DockWorkspace {...dock} interactivePanelId={voice.capturing ? 'timeline' : null}
            mobileOverride={voice.capturing ? 'timeline' : null} />
        </GlitchPreview>
      </div>
    </EditorAudioContext>
  );
}
