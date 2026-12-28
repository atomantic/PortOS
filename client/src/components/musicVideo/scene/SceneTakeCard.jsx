import { useRef, useState } from 'react';
import TakeMediaImage from '../TakeMediaImage.jsx';
import { ArrowRightLeft, Ban, Bookmark, Check, Clapperboard, Copy, Loader2, RotateCcw, Trash2, Eye, X, MessageSquare, PencilLine } from '../../icons';
import { findCapturedMakingOfItem, useMakingOfCapture } from '../MakingOfCaptureContext.js';
import { musicVideoRenderTierLabel } from '../../../../../server/lib/musicVideo/musicVideoRenderTier.js';
import { sequenceTakeLabel, sequenceTakeSummary } from '../../../../../server/lib/musicVideo/musicVideoSequenceTake.js';
import { deliveryShortfallChips } from '../../../lib/deliveryShortfall.js';
import { takePreviewKey, takeImageUrl, takeClipUrl, takeControl } from '../../../lib/musicVideoTakes.js';
import { getVideoHistoryItem } from '../../../services/apiImageVideo.js';
import { AssetReferenceFeedback, useAssetReferenceCopy } from '../../media/AssetReferenceActions.jsx';
import OverflowMenu from '../../ui/OverflowMenu.jsx';
import SceneTakeWarnings, { plateVerdict, SceneTakeVerdict, SceneTakeVerdictIssues } from './SceneTakeWarnings.jsx';
import TakeExtend, { useTakeExtendModel } from './TakeExtend.jsx';
import ClipTravelBadge from '../../media/ClipTravelBadge.jsx';
import { takeReasonsText } from '../../media/TakeReasonChips.jsx';
import usePrefersReducedMotion from '../../../hooks/usePrefersReducedMotion.js';

async function videoTakeUrl(take) {
  const record = await getVideoHistoryItem(take.assetId, { silent: true });
  const filename = record?.filename;
  if (record?.id !== take.assetId || typeof filename !== 'string' || !filename || /[/\\]/.test(filename) || filename === '.' || filename === '..') return null;
  return `/data/videos/${encodeURIComponent(filename)}`;
}

function TakeThumbnail({ take, name, kind, isSelected, rejected, bad, playback, onOpenPreview }) {
  const { playingId, setPlayingId } = playback;
  const playKey = take.takeId || take.assetId;
  // Under reduced motion the hover/focus preview is off: the still stays and pressing it opens the viewer.
  const reduceMotion = usePrefersReducedMotion();
  const playing = kind === 'video' && !reduceMotion && playingId === playKey;
  const tier = kind === 'video' ? musicVideoRenderTierLabel(take.tier) : null;
  // The label replaces the button's content, so it says the state the badges and dimming only show.
  const spoken = [name, isSelected && 'in use', rejected && 'rejected', bad && 'bad', tier?.toLowerCase()].filter(Boolean).join(', ');
  return (
    <button
      type="button"
      data-take-focus=""
      onClick={() => onOpenPreview?.(takePreviewKey(take))}
      onMouseEnter={() => setPlayingId(playKey)}
      onFocus={() => setPlayingId(playKey)}
      aria-label={`${spoken}: view ${kind === 'video' ? 'clip' : 'frame'} full size`}
      className={`relative block w-full rounded overflow-hidden focus:outline-none focus:ring-2 focus:ring-port-accent ${isSelected ? 'border-2 border-port-accent ring-4 ring-port-accent/50' : 'border border-port-border'} ${rejected ? 'opacity-40' : ''}`}
    >
      <TakeMediaImage take={take} alt="" loading="lazy" className="w-full aspect-video object-cover block bg-black" />
      {playing && <video src={takeClipUrl(take)} autoPlay muted loop playsInline className="absolute inset-0 w-full h-full object-cover bg-black" />}
      {/* The take the render uses wears a badge, so it reads at a glance among the others. */}
      {isSelected && (
        <span className="absolute left-1 top-1 inline-flex items-center gap-0.5 rounded bg-port-accent px-1.5 py-0.5 text-[10px] font-semibold text-port-on-accent shadow">
          <Check size={11} aria-hidden="true" /> In use
        </span>
      )}
      {/* #16136: a clip rendered as a draft or a final says which. */}
      {tier && (
        <span className="port-media-overlay-strong absolute bottom-1 left-1 rounded px-1 text-[10px]" data-testid="take-tier">
          {tier}
        </span>
      )}
    </button>
  );
}

// Single source of truth for SceneTakeCard actions. `placement` splits the
// primary review actions onto the card ('card') and the rest into OverflowMenu
// ('menu'), mirroring MediaCard.
export function buildTakeActions({
  take, scene, kind, frameTake, isSelected, rejected, busy, saving,
  movable, savingMove, actions, openNote, makingOf, captured, bad,
  takeChecking, extendModel, onOpenExtend, onToggleMove, refCopy,
}) {
  const { onSelect, onReview, onMark, onCheck, onRefine, refineDisabled, deleteFor, onAskDelete } = actions;
  const savingSelect = Boolean(take.takeId && saving?.has(takeControl.select(scene, take)));
  const savingReject = Boolean(take.takeId && saving?.has(takeControl.status(scene, take, 'rejected')));
  const savingRestore = Boolean(take.takeId && saving?.has(takeControl.status(scene, take, 'candidate')));
  const savingDelete = Boolean(take.takeId && saving?.has(takeControl.remove(scene, take)));
  const savingMark = Boolean(take.takeId && saving?.has(takeControl.mark(take)));

  return [
    take.takeId && !isSelected && take.use !== 'motion-reference' && {
      key: 'use', placement: 'card', icon: Check, label: 'Use',
      className: 'bg-port-accent/20 text-port-accent',
      disabled: busy || savingSelect,
      title: 'Use this take for the scene',
      onClick: () => onSelect?.(take),
    },
    take.takeId && rejected && {
      key: 'restore', placement: 'card', icon: RotateCcw, label: 'Restore',
      className: 'bg-port-border',
      disabled: busy || savingRestore,
      title: 'Restore this take as a candidate',
      onClick: () => onReview?.(take, { status: 'candidate' }),
    },
    take.takeId && !rejected && {
      key: 'reject', placement: 'card', icon: X, label: 'Reject',
      className: 'bg-port-border',
      disabled: busy || savingReject,
      title: isSelected
        ? 'Not for this shot: clears the selection so the next render fills it. Other shots can still use it.'
        : 'Not for this shot. Other shots can still use it.',
      onClick: () => { onReview?.(take, { status: 'rejected' }); openNote(take); },
    },
    take.takeId && onAskDelete && {
      key: 'delete', placement: 'card', icon: savingDelete ? Loader2 : Trash2, label: savingDelete ? 'Deleting…' : 'Delete', iconOnly: true,
      className: 'bg-port-border text-port-error',
      disabled: busy || savingDelete,
      expanded: deleteFor === take.takeId,
      title: 'Delete this file: it moves to the Trash',
      onClick: () => onAskDelete(take),
    },
    onRefine && {
      key: 'refine', placement: 'menu', group: 'Create', icon: PencilLine,
      label: frameTake ? 'Refine take' : take.use === 'motion-reference' ? 'Refine from guide' : 'Refine clip',
      disabled: busy || refineDisabled,
      title: frameTake ? 'Refine this image with an instruction without selecting it' : 'Send this clip, a prompt and optional images to a video edit model',
      onClick: () => onRefine(take),
    },
    extendModel && {
      key: 'extend', placement: 'menu', group: 'Create', icon: Clapperboard,
      label: 'Extend this clip',
      disabled: busy,
      title: `Continue this clip with ${extendModel.label}. The result is a new take; nothing is selected for you.`,
      onClick: onOpenExtend,
    },
    take.takeId && onMark && {
      key: 'bad', placement: 'menu', group: 'Review',
      icon: savingMark ? Loader2 : Ban,
      label: savingMark ? 'Saving…' : 'Bad',
      checked: bad,
      tone: bad ? 'danger' : 'default',
      disabled: busy || savingMark,
      title: bad ? 'Clear the bad mark' : 'Mark this file bad, to clean up when the project is done. It is also rejected on every shot not using it, and stays counted in the stats.',
      onClick: () => { onMark(take, bad ? null : 'bad'); if (!bad) openNote(take); },
    },
    take.takeId && onCheck && frameTake && !rejected && {
      key: 'check', placement: 'menu', group: 'Review',
      icon: takeChecking ? Loader2 : Eye,
      label: takeChecking ? 'Checking' : 'Check',
      disabled: takeChecking,
      title: kind === 'endImage' ? 'A vision model checks this end frame against its end-frame prompt and for render defects' : 'A vision model checks this frame against the shot prompt and for render defects',
      onClick: () => onCheck(take),
    },
    take.takeId && movable && {
      key: 'move', placement: 'menu', group: 'Review',
      icon: savingMove ? Loader2 : ArrowRightLeft,
      label: savingMove ? 'Moving…' : 'Move',
      disabled: busy || savingMove,
      title: 'Move this take to another shot. It keeps its status and note; the files stay where they are.',
      onClick: onToggleMove,
    },
    take.takeId && {
      key: 'note', placement: 'menu', group: 'Review',
      icon: MessageSquare,
      label: 'Edit take note',
      disabled: busy,
      title: 'Note what to change on the next attempt. It is sent with that slot\'s next render while this is its newest take.',
      onClick: () => openNote(take),
    },
    take.takeId && makingOf && {
      key: 'making-of', placement: 'menu', group: 'Review',
      icon: Bookmark,
      label: captured ? 'Edit Making-Of item' : 'Save take to Making Of',
      checked: Boolean(captured),
      disabled: busy,
      title: captured ? 'Saved in Making Of — click to edit tags or notes' : 'Save this take to Making Of',
      onClick: () => makingOf.openCapture({
        kind: kind === 'video' ? 'video' : 'image',
        assetId: take.assetId,
        sceneId: scene.sceneId,
        label: `${scene.label || `Shot ${(scene.order ?? 0) + 1}`} ${kind === 'video' ? 'clip' : 'frame'}`,
        role: bad || rejected ? 'fail' : isSelected ? 'final' : 'process',
        note: take.note || '',
      }),
    },
    refCopy.canCopyId && {
      key: 'copy-id', placement: 'menu', group: 'Reference', icon: Copy, label: 'Copy ID',
      disabled: refCopy.working, onClick: () => refCopy.copy('ID'),
    },
    refCopy.canCopyUrl && {
      key: 'copy-url', placement: 'menu', group: 'Reference', icon: Copy, label: 'Copy URL',
      disabled: refCopy.working, onClick: () => refCopy.copy('URL'),
    },
  ].filter(Boolean);
}

function TakeActionBar({ name, cardActions, menuItems, savingDecision, menuOpen, onMenuOpenChange }) {
  if (!savingDecision && cardActions.length === 0 && menuItems.length === 0) return null;
  return (
    <>
      {/* Use, Reject and Restore change the take at once, so the take itself says its decision is saving. */}
      {savingDecision && (
        <p role="status" className="inline-flex items-center gap-1 text-[10px] text-port-text-muted">
          <Loader2 size={10} className="animate-spin" aria-hidden="true" /> Saving…
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {cardActions.map(({ key, icon: Icon, label, iconOnly, expanded, className, disabled, title, onClick }) => (
          <button
            key={key}
            type="button"
            disabled={disabled}
            onClick={onClick}
            className={`inline-flex items-center justify-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 min-h-[32px] sm:min-h-0 disabled:opacity-50 ${iconOnly ? 'pointer-coarse:min-w-11' : ''} ${className}`}
            title={title}
            aria-label={`${label.replace('…', '')} ${name.toLowerCase()}`}
            aria-expanded={expanded}
          >
            <Icon size={11} className={Icon === Loader2 ? 'animate-spin' : undefined} aria-hidden="true" />{!iconOnly && <> {label}</>}
          </button>
        ))}
        {menuItems.length > 0 && (
          <OverflowMenu
            label={`More actions for ${name.toLowerCase()}`}
            items={menuItems}
            open={menuOpen}
            onOpenChange={onMenuOpenChange}
            className="shrink-0"
            triggerClassName="px-1.5 py-0.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center rounded border border-port-border text-gray-400 hover:text-white hover:bg-port-border transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent"
          />
        )}
      </div>
    </>
  );
}

function TakeMovePicker({ take, scene, move, busy, savingMove }) {
  const { moveTargets, setMoveFor, onMove } = move;
  const moveInputId = `mv-take-move-${scene.sceneId}-${take.takeId}`;
  const shotName = (entry) => `Shot ${(entry.order ?? 0) + 1}${entry.label ? ` · ${entry.label}` : ''}`;
  return (
    <div>
      <label htmlFor={moveInputId} className="sr-only">Move take to shot</label>
      <select id={moveInputId} value="" disabled={busy || savingMove}
        onChange={(e) => { const to = e.target.value; if (!to) return; setMoveFor(null); onMove(take, to); }}
        className="w-full bg-port-bg border border-port-border rounded px-1 py-0.5 text-[11px] min-h-[44px] pointer-fine:sm:min-h-0">
        <option value="">Move to shot…</option>
        {moveTargets.map((entry) => <option key={entry.sceneId} value={entry.sceneId}>{shotName(entry)}</option>)}
      </select>
    </div>
  );
}

export default function SceneTakeCard({ take, name, scene, project, greyboxPlaces, kind, thumbClass, isSelected, busy, saving, playback, verdict: verdictState, notes, move, actions, travel = null }) {
  const { openVerdict, setOpenVerdict } = verdictState;
  const { onOpenPreview, onReview, marks, checking } = actions;
  const { noteFor, openNote } = notes;
  // Its note and reasons are open in the row under the takes; the outline says whose they are.
  const editingNote = noteFor !== null && noteFor === take.takeId;
  const { moveFor, setMoveFor, moveTargets } = move;
  const { copyPointer, setPlayingId } = playback;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  const [extending, setExtending] = useState(false);
  const makingOf = useMakingOfCapture();
  const rejected = take.status === 'rejected';
  const frameTake = kind === 'image' || kind === 'endImage';
  const verdict = frameTake ? plateVerdict(scene, take, project) : null;
  const verdictOpen = openVerdict === take.takeId && verdict?.issues.length > 0;
  // The take in use is swapped out first, and a clip covering a run of shots stays with its run.
  const movable = Boolean(take.takeId && !isSelected && !take.sequence && moveTargets.length);
  const savingMove = Boolean(movable && saving?.has(takeControl.move(scene, take)));
  const canExtendTake = Boolean(kind === 'video' && take.use !== 'motion-reference' && take.takeId && !rejected && project?.id);
  const extendModel = useTakeExtendModel(take.assetId, canExtendTake);
  const refCopy = useAssetReferenceCopy({
    assetId: take.assetId,
    url: takeImageUrl(take),
    resolveUrl: kind === 'video' ? () => videoTakeUrl(take) : null,
  });
  const bad = marks?.[takePreviewKey(take)] === 'bad';
  const judged = rejected || bad;
  const captured = makingOf ? findCapturedMakingOfItem(makingOf.story, kind === 'video' ? 'video' : 'image', take.assetId) : null;
  const takeChecking = Boolean(take.takeId && checking?.has(take.takeId));
  const savingDecision = Boolean(
    take.takeId && (
      saving?.has(takeControl.select(scene, take))
      || saving?.has(takeControl.status(scene, take, 'rejected'))
      || saving?.has(takeControl.status(scene, take, 'candidate'))
    ),
  );
  const allActions = buildTakeActions({
    take, scene, kind, frameTake, isSelected, rejected, busy, saving,
    movable, savingMove, actions, openNote, makingOf, captured, bad,
    takeChecking, extendModel,
    onOpenExtend: () => setExtending(true),
    onToggleMove: () => setMoveFor(moveFor === take.takeId ? null : take.takeId),
    refCopy,
  });
  const cardActions = allActions.filter((action) => action.placement === 'card');
  const menuItems = allActions.filter((action) => action.placement === 'menu').map((action) => ({
    id: action.key,
    label: action.label,
    icon: action.icon,
    title: action.title,
    tone: action.tone,
    group: action.group,
    checked: action.checked,
    disabled: action.disabled,
    onSelect: action.onClick,
  }));
  const handleMenuOpenChange = (next) => {
    menuOpenRef.current = next;
    setMenuOpen(next);
  };
  const sequenceLabel = sequenceTakeLabel(take);
  const guide = take.greyboxMotion;
  const revision = guide && greyboxPlaces?.[guide.placeId]?.ingredient?.greyboxRevision;
  const outdated = revision && revision !== guide.placeRevision;

  return (
    <li className={`${thumbClass} space-y-1 ${editingNote ? 'rounded outline outline-offset-2 outline-port-warning' : actions.deleteFor && actions.deleteFor === take.takeId ? 'rounded outline outline-offset-2 outline-port-error' : ''}`}
      onPointerDownCapture={(event) => { copyPointer.current = Boolean(event.target.closest('[data-asset-copy-trigger], [aria-haspopup="menu"]')); }}
      onPointerUpCapture={() => { if (copyPointer.current) setTimeout(() => { copyPointer.current = false; }, 0); }}
      onPointerCancelCapture={() => { copyPointer.current = false; }}
      onMouseLeave={() => { if (!menuOpenRef.current) setPlayingId(null); }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget) && !copyPointer.current && !menuOpenRef.current && !event.relatedTarget?.closest?.('[data-overflow-menu]')) {
          setPlayingId(null);
        }
      }}>
      {/* Names the take for the controls inside; the order on screen already shows the number. */}
      <div role="group" aria-label={name} className="space-y-1">
        <TakeThumbnail take={take} name={name} kind={kind} isSelected={isSelected} rejected={rejected} bad={bad} playback={playback} onOpenPreview={onOpenPreview} />
        <SceneTakeVerdict take={take} name={name} verdict={verdict} verdictOpen={verdictOpen} onToggle={() => setOpenVerdict(verdictOpen ? null : take.takeId)} />
        {take.use === 'motion-reference' && <div className="flex flex-wrap gap-1 text-[10px]">
          <span className="rounded border border-port-border px-1">Motion Ref</span>
          {outdated && <span className="text-port-warning">Outdated layout</span>}
        </div>}
        {guide && <div className="flex flex-wrap gap-x-2 text-xs">
          <a className="underline" href={`/data/images/${encodeURIComponent(guide.firstFrameId)}`} download aria-label={`First still of ${name.toLowerCase()}`}>First still</a>
          <a className="underline" href={`/data/images/${encodeURIComponent(guide.lastFrameId)}`} download aria-label={`Last still of ${name.toLowerCase()}`}>Last still</a>
        </div>}
        {sequenceLabel && (
          <p className="break-words text-[10px] text-port-text-muted" title={sequenceTakeSummary(take, project?.scenes)} data-testid="sequence-take-label">
            {sequenceLabel}
          </p>
        )}
        {take.parentTakeId && (
          <p className="break-words text-[10px] text-port-text-muted" data-testid="extend-take-label">Extends an earlier take</p>
        )}
        {/* #24585: a clip or still that came back short of what was asked says so on the take. */}
        {deliveryShortfallChips(take.deliveryShortfall).map((chip) => (
          <p key={chip} className="break-words text-[10px] text-port-warning" data-testid="take-delivery-shortfall">{chip}</p>
        ))}
        {/* #25030: a clip travelling against the shot's Screen travel. Mirror flips the whole shot, so only the take in use offers it. */}
        {travel && (
          <ClipTravelBadge advice={travel.advice} disabled={busy} subject={name.toLowerCase()}
            onMirror={isSelected ? travel.onMirror : null} mirrorLabel={scene.mirror === true ? 'Unmirror' : 'Mirror'}
            onTrim={travel.onTrim && take.takeId ? (range) => travel.onTrim(take, range) : null} />
        )}
        {verdictOpen && <SceneTakeVerdictIssues verdict={verdict} />}
        {judged && !editingNote && take.reasons?.length > 0 && (
          <p className="text-[10px] text-port-warning break-words">{takeReasonsText(take.reasons)}</p>
        )}
        {take.note && !editingNote && (
          <p className="text-[10px] text-port-warning break-words">{take.note}</p>
        )}
        {take.dependencies?.references?.some((ref) => ref.role === 'clipReferences' && ref.untrackedCastGuides) && (
          <p className="text-[10px] text-port-warning break-words">Cast guide changes are not tracked. Review this take before use.</p>
        )}
        <TakeActionBar
          name={name}
          cardActions={cardActions}
          menuItems={menuItems}
          savingDecision={savingDecision}
          menuOpen={menuOpen}
          onMenuOpenChange={handleMenuOpenChange}
        />
        {canExtendTake && (
          <TakeExtend projectId={project.id} scene={scene} take={take} busy={busy} open={extending} onOpenChange={setExtending} hideTrigger />
        )}
        <AssetReferenceFeedback status={refCopy.status} manual={refCopy.manual} onDismiss={refCopy.dismiss} />
        <SceneTakeWarnings name={name} scene={scene} take={take} project={project} frameTake={frameTake} isSelected={isSelected} onReview={onReview} busy={busy} saving={saving} />
        {movable && moveFor === take.takeId && <TakeMovePicker take={take} scene={scene} move={move} busy={busy} savingMove={savingMove} />}
      </div>
    </li>
  );
}
