import { useState } from 'react';
import { Link } from '../lib/router/index.js';
import { isUnsaved } from '../lib/runwayCreativeTasks.js';
import { runwayCreativeTask, runwayCreativeImport } from '../services/apiRunwayCreative.js';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair.jsx';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';

const OPTIONS = { silent: true };
const CLIP_FIELDS = ['ratio', 'duration', 'resolution', 'audio', 'startFrame', 'endFrame'];

// One Runway task with its own status line and actions; `onChange(task | null)` replaces or clears only this card.
// `onRemix` refills the form from the saved result.
export default function RunwayCreativeTaskCard({ task, busy, act, onChange, onRemix }) {
  const [confirmingClear, setConfirmingClear] = useState(false);
  const clear = () => (task.status === 'ready' && isUnsaved(task) ? setConfirmingClear(true) : onChange(null));
  return (
    <div className="flex flex-wrap items-center gap-2" aria-live="polite">
      {task.status === 'failed'
        ? <p className={`min-w-0 break-words ${task.failure?.kind === 'moderation' ? 'text-port-warning' : 'text-port-error'}`}>{task.failure?.message ?? 'Runway reported a failed generation.'}</p>
        : <p>{task.status === 'running' ? 'Submitted to Runway.' : task.status === 'ready' ? 'Ready to import.' : task.kind === 'audio' ? 'Saved to Music Tracks.' : 'Saved to Media History.'}</p>}
      {task.status === 'running' && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => act(async () => {
        const { status, outputs, failure } = await runwayCreativeTask({ id: task.id, kind: task.kind }, OPTIONS);
        onChange(status === 'failed' ? { id: task.id, kind: task.kind, status, ...(failure ? { failure } : {}) } : { ...task, status, ...(outputs ? { outputs } : {}) });
      })}>Check status</button>}
      {task.status === 'ready' && task.kind === 'audio' && task.outputs?.map(({ index, label }) => {
        const saved = task.savedAudio?.[index];
        return saved ? (
          <audio key={index} aria-label={label} controls src={`/data/music/${encodeURIComponent(saved.filename)}`} />
        ) : (
          <button key={index} type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => act(async () => {
            const { id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference } = task;
            const savedTrack = await runwayCreativeImport({
              id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference, outputIndex: index,
            }, OPTIONS);
            onChange({ ...task, savedAudio: { ...task.savedAudio, [index]: savedTrack } });
          })}>Save {label} to Music Tracks</button>
        );
      })}
      {task.status === 'ready' && task.kind === 'audio' && Object.keys(task.savedAudio ?? {}).length > 0 &&
        <Link className="underline" to="/music/daw">Open Music DAW</Link>}
      {task.status === 'ready' && task.kind !== 'audio' && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => act(async () => {
        const { id, kind: taskKind, prompt: sentPrompt, model: sentModel, ratio: sentTaskRatio, referenceImages } = task;
        // A video take keeps the settings and frame filenames it was generated with, and the stills stay in the gallery.
        const clip = Object.fromEntries(CLIP_FIELDS.filter(name => task[name] !== undefined).map(name => [name, task[name]]));
        const { key, width, height } = await runwayCreativeImport({
          id, kind: taskKind, prompt: sentPrompt,
          ...(taskKind === 'image' ? { model: sentModel, ...(sentTaskRatio ? { ratio: sentTaskRatio } : {}), ...(referenceImages ? { referenceImages } : {}) } : {}),
          ...(taskKind === 'video' ? { model: sentModel, ...clip } : {}),
        }, OPTIONS);
        onChange({ id, kind: taskKind, key, status: 'imported', ...(width && height ? { width, height } : {}) });
      })}>Save to Media History</button>}
      {task.status === 'imported' && task.width && <p>Saved at {task.width} × {task.height} pixels.</p>}
      {task.status === 'imported' && <Link className="underline" to={`/media/history?preview=${encodeURIComponent(task.key)}`}>Open result</Link>}
      {task.status === 'imported' && task.key && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={onRemix}>Remix</button>}
      {task.status === 'running' && <a className="underline" href="https://app.runwayml.com/" target="_blank" rel="noreferrer">Open Runway</a>}
      {task.status === 'running' && <RenderPracticeOffer />}
      {task.status !== 'running' && (confirmingClear
        ? <ConfirmButtonPair prompt="Discard this unsaved result?" confirmText="Yes, discard" ariaLabel="Confirm discard unsaved result" onConfirm={() => onChange(null)} onCancel={() => setConfirmingClear(false)} />
        : <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={clear}>Clear result</button>)}
    </div>
  );
}
