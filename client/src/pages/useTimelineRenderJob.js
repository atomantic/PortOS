import { useEffect, useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { cancelTimelineRender, renderTimelineProject } from '../services/apiImageVideo.js';
import { useSseProgress, isTerminalSseFrame } from '../hooks/useSseProgress';

/**
 * The project's render: the server says which job runs and which render was the last when the project loads, so both
 * are there after the user left the editor. The job's event stream reports the rest.
 */
export function useTimelineRenderJob({ projectId, project, hasSegments, flushForRender, onSettled }) {
  const settled = useRef(onSettled);
  useEffect(() => { settled.current = onSettled; }, [onSettled]);
  const [renderJob, setRenderJob] = useState(null);
  const [lastRender, setLastRender] = useState(null);
  const activeRenderJobId = project?.activeRenderJobId;
  useEffect(() => {
    if (activeRenderJobId) setRenderJob({ id: activeRenderJobId, projectId });
  }, [activeRenderJobId, projectId]);
  useEffect(() => { setLastRender(project?.lastRender ?? null); }, [project?.lastRender]);
  // Set while the server has refused to render an unchanged cut a second time; an edit answers the question.
  const [unchanged, setUnchanged] = useState(false);
  useEffect(() => { setUnchanged(false); }, [project?.updatedAt]);
  const renderJobId = renderJob && renderJob.projectId === projectId ? renderJob.id : null;
  const [cancelingJobId, setCancelingJobId] = useState(null);
  const cancelRequest = useRef(null);
  // Start single-flight: checked and set synchronously, so a second click in the
  // same tick cannot flush and POST a second render. `starting` drives the button.
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    setCancelingJobId(null);
    return () => {
      cancelRequest.current?.abort();
      cancelRequest.current = null;
    };
  }, [renderJobId]);

  const handleRender = async ({ again = false } = {}) => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setUnchanged(false);
    try {
      if (!hasSegments) {
        toast.error('Add at least one clip before rendering');
        return;
      }
      // Flush any pending PATCH so the server-side render reads the latest
      // layout. If the save fails (conflict, network), abort — otherwise we'd
      // render a stale server-side timeline while the UI shows fresh edits.
      const saved = await flushForRender();
      if (!saved) return;
      const result = await renderTimelineProject(projectId, { again }, { silent: true }).catch((err) => {
        if (err.code === 'RENDER_IN_PROGRESS') {
          const jobId = err.context?.jobId;
          if (jobId) {
            setRenderJob({ id: jobId, projectId });
            toast('Re-attaching to in-flight render');
          } else {
            toast(err.message);
          }
          return null;
        }
        if (err.code === 'RENDER_UNCHANGED') {
          // The server matched the current cut, even after edits were undone.
          setLastRender({ ...err.context.lastRender, sourceUpdatedAt: project.updatedAt });
          setUnchanged(true);
          return null;
        }
        if (err.code === 'MISSING_CLIPS') {
          const gone = [...(err.context?.missingClipIds || []), ...(err.context?.missingAssets || [])];
          toast.error(`Render failed — ${gone.length} missing source${gone.length === 1 ? '' : 's'}`);
          return null;
        }
        toast.error(`Render failed: ${err.message}`);
        return null;
      });
      if (result?.jobId) setRenderJob({ id: result.jobId, projectId });
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    if (!renderJobId || cancelRequest.current) return;
    const controller = new AbortController();
    cancelRequest.current = controller;
    setCancelingJobId(renderJobId);
    try {
      await cancelTimelineRender(renderJobId, { silent: true, signal: controller.signal });
    } catch (err) {
      // Completion can win the race with Cancel. The stream still owns the outcome.
      if (controller.signal.aborted || err.code === 'ALREADY_TERMINAL') return;
      cancelRequest.current = null;
      setCancelingJobId(null);
      if (!err.toasted) toast.error(`Cancel failed: ${err.message}`);
    }
  };

  // SSE progress wiring — subscribes to the render jobId's event stream (via
  // the shared useSseProgress lifecycle). Frame shapes come from
  // server/services/videoTimeline/local.js (progress / complete / error / canceled).
  const { latest: renderFrame, closed: renderStreamClosed } = useSseProgress(
    renderJobId ? `/api/video-timeline/${renderJobId}/events` : null,
    { enabled: !!renderJobId, maxFrames: 0 },
  );
  // Derived, not stored: a terminal frame isn't type 'progress', so the reset to
  // zero on complete/error/cancel falls out for free.
  const renderProgress = renderFrame?.type === 'progress' ? renderFrame.progress : 0;
  useEffect(() => {
    if (!renderJobId || !renderFrame) return;
    if (renderFrame.type === 'progress') return;
    // A genuine terminal frame sets `latest` and `closed` in the same commit,
    // so they're visible together here. A STALE terminal frame — the hook
    // keeps `latest` across the disabled gap, so starting a second render
    // briefly re-exposes the previous job's final frame — arrives with
    // `closed === false`; without this gate it would duplicate the toast and
    // tear down the new render's UI while ffmpeg keeps running.
    if (!renderStreamClosed || !isTerminalSseFrame(renderFrame)) return;
    settled.current?.();
    if (renderFrame.type === 'complete') {
      toast.success(settled.current ? 'MP4 ready' : 'Timeline rendered');
      // Effects the render played as a plain cut (a dissolve with no footage to spare).
      if (renderFrame.result.notes?.length) toast(renderFrame.result.notes.join('\n'), { duration: 10000 });
      const { id, filename, sourceUpdatedAt } = renderFrame.result;
      setLastRender({ historyId: id, filename, sourceUpdatedAt, at: new Date().toISOString() });
      setRenderJob(null);
    } else if (renderFrame.type === 'error') {
      toast.error(renderFrame.error || 'Render failed');
      setRenderJob(null);
    } else {
      // canceled (either spelling — the hook treats both as terminal)
      toast('Render cancelled');
      setRenderJob(null);
    }
  }, [renderJobId, renderFrame, renderStreamClosed]);
  useEffect(() => {
    // Stream ended without a terminal frame — connection lost. Terminal frames
    // are handled (and clear the active job) in the frame effect above.
    if (!renderJobId || !renderStreamClosed) return;
    if (isTerminalSseFrame(renderFrame)) return;
    settled.current?.();
    toast.error('Lost connection to render — check Media History');
    setRenderJob(null);
  }, [renderJobId, renderStreamClosed, renderFrame]);

  return {
    handleRender, handleCancel, starting, renderJobId, renderProgress, canceling: !!renderJobId && cancelingJobId === renderJobId,
    lastRender, unchanged, dismissUnchanged: () => setUnchanged(false),
  };
}
