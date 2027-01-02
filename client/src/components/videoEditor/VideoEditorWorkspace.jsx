import { useId, useMemo, useRef, useState } from 'react';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import { formatTimecode } from '../../lib/formatters.js';
import { Mic, SlidersHorizontal, Square, Trash2 } from '../icons';
import useDismissablePopover from '../../hooks/useDismissablePopover.js';
import { CaptionedAudio } from '../media/CaptionedMedia.jsx';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import { EditorAudioContext, useEditorAudio } from '../../hooks/useEditorMonitor.js';
import { passPointerFocusProps } from '../../lib/a11yKeyboard';
import useVoiceover from './useVoiceover.js';
import useVoiceoverEdit from './useVoiceoverEdit.js';
import GlitchPreview from './GlitchPreview.jsx';

const small = 'port-studio-btn min-h-7 pointer-coarse:min-h-11';
const strip = 'flex min-w-0 shrink-0 flex-wrap items-center gap-2 rounded border border-port-border bg-port-card px-2 py-1.5 text-xs text-port-text';

const adjustments = [
  ['normalize', 'Normalize', 'Aim for −16 LUFS and leave 2 dB of peak headroom'],
  ['clean', 'Clean up', 'Reduce low rumble and harsh S sounds'],
  ['level', 'Even out speech', 'Lift quieter syllables by up to 6 dB'],
];

function ReviewLevel({ pending, edit, compare, peak, retry }) {
  if (pending) return 'Adjusting audio…';
  if (edit?.error) return <>{edit.error} <button type="button" className={small} onClick={retry}>Retry</button></>;
  if (edit?.file && !compare) return `${edit.lufs.toFixed(1)} LUFS · ${edit.peak.toFixed(1)} dBTP`;
  if (!peak) return 'No signal. Check your microphone.';
  return `Original peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS${peak < 0.1 ? ' · Try Normalize' : ''}`;
}

function TakeReview({ voice, seek, mix }) {
  const id = useId();
  const { file, startSec, target, durationSec, channels, peak } = voice.take;
  const existing = !!target?.sourceFilename;
  const { settings, setSettings, edit, pending } = useVoiceoverEdit(channels);
  const [compare, setCompare] = useState(false);
  const original = useFileObjectUrl(file);
  const adjusted = useFileObjectUrl(edit?.file);
  const url = compare || !edit?.file ? original : adjusted;
  const player = useRef(null);
  const playing = !!url && mix?.url === url;
  const track = target?.key ? mix?.trackFor(target.key) : null;
  const stale = !!target?.key && !!mix && (!track || (existing && track.filename !== target.sourceFilename));
  const stop = () => {
    player.current?.pause();
    if (playing) mix.stop();
  };
  const [name, setName] = useState(existing ? target.label.replace(/\.wav$/i, '').slice(0, 100) + ' (edit)'
    : (target ? 'Recording ' : 'Voiceover ') + formatTimecode(startSec).replaceAll(':', '-'));
  const saving = voice.phase === 'saving';
  const disabled = saving || !!voice.blocked || stale || pending || !!edit?.error || compare || ((existing || !!edit?.file) && !adjusted);
  const save = (keep) => { stop(); void voice.save(name, keep, edit?.file); };
  const lengthNote = target?.lengthNote?.(durationSec);
  return (
    <div className={strip + ' max-h-[50dvh] overflow-y-auto'}>
      <label className="min-w-0 break-words" htmlFor={id}>{existing ? 'Touch up voiceover' : target ? `Take for ${target.label}` : `Take at ${formatTimecode(startSec)}`}</label>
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
        wrapperClassName="flex min-w-0 max-w-full flex-wrap items-center gap-2"
        className="h-9 w-56 max-w-full"
        onPlay={() => { if (playing) mix.stop(); seek(startSec, false); }}
      />
      {mix && <button type="button" className={small} disabled={!playing && (!url || stale || saving || pending || !!edit?.error)}
        onClick={() => { stop(); if (!playing) mix.play(voice.take, url); }}>{playing ? 'Stop preview' : 'Hear in film'}</button>}
      <div role="group" aria-label="Voice adjustments" className="flex min-w-0 flex-wrap items-center gap-1">
        {adjustments.map(([key, label, hint]) => (
          <label className={small} title={hint} key={key} htmlFor={id + key}>
            <input type="checkbox" id={id + key} aria-description={hint} className="accent-port-accent" disabled={saving} checked={!!settings[key]}
              onChange={event => { stop(); setCompare(false); setSettings({ ...settings, [key]: event.target.checked }); }} />
            {label}
          </label>
        ))}
        {edit?.file && <button type="button" className={small} disabled={saving} aria-pressed={compare}
          onClick={() => { stop(); setCompare(!compare); }}>{compare ? 'Hear edit' : 'Hear original'}</button>}
      </div>
      <span role="status" className="text-port-text-muted tabular-nums">
        <ReviewLevel pending={pending} edit={edit} compare={compare} peak={peak} retry={() => setSettings({ ...settings })} />
      </span>
      <button type="button" className="port-btn port-btn-primary" disabled={disabled}
        onClick={() => save(false)}>{saving ? 'Saving…' : !target ? 'Save as new track' : target.key ? 'Use this take' : 'Add to soundtrack'}</button>
      {target?.key && <button type="button" disabled={disabled} className={small} onClick={() => save(true)}>Keep as alternative</button>}
      {target && !existing && <button type="button" disabled={saving || !!voice.blocked} className={small} onClick={() => { stop(); voice.retry(); }}>Record again</button>}
      <button type="button" disabled={saving} className={small} onClick={() => { stop(); voice.discard(); }}>{existing ? 'Cancel' : 'Discard take'}</button>
      {edit?.file && (voice.keepOriginal ? <span className="text-port-text-muted">Saving keeps the original in Takes.</span>
        : <a className="text-port-accent underline" href={original} download={name + ' (original).wav'}>Download original</a>)}
      {stale && <span role="status" className="text-port-warning">The cue changed. Open the current take to edit it.</span>}
      {edit?.file && edit.peak + 20 * Math.log10(track?.gain ?? 1) > 0 && (
        <span role="status" className="text-port-warning">This track’s gain could clip the edit. Lower Gain before playback.</span>
      )}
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
          : <><Mic size={15} className="text-port-error" aria-hidden="true" /><span className="@max-[38rem]:sr-only">Record</span></>}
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
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const nameRef = useRef(null);
  useDismissablePopover(open, () => setOpen(false), { triggerRef: nameRef, ref: rootRef, event: 'pointerdown' });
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
    <div ref={rootRef} className="flex min-w-0 flex-1 items-center gap-0.5">
      {onEdit ? (
        <button type="button" aria-label={`Adjust level for ${name}`} title={`${name} · adjust level`}
          className="min-h-7 min-w-0 flex-1 truncate rounded text-left hover:text-port-accent max-sm:hidden pointer-coarse:min-h-11"
          onClick={onEdit}>{name}</button>
      ) : <span title={name} className="min-w-0 flex-1 truncate max-sm:hidden">{name}</span>}
      {/* A phone has room for the name only: tapping it lays the buttons over the row. */}
      <button ref={nameRef} type="button" aria-label={`Sound controls for ${name}`} title={name} aria-expanded={open}
        className="min-h-7 min-w-0 flex-1 truncate rounded text-left hover:text-port-accent sm:hidden pointer-coarse:min-h-11"
        onClick={() => setOpen((value) => !value)}>{name}</button>
      <div className={'sm:contents ' + (open ? 'absolute left-full top-0 z-30 flex h-full items-center gap-1 rounded border border-port-border bg-port-card px-1 shadow-lg' : 'hidden')}>
        {onEdit && (
          <button type="button" aria-label={`Level and settings for ${name}`} title="Level and settings"
            className="grid size-6 shrink-0 place-items-center rounded border border-port-border text-port-text-muted hover:border-port-accent sm:hidden pointer-coarse:size-11"
            onClick={() => { setOpen(false); onEdit(); }}><SlidersHorizontal size={13} aria-hidden="true" /></button>
        )}
        {onRemove ? <RemoveTrack compact name={name} onRemove={onRemove}>{controls}</RemoveTrack> : controls}
      </div>
    </div>
  );
}

// Keep the transport outside the movable panes. Stop and unsaved takes must
// stay reachable even with the timeline folded or the stage maximized.
export default function VideoEditorWorkspace({ monitor, recording, ...dock }) {
  const voice = useVoiceover({ ...recording, setSilent: monitor.setSilent });
  const audioContext = useMemo(() => ({ monitor, voice }), [monitor, voice]);
  return (
    <EditorAudioContext value={audioContext}>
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
      {voice.take && <TakeReview key={voice.take.startSec + (voice.take.target?.label ?? '')} voice={voice} seek={recording.seek} mix={recording.mix} />}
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
