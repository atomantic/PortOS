import { useRef, useState } from 'react';
import { Undo2 } from '../../icons';
import toast from '../../ui/Toast.jsx';
import useMounted from '../../../hooks/useMounted.js';
import { deleteMusicVideoPoolAssets, markMusicVideoPoolAssets, selectMusicVideoSceneTake } from '../../../services/apiMusicVideo.js';
import { ownWrite } from '../../../services/socketWriteOrigin.js';
import { RECONCILE_PENDING, applyPoolDelete, poolInUseFor, poolInUseRefusal, poolKey, settlePoolDelete } from './poolItems.js';

/**
 * Mark, explain and delete a video's pool files, the same from every contact sheet.
 * `takes` folds the shots' changes into the board (`applyPoolMarks`, `applySceneEdit`),
 * `picked` is the file being acted on, `updatePool(updater, options)` applies a change
 * to the sheet's own list and `onGone(keys)` runs after a delete.
 * `run` does one thing at a time.
 */
export default function usePoolActions({ projectId, shotNumbers, takes, picked, updatePool, onGone }) {
  const [error, setError] = useState(null);
  // The server's refusal of a delete (other records use the media), until the user chooses Delete anyway.
  const [refusal, setRefusal] = useState(null);
  const [working, setWorking] = useState(false);
  const mounted = useMounted();
  // Answers a double click that lands before React renders the disabled controls.
  const workingRef = useRef(false);

  const run = (work) => {
    if (workingRef.current) return Promise.resolve();
    workingRef.current = true;
    setWorking(true);
    setError(null);
    return work()
      .catch((err) => { if (mounted.current) setError(err?.message || 'That did not work'); })
      .finally(() => { workingRef.current = false; if (mounted.current) setWorking(false); });
  };
  // Tapping the active mark clears it.
  const toggleMark = (mark, options = {}) => run(async () => {
    const previousMark = picked.mark || null;
    const next = previousMark === mark ? null : mark;
    const opt = { ...(options.keepInUse ? { keepInUse: true } : {}), silent: true };
    const result = await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], next, opt);
    // Bad rejects its takes on the shots not using it; the shots pick that up at once.
    takes?.applyPoolMarks?.(projectId, result);
    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) ? { ...item, mark: next } : item)), RECONCILE_PENDING);

    if (next === 'bad' && result?.changes?.length > 0) {
      const summaries = result.changes.map((c) => {
        const shotNum = shotNumbers.get(c.sceneId);
        const name = shotNum ? `Shot ${shotNum}` : (c.label || 'Shot');
        if (c.action === 'moved') return `${name} moved to next take`;
        if (c.reason === 'clip-frame-mismatch') return `${name} kept a clip made from a different start frame`;
        return `${name} flagged (selected take marked bad)`;
      });
      const toastText = summaries.join(' · ');
      let undoing = false;
      toast((t) => (
        <span className="flex items-center gap-3 text-xs">
          <span>{toastText}</span>
          <button
            type="button"
            onClick={async () => {
              if (undoing) return;
              undoing = true;
              const restored = [];
              const conflicts = [];
              try {
                await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], previousMark, { expectedMark: 'bad', silent: true })
                  .then((unmark) => {
                    restored.push('bad mark removed');
                    takes?.applyPoolMarks?.(projectId, unmark);
                    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) && item.mark === 'bad' ? { ...item, mark: previousMark } : item)), RECONCILE_PENDING);
                  }).catch((err) => {
                    if (err?.code !== 'MUSIC_VIDEO_UNDO_CONFLICT') throw err;
                    conflicts.push('asset mark');
                  });
                for (const change of result.changes) {
                  if (!change.previousTakeId) continue;
                  const shot = shotNumbers.has(change.sceneId) ? `shot ${shotNumbers.get(change.sceneId)}` : null;
                  await selectMusicVideoSceneTake(projectId, change.sceneId, change.previousTakeId, ownWrite({ expectedSelectedAssetId: change.toAssetId ?? null }))
                    .then((placed) => {
                      restored.push(`${shot || 'the shot'} back on its earlier take`);
                      if (placed?.sceneId) takes?.applySceneEdit?.(projectId, placed);
                    })
                    .catch((err) => {
                      if (err?.code !== 'MUSIC_VIDEO_UNDO_CONFLICT') throw err;
                      conflicts.push(shot || 'shot selection');
                    });
                }
                if (conflicts.length) toast.error(`Kept newer decisions for ${conflicts.join(', ')}. Other unchanged choices were restored.`);
                else toast.success(`Undone: ${restored.join(', ')}`);
              } catch (err) {
                toast.error(err?.message || 'Failed to undo');
              } finally {
                undoing = false;
                toast.dismiss(t.id);
              }
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-port-border px-2 py-0.5 text-[11px] text-port-accent hover:border-port-accent/40 hover:text-port-text"
          >
            <Undo2 size={12} aria-hidden="true" /> Undo
          </button>
        </span>
      ), { duration: 8000, label: toastText });
    }
  });
  // Why the picked file is bad, kept on the takes that hold it. The mark itself stays as it is.
  const setReasons = (reasons) => run(async () => {
    const result = await markMusicVideoPoolAssets(projectId, [{ kind: picked.kind, assetId: picked.assetId }], 'bad', { reasons, keepInUse: true, silent: true });
    takes?.applyPoolMarks?.(projectId, result);
    updatePool((prev) => prev.map((item) => (poolKey(item) === poolKey(picked) ? { ...item, reasons } : item)), RECONCILE_PENDING);
  });
  const remove = (targets) => run(async () => {
    const items = targets.map(({ kind: k, assetId }) => ({ kind: k, assetId }));
    const result = await deleteMusicVideoPoolAssets(projectId, items, { silent: true, force: poolInUseFor(refusal, targets) !== null })
      .catch((err) => {
        const refused = poolInUseRefusal(err, targets);
        if (!refused) throw err;
        setRefusal(refused);
        return null;
      });
    if (!result) return;
    setRefusal(null);
    const settled = settlePoolDelete(result, targets);
    updatePool((prev) => applyPoolDelete(prev, settled), RECONCILE_PENDING);
    onGone(settled.gone);
  });

  return { working, error, setError, run, toggleMark, setReasons, remove, inUseFor: (targets) => poolInUseFor(refusal, targets) };
}
