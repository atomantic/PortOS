// Shared tiered take action bar with primary verdict controls, an OverflowMenu for secondary/destructive actions, and inline follow-up panels.

import { useRef, useState } from 'react';
import { Loader2 } from '../icons';
import { returnFocus } from '../../lib/a11yKeyboard.js';
import { FILM_TAKE_NOTE_MAX, filmDefaultTake } from '../../lib/filmScript.js';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import TakeDeleteConfirm from '../media/TakeDeleteConfirm.jsx';
import VideoGifExport from '../media/VideoGifExport.jsx';
import TakeNote from '../shotStudio/TakeNote.jsx';
import { useTakeExtendModel } from '../shotStudio/TakeExtend.jsx';
import FilmTakeExtend from './FilmTakeExtend.jsx';
import FilmTakeReasons from './FilmTakeReasons.jsx';
import { filmTakeAssetId } from './filmTakes.js';
import { repairTake } from './filmTakeItems.js';

const REVIEWS = [['approved', 'Approve'], ['rejected', 'Reject']];

// The review buttons as `{ label, pressed, next }`. A 3D rehearsal is never a bad take: it is in the cut or out of it, where 'rejected' is what keeps it out.
const reviewsOf = (take) => (take.rehearsal
  ? [{ label: 'Use in the cut', pressed: take.review !== 'rejected', next: take.review === 'rejected' ? 'approved' : 'rejected' }]
  : REVIEWS.map(([review, label]) => ({ label, pressed: take.review === review, next: take.review === review ? null : review })));

// Scope open menus, inline panels, and callbacks to work + shot + take identity (including script span)
// so reused assets across shots or duplicate TAKE lines never leak stale state or save onto another take.
function takeScopeKey(workId, shotId, take) {
  if (!take) return '';
  return JSON.stringify([
    workId ?? null,
    shotId ?? null,
    take.filename ?? null,
    take.start ?? null,
    take.end ?? null,
    take.src ?? null,
    take.name ?? null,
  ]);
}

export default function FilmTakeActionBar({
  take,
  shot,
  workId = null,
  shotId = shot?.sceneId ?? null,
  current = null,
  frameRoles = null,
  reasonTake = null,
  busy = false,
  dirty = false,
  posterFile = '',
  onReview = null,
  onKeep = null,
  onRemove = null,
  onDelete = null,
  onNote = null,
  onStartFrame = null,
  onEndFrame = null,
  onSetPoster = null,
  onRefine = null,
  onRefineStill = null,
  onCheckStill = null,
  onTreatStill = null,
  repair = null,
  version = null,
  extend = null,
  gifExportDuration = null,
  header = null,
  primaryAction = null,
  menuLabel = 'More actions',
}) {
  const triggerRef = useRef(null);
  const [panel, setPanel] = useState(null);
  const [menuOpenScope, setMenuOpenScope] = useState(null);
  const [deleting, setDeleting] = useState(null);

  const saved = Boolean(take && !take.file && take.filename);
  const rejected = Boolean(saved && take.review === 'rejected');
  const isStill = saved && !take.video;
  const isClip = saved && Boolean(take.video);
  const scopeKey = takeScopeKey(workId, shotId, take);
  const latestScopeRef = useRef(scopeKey);
  latestScopeRef.current = scopeKey;

  if (panel && panel.key !== scopeKey) setPanel(null);
  if (menuOpenScope !== null && menuOpenScope !== scopeKey) setMenuOpenScope(null);

  const activePanel = panel && panel.key === scopeKey ? panel.kind : null;
  const menuOpen = menuOpenScope === scopeKey;
  const assetId = saved ? filmTakeAssetId(take) : '';
  const extendEligible = Boolean(extend && isClip && !rejected);
  const extendModel = useTakeExtendModel(assetId, extendEligible);

  if (!take) return null;

  const selected = Boolean(saved && current?.src && take.src === current.src);
  const repairPin = repair ? repairTake(take, version) : null;
  const isBaseline = Boolean(repair && repairPin && repair.pin?.media.id === take.filename);
  const isDeleting = deleting === scopeKey;

  const forCurrentScope = (fn) => (...args) => {
    if (latestScopeRef.current !== scopeKey) return;
    return fn(...args);
  };

  const openPanel = (kind) => {
    if (latestScopeRef.current !== scopeKey) return;
    setPanel({ kind, key: scopeKey });
  };
  const closePanel = (refocus = false) => {
    setPanel((prev) => (prev?.key === scopeKey ? null : prev));
    if (refocus && latestScopeRef.current === scopeKey) returnFocus(triggerRef.current);
  };

  const handleDelete = (options) => {
    if (latestScopeRef.current !== scopeKey) return;
    const targetScope = scopeKey;
    const targetTake = take;
    const targetOnDelete = onDelete;
    setDeleting(targetScope);
    setPanel((prev) => (prev?.key === targetScope ? null : prev));
    options.then((settled) => targetOnDelete(targetTake, settled)).finally(() => setDeleting((prev) => (prev === targetScope ? null : prev)));
  };

  const menuItems = [];

  // Roles & poster
  if (isStill && !rejected && onStartFrame && filmDefaultTake(shot)?.video && frameRoles?.start !== take.filename) {
    menuItems.push({
      id: 'start-frame',
      group: 'Roles & poster',
      label: 'Use as start frame',
      disabled: busy,
      onSelect: forCurrentScope(() => onStartFrame(take)),
    });
  }
  if (isStill && !rejected && onEndFrame) {
    const isEnd = frameRoles?.end === take.filename;
    menuItems.push({
      id: 'end-frame',
      group: 'Roles & poster',
      label: isEnd ? 'Clear end frame' : 'Use as end frame',
      disabled: busy,
      onSelect: forCurrentScope(() => onEndFrame(isEnd ? null : take.filename)),
    });
  }
  if (isStill && onSetPoster) {
    const isPoster = Boolean(posterFile && take.filename === posterFile);
    menuItems.push({
      id: 'poster',
      group: 'Roles & poster',
      label: isPoster ? 'Clear poster' : 'Use as poster',
      disabled: busy,
      onSelect: forCurrentScope(() => onSetPoster(isPoster ? '' : take.filename)),
    });
  }

  // Tools
  if (saved && onNote) {
    menuItems.push({
      id: 'note',
      group: 'Tools',
      label: take.note ? 'Edit take note' : 'Add take note',
      disabled: busy,
      onSelect: () => openPanel('note'),
    });
  }
  if (repair && repairPin && !isBaseline) {
    menuItems.push({
      id: 'baseline',
      group: 'Tools',
      label: 'Use as baseline',
      disabled: repair.busy || repair.status !== 'ready',
      onSelect: forCurrentScope(() => repair.keep(repairPin, { request: {}, version })),
    });
  }
  if (isStill && !rejected && onCheckStill) {
    menuItems.push({
      id: 'check-still',
      group: 'Tools',
      label: 'Check still',
      disabled: busy || dirty,
      title: dirty ? 'Save the script before checking a still.' : undefined,
      onSelect: forCurrentScope(() => onCheckStill(take)),
    });
  }
  if (isStill && !rejected && onTreatStill) {
    menuItems.push({
      id: 'treat-still',
      group: 'Tools',
      label: 'Date stamp',
      disabled: busy || dirty,
      title: dirty ? 'Save the script before dating a still.' : undefined,
      onSelect: forCurrentScope(() => onTreatStill(take)),
    });
  }
  if (isClip && onRefine) {
    menuItems.push({
      id: 'edit-clip',
      group: 'Tools',
      label: 'Edit clip',
      disabled: busy || dirty,
      title: dirty ? 'Save the script before editing a clip.' : undefined,
      onSelect: forCurrentScope(() => onRefine(take)),
    });
  }
  if (isStill && !rejected && onRefineStill) {
    menuItems.push({
      id: 'edit-still',
      group: 'Tools',
      label: 'Edit still',
      disabled: busy || dirty,
      title: dirty ? 'Save the script before editing a still.' : undefined,
      onSelect: forCurrentScope(() => onRefineStill(take)),
    });
  }
  if (extendEligible && extendModel) {
    menuItems.push({
      id: 'extend-clip',
      group: 'Tools',
      label: 'Extend clip',
      disabled: busy || Boolean(extend.blocked),
      title: extend.blocked || 'The result is a new take. The take in the cut does not change.',
      onSelect: () => openPanel('extend'),
    });
  }
  if (gifExportDuration != null && isClip) {
    menuItems.push({
      id: 'export-gif',
      group: 'Tools',
      label: 'Export as GIF',
      disabled: busy,
      onSelect: () => openPanel('gif'),
    });
  }

  // Remove & delete
  if (!take.file && onRemove) {
    menuItems.push({
      id: 'remove',
      group: 'Remove & delete',
      label: 'Remove from shot',
      disabled: busy,
      onSelect: forCurrentScope(() => onRemove(take)),
    });
  }
  if (saved && onDelete) {
    menuItems.push({
      id: 'delete',
      group: 'Remove & delete',
      label: isDeleting ? 'Deleting…' : 'Delete',
      tone: 'danger',
      disabled: busy || deleting !== null,
      title: 'Delete the file: it moves to the Trash and leaves this film',
      onSelect: () => openPanel('delete'),
    });
  }

  const reasonsTarget = rejected && !take.rehearsal ? take : reasonTake;
  const scopedReview = onReview ? forCurrentScope(onReview) : null;

  return (
    <div className="w-full min-w-0 space-y-1.5">
      {header}
      <div className="flex flex-wrap items-center gap-1.5">
        {primaryAction}
        {saved && scopedReview && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={`Review ${take.name}`}>
            {reviewsOf(take).map(({ label, pressed, next }) => (
              <button
                key={label}
                type="button"
                aria-pressed={pressed}
                disabled={busy}
                className={`port-studio-btn ${pressed ? 'port-studio-btn-primary' : ''}`}
                onClick={() => scopedReview(take, next)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {take.file && onKeep && (
          <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={busy} onClick={forCurrentScope(() => onKeep(take))}>
            Keep this take
          </button>
        )}
        {isBaseline && <span className="text-xs font-medium text-port-accent">Baseline</span>}
        {isDeleting && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-port-text-muted">
            <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Deleting…
          </span>
        )}
        <OverflowMenu
          label={menuLabel}
          triggerRef={triggerRef}
          triggerClassName="port-studio-btn"
          width={208}
          open={menuOpen}
          onOpenChange={(next) => setMenuOpenScope(next && latestScopeRef.current === scopeKey ? scopeKey : null)}
          items={menuItems}
        />
      </div>

      {saved && onNote && take.note && activePanel !== 'note' && (
        <p className="break-words text-xs text-port-text-muted">Note: {take.note}</p>
      )}

      {reasonsTarget && scopedReview && (
        <FilmTakeReasons key={scopeKey} take={reasonsTarget} shown={take} onReview={scopedReview} disabled={busy} />
      )}

      {activePanel === 'note' && saved && onNote && !busy && (
        <TakeNote
          key={scopeKey}
          note={take.note || ''}
          name={take.name}
          maxLength={FILM_TAKE_NOTE_MAX}
          onSave={forCurrentScope(({ note }) => onNote(take, note))}
          onEnter={() => closePanel(true)}
          onClose={() => closePanel(false)}
        />
      )}

      {activePanel === 'delete' && saved && onDelete && !busy && (
        <TakeDeleteConfirm
          key={scopeKey}
          kind={take.video ? 'video' : 'image'}
          assetId={assetId}
          name={take.name}
          inUse={selected}
          isOwnUse={(usage) => usage.source === 'film' && usage.id === workId && usage.role === `Shot ${shotId} take`}
          onDelete={handleDelete}
          onCancel={() => closePanel(true)}
        />
      )}

      {activePanel === 'extend' && extendEligible && extendModel && (
        <FilmTakeExtend
          key={`extend:${scopeKey}`}
          workId={extend.workId}
          draftId={extend.draftId}
          shotId={extend.shotId}
          take={take}
          busy={busy}
          blocked={extend.blocked}
          onQueued={extend.onQueued}
          open
          hideTrigger
          onOpenChange={(next) => { if (!next) closePanel(true); }}
        />
      )}

      {activePanel === 'gif' && gifExportDuration != null && isClip && (
        <div className="space-y-1.5 rounded border border-port-border/80 bg-port-bg/40 p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-port-text">Export as GIF</span>
            <button type="button" className="port-studio-btn" onClick={() => closePanel(true)}>Close</button>
          </div>
          <VideoGifExport
            key={`gif:${scopeKey}`}
            videoId={assetId}
            title="GIF settings"
            compact
            initiallyOpen
            initialDuration={gifExportDuration}
          />
        </div>
      )}
    </div>
  );
}
