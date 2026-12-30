import { useState } from 'react';
import { Loader2 } from '../components/icons';
import { Link } from '../lib/router/index.js';
import { isStaleRunningTask, isUnsaved } from '../lib/runwayCreativeTasks.js';
import { runwayCreativeTask, runwayCreativeImport } from '../services/apiRunwayCreative.js';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair.jsx';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';

const OPTIONS = { silent: true };
const CLIP_FIELDS = ['ratio', 'duration', 'resolution', 'audio', 'startFrame', 'endFrame'];

// One Runway task with its own status line and actions; `onChange(task | null)` replaces or clears only this card.
// `onRemix` refills the form from the saved result.
export default function RunwayCreativeTaskCard({ task, busy, isBusy, act, onChange, onRemix }) {
  const [confirmingAction, setConfirmingAction] = useState(null);
  const actionBusy = (key) => (isBusy ? isBusy(key) : !!busy);
  const disconnecting = isBusy ? isBusy('disconnect') : false;
  const checkingStatus = actionBusy(`task-status:${task.id}`);
  const importingMedia = actionBusy(`task-import:${task.id}`);
  const remixing = actionBusy(`task-remix:${task.id}`);
  const taskBusy = isBusy
    ? isBusy((key) => (
        key === `task-status:${task.id}`
        || key === `task-import:${task.id}`
        || key.startsWith(`task-import:${task.id}:`)
        || key === `task-remix:${task.id}`
      ))
    : !!busy;
  const staleRunning = isStaleRunningTask(task);
  const clearDisabled = taskBusy || disconnecting;
  const clear = () => {
    if (clearDisabled) return;
    if (task.status === 'ready' && isUnsaved(task)) setConfirmingAction('discard');
    else onChange(null);
  };
  const confirmRemove = () => {
    if (clearDisabled) return;
    onChange(null);
  };
  return (
    <div className="flex flex-wrap items-center gap-2" aria-live="polite">
      {task.status === 'failed'
        ? <p className={`min-w-0 break-words ${task.failure?.kind === 'moderation' ? 'text-port-warning' : 'text-port-error'}`}>{task.failure?.message ?? 'Runway reported a failed generation.'}</p>
        : <p>{task.status === 'running' ? 'Submitted to Runway.' : task.status === 'ready' ? 'Ready to import.' : task.kind === 'audio' ? 'Saved to Music Tracks.' : 'Saved to Media History.'}</p>}
      {staleRunning && <span className="text-xs text-port-warning">May have expired — check status or dismiss.</span>}
      {task.status === 'running' && (
        <button
          type="button"
          className="port-btn port-btn-secondary gap-1.5"
          disabled={checkingStatus || disconnecting}
          aria-busy={checkingStatus}
          onClick={() => {
            setConfirmingAction(null);
            void act(`task-status:${task.id}`, async () => {
              const { status, outputs, failure } = await runwayCreativeTask({ id: task.id, kind: task.kind }, OPTIONS);
              onChange((current) => (
                status === 'failed'
                  ? { id: current.id, kind: current.kind, status, ...(failure ? { failure } : {}) }
                  : { ...current, status, ...(outputs ? { outputs } : {}) }
              ));
            });
          }}
        >
          {checkingStatus && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {checkingStatus ? 'Checking status…' : 'Check status'}
        </button>
      )}
      {task.status === 'ready' && task.kind === 'audio' && task.outputs?.map(({ index, label }) => {
        const saved = task.savedAudio?.[index];
        const importingOutput = actionBusy(`task-import:${task.id}:${index}`);
        return saved ? (
          <audio key={index} aria-label={label} controls src={`/data/music/${encodeURIComponent(saved.filename)}`} />
        ) : (
          <button
            key={index}
            type="button"
            className="port-btn port-btn-secondary gap-1.5"
            disabled={importingOutput || disconnecting}
            aria-busy={importingOutput}
            onClick={() => {
              setConfirmingAction(null);
              void act(`task-import:${task.id}:${index}`, async () => {
                const { id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference } = task;
                const savedTrack = await runwayCreativeImport({
                  id, kind: audioKind, prompt: sentPrompt, model: sentModel, referenceTaskId: sentReference, uploadedReference, outputIndex: index,
                }, OPTIONS);
                onChange((current) => ({ ...current, savedAudio: { ...current.savedAudio, [index]: savedTrack } }));
              });
            }}
          >
            {importingOutput && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {importingOutput ? `Saving ${label}…` : `Save ${label} to Music Tracks`}
          </button>
        );
      })}
      {task.status === 'ready' && task.kind === 'audio' && Object.keys(task.savedAudio ?? {}).length > 0 &&
        <Link className="underline" to="/music/daw">Open Music DAW</Link>}
      {task.status === 'ready' && task.kind !== 'audio' && (
        <button
          type="button"
          className="port-btn port-btn-secondary gap-1.5"
          disabled={importingMedia || disconnecting}
          aria-busy={importingMedia}
          onClick={() => {
            setConfirmingAction(null);
            void act(`task-import:${task.id}`, async () => {
              const { id, kind: taskKind, prompt: sentPrompt, model: sentModel, ratio: sentTaskRatio, referenceImages } = task;
              // A video take keeps the settings and frame filenames it was generated with, and the stills stay in the gallery.
              const clip = Object.fromEntries(CLIP_FIELDS.filter(name => task[name] !== undefined).map(name => [name, task[name]]));
              const { key, width, height } = await runwayCreativeImport({
                id, kind: taskKind, prompt: sentPrompt,
                ...(taskKind === 'image' ? { model: sentModel, ...(sentTaskRatio ? { ratio: sentTaskRatio } : {}), ...(referenceImages ? { referenceImages } : {}) } : {}),
                ...(taskKind === 'video' ? { model: sentModel, ...clip } : {}),
              }, OPTIONS);
              onChange({ id, kind: taskKind, key, status: 'imported', ...(width && height ? { width, height } : {}) });
            });
          }}
        >
          {importingMedia && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {importingMedia ? 'Saving…' : 'Save to Media History'}
        </button>
      )}
      {task.status === 'imported' && task.width && <p>Saved at {task.width} × {task.height} pixels.</p>}
      {task.status === 'imported' && <Link className="underline" to={`/media/history?preview=${encodeURIComponent(task.key)}`}>Open result</Link>}
      {task.status === 'imported' && task.key && (
        <button
          type="button"
          className="port-btn port-btn-secondary gap-1.5"
          disabled={remixing || disconnecting}
          aria-busy={remixing}
          onClick={() => {
            setConfirmingAction(null);
            onRemix();
          }}
        >
          {remixing && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {remixing ? 'Loading…' : 'Remix'}
        </button>
      )}
      {task.status === 'running' && <a className="underline" href="https://app.runwayml.com/" target="_blank" rel="noreferrer">Open Runway</a>}
      {task.status === 'running' && <RenderPracticeOffer />}
      {task.status === 'running' && (confirmingAction === 'dismiss'
        ? <ConfirmButtonPair
            prompt="Dismiss this running task? Runway may still complete it."
            confirmText="Yes, dismiss"
            confirmDisabled={clearDisabled}
            ariaLabel="Confirm dismiss running task"
            onConfirm={confirmRemove}
            onCancel={() => setConfirmingAction(null)}
          />
        : <button type="button" className="port-btn port-btn-secondary" disabled={clearDisabled} onClick={() => setConfirmingAction('dismiss')}>Dismiss</button>)}
      {task.status !== 'running' && (confirmingAction === 'discard'
        ? <ConfirmButtonPair
            prompt="Discard this unsaved result?"
            confirmText="Yes, discard"
            confirmDisabled={clearDisabled}
            ariaLabel="Confirm discard unsaved result"
            onConfirm={confirmRemove}
            onCancel={() => setConfirmingAction(null)}
          />
        : <button type="button" className="port-btn port-btn-secondary" disabled={clearDisabled} onClick={clear}>Clear result</button>)}
    </div>
  );
}
