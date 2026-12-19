import { useId, useRef, useState } from 'react';
import { formatTimecode } from '../../../lib/formatters.js';
import { inspectMusicVideoReference } from '../../../services/apiMusicVideo.js';
import { updateStoryboardPanel } from '../../../services/apiStoryboards.js';
import GalleryVideoPicker from '../../videoGen/GalleryVideoPicker.jsx';
import toast from '../../ui/Toast';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { STORYBOARD_LIMITS } from '../../../../../server/lib/storyboard/storyboardVocabulary.js';
import { reviewButtonClass as buttonClass, reviewFieldClass as fieldClass } from '../controlClasses.js';

const timestamp = (sec) => formatTimecode(sec);
const range = ({ startSec, endSec }) => `${timestamp(startSec)}–${timestamp(endSec)}`;
const rhythm = (ms) => ms == null ? '' : ms === 0 ? 'Cut on a measured beat' : `Cut ${Math.abs(ms)} ms ${ms > 0 ? 'before' : 'after'} a measured beat`;
const AUDIO_STATUS = {
  silent: 'No audible soundtrack detected.',
  failed: 'Audio could not be analyzed.',
  unreliable_grid: 'Audio is present, but no reliable beat grid was found.',
};

export default function ReferenceBreakdownPanel({ projectId, storyboard, locked, onSaved }) {
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [file, setFile] = useState(null);
  const [record, setRecord] = useState(null);
  const [selected, setSelected] = useState([]);
  const [panelId, setPanelId] = useState('');
  const [idea, setIdea] = useState('');
  const [pending, setPending] = useState(null);
  const [error, setError] = useState(null);
  const player = useRef(null);
  const operation = useRef(null);
  const panels = storyboard?.beats.flatMap((beat) => beat.panels.map((panel, index) => ({
    id: panel.id, notes: panel.notes, label: `${beat.title || 'Untitled beat'} · Panel ${index + 1}${panel.action ? ` · ${panel.action.slice(0, 60)}` : ''}`,
  }))) || [];
  const target = panels.find((panel) => panel.id === panelId);
  const chosen = record?.segments.filter((segment) => selected.includes(segment.startSec)) || [];
  const evidence = [`Video reference: ${file}`, ...chosen.map((segment) => {
    const cue = rhythm(segment.beatOffsetMs);
    return `• ${range(segment)}${cue ? ` · ${cue}` : ''}`;
  })].join('\n');
  const prefix = '\n\nIdea to try: ';
  const remaining = STORYBOARD_LIMITS.notes - evidence.length - (target?.notes ? target.notes.length + 2 : 0);
  const ideaLimit = Math.max(0, remaining - prefix.length);
  const over = remaining < 0 || isTextOverLimit(idea.trim(), ideaLimit);

  const choose = (item) => {
    setPicking(false);
    if (item.filename === file) return;
    setFile(item.filename);
    setRecord(null);
    setSelected([]);
    setIdea('');
    setError(null);
  };

  const run = async (kind, perform) => {
    if (operation.current) return;
    operation.current = kind;
    setPending(kind);
    setError(null);
    try {
      await perform();
    } catch (err) {
      setError(err.message || 'Please try again.');
    } finally {
      operation.current = null;
      setPending(null);
    }
  };

  const analyze = () => run('analyze', async () => {
    const next = await inspectMusicVideoReference(projectId, file, { silent: true });
    setRecord(next);
    setSelected([]);
  });

  const save = () => run('save', async () => {
    const appendNotes = idea.trim() ? evidence + prefix + idea.trim() : evidence;
    const board = await updateStoryboardPanel(storyboard.id, target.id, { appendNotes }, { silent: true });
    onSaved(board.id);
    setSelected([]);
    setIdea('');
    toast.success('Reference notes added to the panel');
  });

  const seek = (at) => {
    if (player.current) player.current.currentTime = at;
  };

  return <div className="min-w-0 space-y-3 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={buttonClass} disabled={!!pending} onClick={() => setPicking(true)}>{file ? 'Change video' : 'Pick a gallery video'}</button>
      {file && <button type="button" className={buttonClass} disabled={!!pending} onClick={analyze}>{pending === 'analyze' ? 'Analyzing locally…' : record ? 'Analyze again' : 'Analyze locally'}</button>}
      {file && <span className="break-all text-port-text-muted">{file}</span>}
    </div>
    <GalleryVideoPicker open={picking} onClose={() => setPicking(false)} onSelect={choose} />
    {error && <p role="alert" className="text-port-error">{error}</p>}
    {pending === 'analyze' && <p role="status">Measuring picture cuts and audio. Nothing is sent to a model.</p>}
    {record && <>
      <div className="grid gap-3 lg:grid-cols-2">
        <video ref={player} key={file} controls playsInline preload="metadata" src={`/data/videos/${encodeURIComponent(file)}`}
          aria-label="Reference video and soundtrack" className="aspect-video w-full min-w-0 rounded border border-port-border bg-black object-contain" />
        <details className="min-w-0">
          <summary className="min-h-[44px] cursor-pointer py-2">Contact sheet</summary>
          <img src={record.contactSheet.url} alt="Frames sampled from the reference, in chronological order" loading="lazy" className="h-auto max-w-full rounded" />
        </details>
      </div>
      <p className="text-port-text-muted">
        {record.audio.status === 'reliable_grid' ? `Estimated tempo: ${Math.round(record.audio.bpm)} BPM. Cut alignment shows timing, not what made a sound.` : AUDIO_STATUS[record.audio.status]}
        {record.audio.truncatedAtSec != null && ` Audio measured through ${timestamp(record.audio.truncatedAtSec)}.`}
      </p>
      {record.audioPreviews.clips.length > 0 && <details>
        <summary className="min-h-[44px] cursor-pointer py-2">Listen to audio samples</summary>
        {record.audioPreviews.clips.map((clip) => <div key={clip.startSec} className="mb-2">
          <p className="text-port-text-muted">{range(clip)}</p>
          <audio controls preload="none" src={clip.url} aria-label={`Audio from ${range(clip)}`} className="w-full" />
        </div>)}
      </details>}
      {record.cutStatus === 'failed' && <p role="status">Cut detection did not finish. You can still inspect the contact sheet and video.</p>}
      {record.cutStatus === 'none' && <p className="text-port-text-muted">No hard cuts detected. A dissolve or brief insert may not appear as a separate segment.</p>}
      {record.cutLimitReached && <p className="text-port-text-muted">Cut list reached its limit. The remaining video isn’t listed as one shot.</p>}
      {record.segments.length > 0 && <fieldset className="min-w-0 space-y-1">
        <legend>Measured timeline</legend>
        <p className="text-port-text-muted">Pick ranges to keep as references, not as new shots.</p>
        <ul className="max-h-80 space-y-1 overflow-y-auto">
          {record.segments.map((segment) => <li key={segment.startSec} className="flex flex-wrap items-center gap-x-3 rounded border border-port-border px-2">
            <label className="flex min-h-[44px] items-center gap-2">
              <input type="checkbox" checked={selected.includes(segment.startSec)} disabled={!!pending} onChange={(e) => {
                const checked = e.target.checked;
                setSelected((prev) => checked ? [...prev, segment.startSec] : prev.filter((at) => at !== segment.startSec));
              }} />
              {range(segment)}
            </label>
            <button type="button" className={buttonClass} aria-label={`Seek to ${timestamp(segment.startSec)}`} onClick={() => seek(segment.startSec)}>Seek</button>
            {segment.beatOffsetMs != null && <span className="text-port-text-muted">{rhythm(segment.beatOffsetMs)}</span>}
          </li>)}
        </ul>
      </fieldset>}
      {chosen.length > 0 && (panels.length ? (
        <div className="space-y-2 rounded border border-port-border p-3">
          <label htmlFor={`${id}-panel`} className="block">Storyboard panel
            <select id={`${id}-panel`} value={target?.id || ''} className={fieldClass} onChange={(e) => setPanelId(e.target.value)} disabled={locked || !!pending}>
              <option value="">Choose where to keep the notes</option>
              {panels.map((panel) => <option key={panel.id} value={panel.id}>{panel.label}</option>)}
            </select>
          </label>
          <label htmlFor={`${id}-idea`} className="block">What to borrow <span className="text-port-text-muted">(optional)</span>
            <LimitedTextarea id={`${id}-idea`} rows={2} value={idea} limit={ideaLimit} className={fieldClass} onChange={(e) => setIdea(e.target.value)} disabled={locked || !!pending} />
          </label>
          <button type="button" className={buttonClass} disabled={locked || !!pending || !target || over} onClick={save}>{pending === 'save' ? 'Adding notes…' : 'Add to panel notes'}</button>
          {remaining < 0 && <p className="text-port-error">Select fewer ranges to fit the panel’s Notes.</p>}
        </div>
      ) : <p className="text-port-text-muted">Add a storyboard panel to give these references a place to go.</p>)}
    </>}
  </div>;
}
