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
// For synchronous external submits, begin(correlationId) binds the matching
// start event. For job-based submits, begin() buffers early terminal events
// until follow(jobId) identifies the job. Call end() once the request settles.
export function useImageGenProgress() {
  const [progress, setProgress] = useState(null);
  const activeRef = useRef(false);
  const correlationIdRef = useRef(null);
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
      activeRef.current = false;
      setProgress(null);
      waiter.resolve({ status: 'unknown' });
    }).catch(() => {}); // the request helper already reports it; the next reconnect retries
  }, []);

  useEffect(() => {
    const onStarted = ({ correlationId, generationId, totalSteps }) => {
      if (!activeRef.current || generationIdRef.current || !correlationIdRef.current) return;
      if (correlationId !== correlationIdRef.current || !generationId) return;
      generationIdRef.current = generationId;
      // Bind the render before its first provider progress observation.
      setProgress({
        generationId,
        progress: null,
        step: null,
        totalSteps: totalSteps ?? null,
        eta: null,
        currentImage: null,
      });
    };
    // Merge fields rather than replacing — the server throttles
    // `currentImage` (every ~2s) and providers may omit step/totalSteps
    // on some polls. Replacing on every event makes the preview flicker
    // back to "Waiting for first preview..." between frames.
    const onProgress = (data) => {
      if (!activeRef.current || !generationIdRef.current || data.generationId !== generationIdRef.current) return;
      setProgress(prev => ({
        ...(prev || {}),
        generationId: data.generationId,
        progress: data.progress ?? prev?.progress ?? null,
        eta: data.eta ?? prev?.eta ?? null,
        step: data.step ?? prev?.step ?? null,
        totalSteps: data.totalSteps ?? prev?.totalSteps ?? null,
        currentImage: data.currentImage ?? prev?.currentImage ?? null
      }));
    };
    const onDone = (status) => (data) => {
      if (!activeRef.current || !data.generationId) return;
      const outcome = { status, event: data };
      if (!generationIdRef.current && !correlationIdRef.current) {
        outcomesRef.current.set(data.generationId, outcome);
        return;
      }
      if (data.generationId !== generationIdRef.current) return;
      activeRef.current = false;
      setProgress(null);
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
    const stopGenCanceled = subscribeSocketEvent('image-gen:canceled', onDone('canceled'));
    const stopReconcile = subscribeSocketReconcile(onReconnect);
    return () => {
      stopGenStarted();
      stopGenProgress();
      stopGenCompleted();
      stopGenFailed();
      stopGenCanceled();
      stopReconcile();
    };
  }, [reconcile]);

  const begin = useCallback((correlationId = null) => {
    activeRef.current = true;
    correlationIdRef.current = correlationId;
    generationIdRef.current = null;
    outcomesRef.current.clear();
    waiterRef.current = null;
    reconnectedRef.current = false;
    setProgress(null);
  }, []);

  const end = useCallback(() => {
    activeRef.current = false;
    correlationIdRef.current = null;
    generationIdRef.current = null;
    outcomesRef.current.clear();
    waiterRef.current = null;
    reconnectedRef.current = false;
    setProgress(null);
  }, []);

  // Resolves when `jobId` ends: { status: 'completed' | 'failed' | 'canceled', event }, or
  // { status: 'unknown' } when a reconnect finds it gone.
  const follow = useCallback((jobId) => new Promise((resolve) => {
    const outcome = outcomesRef.current.get(jobId);
    outcomesRef.current.clear();
    generationIdRef.current = jobId;
    if (outcome) {
      activeRef.current = false;
      return resolve(outcome);
    }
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
      progress: activeJob.progress ?? null,
      step: activeJob.step ?? null,
      totalSteps: activeJob.totalSteps ?? null,
      eta: activeJob.eta ?? null,
      currentImage: activeJob.currentImage ?? null,
    });
  }, []);

  return { progress, begin, end, follow, resume };
}
