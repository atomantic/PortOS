import { useState } from 'react';
import { formatCount } from '../../lib/formatters.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import Modal from '../ui/Modal.jsx';
import FilePickerButton from '../ui/FilePickerButton.jsx';
import ShotStepper from '../musicVideo/shot/ShotStepper.jsx';
import MediaImage from '../MediaImage.jsx';
import { frameRatio } from '../../../../server/lib/film/filmFrame.js';
import { filmDefaultTake } from '../../lib/filmScript.js';
import FilmTakeShortfall from './FilmTakeShortfall.jsx';

function Picture({ take, thumbnail = false }) {
  const url = useFileObjectUrl(take.file);
  const src = take.src || url;
  const [failed, setFailed] = useState(null);
  if (!src) return null;
  if (failed === src) return <span role="status" className="text-xs text-port-warning">Media unavailable</span>;
  const props = {
    src,
    className: 'h-full w-full object-contain',
    onError: () => setFailed(src),
  };
  if (!take.video && thumbnail) return <MediaImage thumbnail {...props} loading="lazy" alt="" />;
  if (!take.video) return <img {...props} loading="eager" alt={take.name} />;
  return (
    <video {...props} controls={!thumbnail} muted={thumbnail} playsInline preload="metadata"
      aria-hidden={thumbnail} aria-label={thumbnail ? undefined : take.name}>
      <track kind="captions" />
    </video>
  );
}

const groups = [['all', 'All'], ['frame', 'Frames'], ['clip', 'Clips']];
const REVIEWS = [['approved', 'Approve'], ['rejected', 'Reject']];
const keyOf = item => item.file || item.src;
const matches = (item, group) => group === 'all' || item.video === (group === 'clip');

export default function FilmShotEditor({
  shot, scenes, choices, shortfalls, onSelect, onClose, onChoose, onKeep, onReview, onTryFiles, onEditText, onSave, dirty, busy, frameAspect,
}) {
  const [group, setGroup] = useState('all');
  const [candidate, setCandidate] = useState(null);
  const visible = choices.filter(item => matches(item, group));
  const preview = visible.find(item => keyOf(item) === candidate) ?? visible[0];
  const current = filmDefaultTake(shot);
  const selected = preview && !preview.file && preview.src === current?.src;
  // A rejected saved take is skipped by filmDefaultTake, so it cannot become the default until the rejection is cleared.
  const rejected = Boolean(preview && !preview.file && preview.review === 'rejected');
  const skip = t => {
    const next = scenes.findLast(scene => scene.startSec <= t);
    if (next) onSelect(next);
  };

  return (
    <Modal open onClose={onClose} size="3xl" ariaLabel="Shot editor"
      panelClassName="flex min-w-0 flex-col overflow-hidden rounded-xl border border-port-border bg-port-card text-port-text shadow-xl">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-port-border px-3 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold">Shot editor · {shot.sceneId}</h2>
        <ShotStepper scenes={scenes} time={shot.startSec} onSeek={skip} disabled={busy} />
        <button type="button" className="port-btn port-btn-secondary" onClick={onClose}>Close</button>
      </header>
      <div className="@container min-h-0 overflow-auto">
        <div className="grid min-w-0 gap-3 p-3 @3xl:grid-cols-[minmax(0,1fr)_20rem]">
          <section className="min-w-0">
            <div style={{ aspectRatio: frameRatio(frameAspect) }} className="grid max-h-[70vh] min-w-0 grid-cols-1 grid-rows-1 place-items-center overflow-hidden rounded-lg bg-black text-port-text-muted">
              {preview
                ? <Picture key={choices.indexOf(preview)} take={preview} />
                : <p className="p-2 text-sm text-white">{choices.length ? 'No takes in this view.' : 'No takes linked to this shot.'}</p>}
            </div>
            {preview && <p className="mt-2 break-words text-sm font-medium">{preview.name}</p>}
            {preview?.filename && <FilmTakeShortfall shortfall={shortfalls?.get(preview.filename)} className="mt-1" />}
            <p className="mt-1 text-xs text-port-text-muted">{shot.direction || shot.heading}</p>
            <p className="mt-1 whitespace-pre-line text-sm">{shot.action}</p>
          </section>
          <section aria-label="Shot takes" className="min-w-0 space-y-2">
            <div role="group" aria-label="Media type" className="flex flex-wrap gap-1">
              {groups.map(([id, label]) => (
                <button type="button" key={id} aria-pressed={group === id}
                  className={`port-studio-btn ${group === id ? 'port-studio-btn-primary' : ''}`}
                  onClick={() => setGroup(id)}>
                  {label} · {formatCount(choices.filter(item => matches(item, id)).length, { fallback: '0' })}
                </button>
              ))}
            </div>
            <div className="grid max-h-96 grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))] gap-2 overflow-y-auto p-1">
              {visible.map(item => {
                const linked = !item.file && current?.src === item.src;
                return (
                  <button type="button" key={choices.indexOf(item)} aria-pressed={preview === item}
                    className="min-w-0 rounded-lg border border-port-border p-1 text-left hover:bg-port-bg aria-pressed:border-port-accent aria-pressed:ring-1 aria-pressed:ring-port-accent"
                    onClick={() => setCandidate(keyOf(item))}>
                    <span style={{ aspectRatio: frameRatio(frameAspect) }} className="pointer-events-none grid w-full grid-cols-1 grid-rows-1 place-items-center overflow-hidden rounded bg-black">
                      <Picture take={item} thumbnail />
                    </span>
                    <span className="mt-1 block break-words px-1 text-xs">{item.name}</span>
                    {item.filename && <FilmTakeShortfall shortfall={shortfalls?.get(item.filename)} className="px-1" />}
                    <span className={`block px-1 text-[11px] ${linked ? 'text-port-accent' : 'text-port-text-muted'}`}>
                      {item.video ? 'Clip' : 'Frame'}{linked ? ' · In draft' : item.file ? ' · Local' : ''}
                      {item.review ? ` · ${item.review === 'approved' ? 'Approved' : 'Rejected'}` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
            <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*"
              onChange={event => { setCandidate(null); setGroup('all'); onTryFiles(event); }}>
              Try local files
            </FilePickerButton>
            <button type="button" className="port-studio-btn ml-2" onClick={onEditText} disabled={busy}>Edit shot text</button>
            {preview?.file && <p className="text-xs text-port-text-muted">Local previews last for this visit unless you keep them.</p>}
          </section>
        </div>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-port-border px-3 py-2">
        <span className="mr-auto min-w-0 truncate text-xs text-port-text-muted" role="status">
          {dirty ? 'Unsaved draft changes' : 'In draft'} · {current?.name || 'No linked take'}
        </span>
        {preview && !preview.file && preview.filename && onReview && (
          <div className="flex items-center gap-1.5" role="group" aria-label={`Review ${preview.name}`}>
            {REVIEWS.map(([review, label]) => (
              <button key={review} type="button" aria-pressed={preview.review === review} disabled={busy}
                className={`port-btn ${preview.review === review ? 'port-btn-primary' : 'port-btn-secondary'}`}
                onClick={() => onReview(preview, preview.review === review ? null : review)}>{label}</button>
            ))}
          </div>
        )}
        <button type="button" className="port-btn port-btn-secondary" disabled={!preview || busy || rejected || (selected && preview === choices[0])}
          title={rejected ? 'Clear the rejection first to use this take as default.' : undefined}
          onClick={() => onChoose(preview)}>{preview?.file ? 'Try on stage' : 'Use as default'}</button>
        {preview?.file && onKeep && (
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => onKeep(preview)}>Keep this take</button>
        )}
        <button type="button" className="port-btn port-btn-primary" disabled={!dirty || busy}
          onClick={() => onSave()}>{busy ? 'Saving…' : 'Save draft'}</button>
      </footer>
    </Modal>
  );
}
