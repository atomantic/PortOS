// The way on from a Film edit that could not be made: an error toast whose button names the shot or opens it in Script.

import { useCallback, useEffect, useRef } from 'react';
import { filmScript, promoteFilmShot } from '../../../lib/filmScript.js';
import useMounted from '../../../hooks/useMounted.js';
import toast from '../../ui/Toast';
import { filmOpenScriptRecoveryAction, toastFilmRecoveryError } from '../filmRecoveryToast.jsx';

/**
 * Returns `{ showRecoveryError, recoveryActionFor, promoteShot }`, which keep their identity. A toast outlives the render that
 * raised it, so its button reads the editor as it is at the click. Leaving the script or the version closes its toasts.
 */
export default function useFilmRecovery({ workId, activeDraftId, bodyRef, canPromote, reservedShotIds, onReplaceBody, open, openShotInScript }) {
  const mounted = useMounted();
  const recoveryLiveRef = useRef(null);
  recoveryLiveRef.current = {
    workId,
    activeDraftId,
    canPromote,
    reservedShotIds,
    onReplaceBody,
    open,
    openShotInScript,
  };
  const recoveryToastIdsRef = useRef(new Set());
  useEffect(() => () => {
    for (const id of recoveryToastIdsRef.current) toast.dismiss?.(id);
    recoveryToastIdsRef.current.clear();
  }, [workId, activeDraftId]);
  const showRecoveryError = useCallback((message, action, options) => {
    const id = toastFilmRecoveryError(message, action, options);
    if (id) recoveryToastIdsRef.current.add(id);
  }, []);
  const promoteShot = useCallback((targetId, fence = null) => {
    const live = recoveryLiveRef.current;
    if (!mounted.current || !live?.canPromote || !targetId) return null;
    if (fence) {
      if (live.workId !== fence.expectedWorkId || live.activeDraftId !== fence.expectedDraftId) return null;
      if (bodyRef.current !== fence.expectedBody) return null;
    }
    const result = promoteFilmShot(bodyRef.current, targetId, { reserved: live.reservedShotIds() });
    if (!result) return null;
    live.onReplaceBody(result.body, 'Name shot', { save: true });
    live.open(result.sceneId);
    return result.sceneId;
  }, [bodyRef, mounted]);
  const recoveryActionFor = useCallback((targetId, fence = null) => {
    const live = recoveryLiveRef.current;
    const snapshotBody = bodyRef.current;
    const snapshotWorkId = live.workId;
    const snapshotDraftId = live.activeDraftId;
    if (fence && (snapshotWorkId !== fence.expectedWorkId || snapshotDraftId !== fence.expectedDraftId)) {
      return null;
    }
    const expectedBody = fence ? fence.expectedBody : snapshotBody;
    const bodyUnchanged = snapshotBody === expectedBody;
    const current = targetId ? filmScript(snapshotBody).scenes.find((item) => item.sceneId === targetId) : null;
    if (bodyUnchanged && current?.estimated && live.canPromote) {
      const expected = { expectedBody: snapshotBody, expectedWorkId: snapshotWorkId, expectedDraftId: snapshotDraftId };
      return { label: 'Name this shot', onClick: () => promoteShot(targetId, expected) };
    }
    return filmOpenScriptRecoveryAction({
      targetId,
      snapshotBody,
      expectedBody,
      getBody: () => bodyRef.current,
      isCurrentContext: () => {
        const currentLive = recoveryLiveRef.current;
        return mounted.current && currentLive.workId === snapshotWorkId && currentLive.activeDraftId === snapshotDraftId;
      },
      onOpenScript: (id) => recoveryLiveRef.current.openShotInScript(id),
    });
  }, [bodyRef, mounted, promoteShot]);
  return { showRecoveryError, recoveryActionFor, promoteShot };
}
