/**
 * Live diffusion progress for an image-gen call.
 *
 * Use when: Showing per-call image-gen progress.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { getActiveImageJob } from '../../services/apiImageVideo.js';

// Tracks live diffusion progress for an image-gen call. Returns:
//   { progress, begin, end, follow, resume }
// Wrap your generateImage() invocation between begin() and end() so the
// hook can match incoming socket events to the active generation by id.
// When the request resolves with a job still running, await follow(jobId)
// before end().
export function useImageGenProgress() {
  const [progress, setProgress] = useState(null);
  const activeRef = useRef(false);
  const generationIdRef = useRef(null);
  // Terminal events seen since begin() — a job can end before the request that
  // started it resolves with its id.
  const outcomesRef = useRef(new Map());
  const waiterRef = useRef(null);
  const reconnectedRef = useRef(false);

  // A terminal event sent while the socket was down is never replayed, so ask
  // the server whether the followed job is still running.
  const reconcile = useCallback(() => {
    const waiter = waiterRef.current;
    if (!waiter) return;
    getActiveImageJob({ silent: true }).then(({ activeJobs }) => {
      if (waiterRef.current !== waiter) return;
      if (activeJobs.some((job) => job.generationId === waiter.jobId)) return;
      waiterRef.current = null;
      waiter.resolve({ status: 'unknown' });
    }).catch(() => {}); // the request helper already reports it; the next reconnect retries
  }, []);

  useEffect(() => {
    const onStarted = (data) => {
      if (activeRef.current && !generationIdRef.current) {
        generationIdRef.current = data.generationId;
        // Seed with totalSteps from the started event so the status row
        // can show "Step 0/N" immediately instead of falling back to
        // "Waiting for first preview..." on the first poll cycle.
        setProgress({
          generationId: data.generationId,
          progress: 0,
          step: 0,
          totalSteps: data.totalSteps ?? null,
          eta: null,
          currentImage: null
        });
      }
    };
    // Merge fields rather than replacing — the server throttles
    // `currentImage` (every ~2s) and the SD API may omit step/totalSteps
    // on some polls. Replacing on every event makes the preview flicker
    // back to "Waiting for first preview..." between frames.
    const onProgress = (data) => {
      if (!activeRef.current || data.generationId !== generationIdRef.current) return;
      setProgress(prev => ({
        ...(prev || {}),
        generationId: data.generationId,
        progress: data.progress ?? prev?.progress ?? 0,
        eta: data.eta ?? prev?.eta ?? null,
        step: data.step ?? prev?.step ?? 0,
        totalSteps: data.totalSteps ?? prev?.totalSteps ?? null,
        currentImage: data.currentImage ?? prev?.currentImage ?? null
      }));
    };
    const onDone = (status) => (data) => {
      if (!activeRef.current) return;
      const outcome = { status, event: data };
      outcomesRef.current.set(data.generationId, outcome);
      if (data.generationId === generationIdRef.current) setProgress(null);
      const waiter = waiterRef.current;
      if (waiter?.jobId !== data.generationId) return;
      waiterRef.current = null;
      waiter.resolve(outcome);
    };
    const onCompleted = onDone('completed');
    const onFailed = onDone('failed');
    const onReconnect = () => {
      if (!activeRef.current) return;
      reconnectedRef.current = true;
      reconcile();
    };
    const stopGenStarted = subscribeSocketEvent('image-gen:started', onStarted);
    const stopGenProgress = subscribeSocketEvent('image-gen:progress', onProgress);
    const stopGenCompleted = subscribeSocketEvent('image-gen:completed', onCompleted);
    const stopGenFailed = subscribeSocketEvent('image-gen:failed', onFailed);
    const stopReconcile = subscribeSocketReconcile(onReconnect);
    return () => {
      stopGenStarted();
      stopGenProgress();
      stopGenCompleted();
      stopGenFailed();
      stopReconcile();
    };
  }, [reconcile]);

  const begin = useCallback(() => {
    activeRef.current = true;
    generationIdRef.current = null;
    outcomesRef.current.clear();
    waiterRef.current = null;
    reconnectedRef.current = false;
    setProgress(null);
  }, []);

  const end = useCallback(() => {
    activeRef.current = false;
    generationIdRef.current = null;
    outcomesRef.current.clear();
    waiterRef.current = null;
    reconnectedRef.current = false;
    setProgress(null);
  }, []);

  // Resolves when `jobId` ends: { status: 'completed' | 'failed', event }, or
  // { status: 'unknown' } when a reconnect finds it gone. Rebinds progress in
  // case another render's `started` event arrived first.
  const follow = useCallback((jobId) => new Promise((resolve) => {
    const outcome = outcomesRef.current.get(jobId);
    if (generationIdRef.current !== jobId) {
      generationIdRef.current = jobId;
      setProgress(null);
    }
    if (outcome) return resolve(outcome);
    waiterRef.current = { jobId, resolve };
    // The reconnect may have preceded the id, so nothing could be checked then.
    if (reconnectedRef.current) reconcile();
  }), [reconcile]);

  // Resume tracking an in-flight job spawned before this hook mounted.
  // Seeds state from the server snapshot (last frame + step) so the user
  // sees current progress immediately after navigating back.
  const resume = useCallback((activeJob) => {
    if (!activeJob?.generationId) return;
    activeRef.current = true;
    generationIdRef.current = activeJob.generationId;
    setProgress({
      generationId: activeJob.generationId,
      progress: activeJob.progress ?? 0,
      step: activeJob.step ?? 0,
      totalSteps: activeJob.totalSteps ?? null,
      eta: activeJob.eta ?? null,
      currentImage: activeJob.currentImage ?? null,
    });
  }, []);

  return { progress, begin, end, follow, resume };
}
