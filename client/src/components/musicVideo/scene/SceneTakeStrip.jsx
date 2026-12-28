import { useRef, useState } from 'react';
import { sceneTakeList, sceneUsesTake, takePreviewKey, TAKE_SLOT } from '../../../lib/musicVideoTakes.js';
import SceneTakeCard from './SceneTakeCard.jsx';
import SceneTakeNote from './SceneTakeNote.jsx';
import TakeDeleteConfirm from '../../media/TakeDeleteConfirm.jsx';
import useClipTravelAdvice from '../../../hooks/useClipTravelAdvice.js';
import InlineStatus from '../../ui/InlineStatus.jsx';

const KIND_LABEL = { image: 'Frame takes', video: 'Clip takes', endImage: 'End frame takes' };
const SLOT_LABEL = { image: 'Frame', video: 'Clip', endImage: 'End frame' };

/**
 * Side-by-side review of one scene slot's takes (#8965): every render or
 * import is a candidate; the director explicitly picks the one the render uses,
 * rejects the ones that miss (with optional reasons and a note for the next attempt), and restores a
 * rejected take by selecting it. Used compactly on each SceneCard and at a
 * larger size in the project contact sheet.
 *
 * Rejecting a take only says it is not for this shot: it stays available to
 * other shots in Swap. Bad is a separate mark (`marks`, the project's
 * assetMarks; `onMark(take, 'bad' | null)`) for files to clean up later; the
 * server also rejects a bad file's takes on the shots not using it.
 *
 * A legacy take (a pre-takes selection the server hasn't materialized yet)
 * has copy actions but no review actions, because it has no take id to address.
 * `grid` lays the takes out in rows that fit the width instead of one scrolling row.
 * `pending` lists renders still in flight for this slot (`{ key, label, running, progress }`):
 * each shows as a "Rendering grok…" placeholder after the takes until its take lands.
 * `onCheck(take)` runs a vision check of a start or end frame take against its shot; `checking` holds
 * the take ids in flight. A checked take wears its verdict, which opens to the misses.
 * `saving` holds the take controls waiting on a reply (useMusicVideoTakes `pending`, keys from `takeControl`):
 * each shows it is saving and stays disabled until the reply, so a slow reply is not pressed twice.
 * `onMove(take, toSceneId)` moves a take the shot is not using to another shot of `project`, to organize takes
 * (a rejected or bad one included); it keeps its status and note there.
 * `onDelete(take, options)` (a promise for `{ force }`) deletes a take's file from the media library, after a question under the takes.
 * `namePrefix` (optional, e.g. `Shot 3`) goes before each take's name where several shots share one view, such as the contact sheet.
 * `travel` (`{ onMirror, onTrim(take, range) }`, clip takes only) turns on the #25030 screen-travel badges for a
 * shot with a Screen travel setting: a take filed before the measure existed is measured when the shot opens.
 */
export default function SceneTakeStrip({
  scene, project = null, greyboxPlaces, kind, namePrefix = null, busy = false, saving = null, large = false, grid = false, onSelect, onReview, onOpenPreview, marks = null, onMark = null, pending = [],
  onCheck = null, checking = null, onRefine = null, refineDisabled = false, onMove = null, onDelete = null, travel = null,
}) {
  const [noteFor, setNoteFor] = useState(null);
  const [deleteFor, setDeleteFor] = useState(null);
  const [moveFor, setMoveFor] = useState(null);
  const [playingId, setPlayingId] = useState(null);
  const [openVerdict, setOpenVerdict] = useState(null);
  const copyPointer = useRef(false);
  const listRef = useRef(null);
  const takes = sceneTakeList(scene, kind);
  const selected = scene[TAKE_SLOT[kind]] || null;
  const travelAdvice = useClipTravelAdvice(travel && kind === 'video' ? takes.map((take) => ({ key: take.assetId, id: take.assetId, travel: take.clipTravel })) : [],
    { screenTravel: scene.screenTravel, mirrored: scene.mirror === true });
  const travelFor = (take) => (travelAdvice.has(take.assetId) ? { ...travel, advice: travelAdvice.get(take.assetId) } : null);
  const rendering = Array.isArray(pending) ? pending : [];
  if (takes.length === 0 && rendering.length === 0) return null;

  const noted = noteFor ? takes.find((take) => take.takeId === noteFor) : null;
  const doomed = deleteFor ? takes.find((take) => take.takeId === deleteFor) : null;
  // Card, note row and delete question all call a take by this one name.
  const takeName = (take) => [namePrefix, `${SLOT_LABEL[kind]} take ${takes.indexOf(take) + 1}`].filter(Boolean).join(' ');
  const judged = noted?.status === 'rejected' || (noted && marks?.[takePreviewKey(noted)] === 'bad');
  const thumbClass = grid ? 'min-w-0' : `${large ? 'w-40' : 'w-24'} shrink-0`;
  const moveTargets = onMove ? (project?.scenes || []).filter((entry) => entry.sceneId !== scene.sceneId)
    .slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)) : [];

  return (
    <div className="space-y-1">
      <div className="text-[11px] text-port-text-muted">
        {KIND_LABEL[kind]} ({takes.length}){rendering.length ? ` · ${rendering.length} rendering` : ''}
      </div>
      <ul ref={listRef} className={grid ? 'grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(6rem,1fr))]' : 'flex gap-2 overflow-x-auto p-1'} aria-label={`${KIND_LABEL[kind]} for ${scene.label || `scene ${scene.order + 1}`}`}>
        {takes.map((take) => (
          <SceneTakeCard key={take.takeId || `legacy-${take.assetId}`} take={take} name={takeName(take)} scene={scene} project={project} greyboxPlaces={greyboxPlaces}
            kind={kind} thumbClass={thumbClass} isSelected={take.assetId === selected} busy={busy} saving={saving}
            playback={{ playingId, setPlayingId, copyPointer }} verdict={{ openVerdict, setOpenVerdict }}
            notes={{ noteFor, openNote: (opened) => setNoteFor(opened.takeId) }}
            move={{ moveFor, setMoveFor, moveTargets, onMove }}
            actions={{ onSelect, onReview, onOpenPreview, marks, onMark, onCheck, checking, onRefine, refineDisabled,
              deleteFor, onAskDelete: onDelete ? (asked) => setDeleteFor(asked.takeId === deleteFor ? null : asked.takeId) : null }}
            travel={travelFor(take)} />
        ))}
        {rendering.map((job) => {
          const pct = job.running && typeof job.progress === 'number' ? Math.round(job.progress * 100) : null;
          return (
            <li key={`pending-${job.key}`} className={thumbClass} data-testid="pending-take">
              <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded border border-dashed border-port-accent/60 bg-port-bg px-1 text-center text-[10px] text-port-text-muted">
                <InlineStatus className="flex-col gap-1 text-port-text" iconClassName="text-port-accent">Rendering{job.label ? ` ${job.label}` : ''}…</InlineStatus>
                <span>{job.running ? (pct != null ? `${pct}%` : 'Running') : 'Queued'}</span>
              </div>
            </li>
          );
        })}
      </ul>
      {noted && <SceneTakeNote key={noted.takeId} take={noted} name={takeName(noted)} onClose={() => setNoteFor(null)}
        onEnter={() => listRef.current.children[takes.indexOf(noted)].querySelector('button').focus()}
        onSave={(patch) => onReview?.(noted, patch)} onReasons={judged && onReview ? (reasons) => onReview(noted, { reasons }) : null} />}
      {doomed && <TakeDeleteConfirm key={doomed.takeId} kind={kind === 'video' ? 'video' : 'image'} assetId={doomed.assetId} name={takeName(doomed)}
        inUse={sceneUsesTake(scene, doomed)}
        isOwnUse={(usage) => usage.source === 'music-video' && usage.id === project?.id && usage.href?.endsWith(`/scene/${encodeURIComponent(scene.sceneId)}`)}
        onDelete={(options) => onDelete(doomed, options)} onCancel={() => setDeleteFor(null)} />}
    </div>
  );
}
