import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { generateImage } from '../../services/apiImageVideo';
import { ImagePlus, Loader2 } from '../icons';
import toast from '../ui/Toast';

import {
  attachWritersRoomSceneImage,
  getWritersRoomAnalysis,
  reserveWritersRoomRenderPreview,
} from '../../services/apiWritersRoom';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import useMounted from '../../hooks/useMounted';
import { createOrphanTerminalBuffer } from '../../lib/orphanTerminalBuffer';
import useMediaJobReconnectSettle from '../../hooks/useMediaJobReconnectSettle';
import { WR_IMAGE_DEFAULTS, buildSceneRenderPayload } from '../../lib/wrImageDefaults';
import { sceneAtCursor } from '../../lib/wrSceneCursor';
import {
  buildScenePromptParts,
  matchSceneCharacters,
  matchScenePlace,
} from '../../lib/scenePrompt';
import LiveBudgetBadge from './LiveBudgetBadge';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';

// What the Render button does used to live only in its `title`, invisible on a
// touch screen (#3567). It is a visible helper line now, and rides along in the
// accessible name PREFIXED by the button's own visible words so the two agree
// (WCAG 2.5.3 "Label in Name").
const RENDER_HINT = 'Renders a quick reference image for the scene at your cursor';

// Phase 5 live render preview. While the work has live mode opted in, the
// writer can trigger a quick reference render for the scene their cursor sits
// in — reusing the existing image-gen route (`generateImage`) and the shared
// image-gen socket queue (registered via `registerQueue` so the render dock
// labels + tracks it exactly like a storyboard render). A DISTINCT per-work
// daily render budget (separate from the text-suggest budget) is enforced
// server-side: we reserve a slot first, and only kick the render off if the
// reservation succeeds. On completion the image is persisted onto the script
// analysis via the same `scene-image` attach path the storyboard uses.
//
// Like LiveContinuationPanel this is a presentation + fetch shell: WorkEditor
// owns the textarea/cursor and the scene/analysis context, and feeds them in.
export default function LiveRenderPanel({
  workId,
  liveMode,
  getCursorOffset,
  body,
  renderContext,
  registerQueue,
  onSceneImageAttached,
  workTitle,
}) {
  const [reserving, setReserving] = useState(false);
  const [notice, setNotice] = useState(null);
  // Local render-usage so a fresh reservation updates the "N left today"
  // readout immediately; re-synced from the prop on a parent-driven change
  // (budget edit, work swap) so it isn't shadowed.
  const [renderUsage, setRenderUsage] = useState(liveMode?.renderUsage || null);
  useEffect(() => { setRenderUsage(liveMode?.renderUsage || null); }, [liveMode?.renderUsage]);
  const mountedRef = useMounted();

  // All job-scoped state captured at kickoff lives in one ref so a render that
  // finishes after the cursor moved / Adapt re-ran attaches to the analysis,
  // scene, and prompt it was STARTED against — not the live (possibly changed)
  // values. `{ jobId, sceneId, analysisId, prompt }`, or null when idle. Late
  // socket events whose generationId doesn't match jobId are ignored.
  const pendingJobRef = useRef(null);
  const [genStatus, setGenStatus] = useState('idle');
  // A terminal event that beats the kickoff response (a render that fails at once) is kept until the id is known.
  const [orphanTerminals] = useState(createOrphanTerminalBuffer);

  // Read the attach callback through a ref so the socket effect (and the
  // shared persist helper) stay identity-stable as the parent re-renders.
  const onAttachedRef = useRef(onSceneImageAttached);
  useEffect(() => { onAttachedRef.current = onSceneImageAttached; }, [onSceneImageAttached]);

  // Stabilize the derived context so it doesn't re-create the render callback's
  // deps on every parent render (renderContext is a fresh object each time).
  const ctx = useMemo(() => renderContext || {}, [renderContext]);
  const analysisId = ctx.analysisId || null;
  const scenes = useMemo(() => (Array.isArray(ctx.scenes) ? ctx.scenes : []), [ctx.scenes]);
  const imageCfg = ctx.imageCfg || WR_IMAGE_DEFAULTS;

  // Persist a finished render onto the script analysis AND fold the returned
  // sceneImages map up so the storyboard updates reactively without a refetch.
  // Used ONLY by the fast synchronous-completion path (external SD-API), which
  // returns its filename inline and never rides the media-job queue the
  // server-side writersRoomSceneImageHook listens to (#1363). The async
  // local/Codex lanes file durably via that hook and refresh the boards through
  // the `writers-room:scene-image` socket event below — no client round-trip.
  // Takes a job snapshot so it never reads live state. { silent: true } because
  // we own the error UI here (a console.warn) — without it the helper would also toast.
  const persistAttach = useCallback((job) => {
    if (!workId || !job?.analysisId || !job.jobId || !job.sceneId) return;
    attachWritersRoomSceneImage(workId, job.analysisId, {
      sceneId: job.sceneId,
      filename: `${job.jobId}.png`,
      jobId: job.jobId,
      prompt: job.prompt || null,
    }, { silent: true }).then((res) => {
      if (mountedRef.current && res?.analysis) onAttachedRef.current?.(res.analysis);
    }).catch((err) => {
      console.warn(`live render persist failed: ${err.message}`);
    });
  }, [workId, mountedRef]);

  // Resolve the scene under the caret so the button can name its target (and
  // disable when there's nothing to render). Recomputed cheaply on each render;
  // the caret read happens lazily inside the click handler so this is just for
  // the label/enabled state on the latest known offset.
  const [cursorOffset, setCursorOffset] = useState(null);
  // Only resolve a target once we've actually read the caret (on the first
  // render attempt). Before that, sceneAtCursor would default a null offset to
  // end-of-body and mislabel the last scene as "the cursor scene".
  const target = cursorOffset === null ? null : sceneAtCursor(scenes, body, cursorOffset);

  useEffect(() => {
    const onCompleted = (data) => {
      const job = pendingJobRef.current;
      if (!job) orphanTerminals.note(data.generationId, true);
      if (!job || data.generationId !== job.jobId) return;
      pendingJobRef.current = null;
      if (mountedRef.current) setGenStatus('idle');
      // The async render's durable attach is filed server-side by
      // writersRoomSceneImageHook off this job's `writersRoom` tag (#1363); the
      // boards refresh via the `writers-room:scene-image` event below, so there's
      // no client attach here. Button state only.
    };
    const onFailed = (data) => {
      const job = pendingJobRef.current;
      if (!job) orphanTerminals.note(data.generationId, true);
      if (!job || data.generationId !== job.jobId) return;
      pendingJobRef.current = null;
      if (mountedRef.current) setGenStatus('idle');
    };
    // The hook fires `writers-room:scene-image` once an async render lands on the
    // analysis snapshot — fold that entry up so the boards update reactively.
    // Gate on workId (the event is broadcast to every client); the downstream
    // merge guards on analysis id, so a stale analysisId is dropped there.
    const onSceneImage = (data) => {
      if (!data || data.workId !== workId || !data.analysisId || !data.sceneId) return;
      if (mountedRef.current) {
        onAttachedRef.current?.({ id: data.analysisId, sceneImages: { [data.sceneId]: data.image } });
      }
    };
    const stopGenCompleted = subscribeSocketEvent('image-gen:completed', onCompleted);
    const stopGenFailed = subscribeSocketEvent('image-gen:failed', onFailed);
    // A canceled render (e.g. dropped from the Media Jobs queue) clears the
    // in-flight state exactly like a failure — and a queued-then-canceled job
    // emits no *:failed, so this is the only signal that clears "Rendering…"
    // for it (#1791). Reuse onFailed rather than duplicate its body.
    const stopGenCanceled = subscribeSocketEvent('image-gen:canceled', onFailed);
    const stopSceneImage = subscribeSocketEvent('writers-room:scene-image', onSceneImage);
    return () => {
      stopGenCompleted();
      stopGenFailed();
      stopGenCanceled();
      stopSceneImage();
    };
    // The job snapshot is read from pendingJobRef (set at kickoff); the attach
    // bridge is read through onAttachedRef. Re-bind when workId changes so the
    // scene-image gate matches the current work.
  }, [mountedRef, workId, orphanTerminals]);

  // A terminal event emitted while the socket was down is never replayed, which
  // would leave the button on "Rendering…" until reload (#15167). On reconnect the
  // pending job is re-read and settled exactly like the event would have; a
  // completed render also re-reads the analysis, standing in for the missed
  // `writers-room:scene-image` event (the attach itself was filed server-side).
  useMediaJobReconnectSettle(
    () => (pendingJobRef.current ? [pendingJobRef.current.jobId] : []),
    (_jobId, job) => {
      const pending = pendingJobRef.current;
      pendingJobRef.current = null;
      setGenStatus('idle');
      if (job.status !== 'completed' || !workId || !pending?.analysisId) return;
      getWritersRoomAnalysis(workId, pending.analysisId, { silent: true })
        .then((analysis) => { if (mountedRef.current && analysis) onAttachedRef.current?.(analysis); })
        .catch((err) => { console.warn(`⚠️ live render refresh failed: ${err.message}`); });
    },
  );

  const renderCursorScene = useCallback(async () => {
    if (reserving || genStatus === 'running') return;
    const offset = getCursorOffset?.();
    setCursorOffset(offset ?? null);
    const hit = sceneAtCursor(scenes, body, offset);
    if (!hit) {
      setNotice('Place your cursor inside a script scene, then try again. (Run Adapt to script if you have no scenes yet.)');
      return;
    }
    const { scene } = hit;
    if (!scene.visualPrompt?.trim()) {
      setNotice('That scene has no visual prompt yet — re-run Adapt to script to refresh it.');
      return;
    }
    if (!analysisId) {
      setNotice('No script analysis to attach the render to yet — run Adapt to script first.');
      return;
    }

    setNotice(null);
    setReserving(true);
    // Reserve a render slot against the per-work daily render budget BEFORE
    // spending the GPU/provider. 409 → live mode off, 429 → budget spent; both
    // are expected control-flow shown inline, not red toasts.
    const reservation = await reserveWritersRoomRenderPreview(workId, { silent: true }).catch((err) => {
      if (mountedRef.current) {
        if (err?.status === 429) setNotice('Daily render budget reached — resets at UTC midnight.');
        else if (err?.status === 409) setNotice('Live mode is off for this work.');
        else toast.error(`Render reservation failed: ${err.message}`);
      }
      return null;
    });
    if (!mountedRef.current) return;
    setReserving(false);
    if (!reservation) return;
    if (reservation.renderUsage) setRenderUsage(reservation.renderUsage);

    const matchedCharacters = matchSceneCharacters(scene.characters, ctx.charByKey);
    const matchedPlace = matchScenePlace(scene.slugline, ctx.placeByKey);
    const { prompt, additions } = buildScenePromptParts(workTitle, scene, matchedCharacters, ctx.imageStyle?.prompt || '', matchedPlace);

    setGenStatus('running');
    const res = await generateImage(buildSceneRenderPayload({
      prompt,
      promptAdditions: additions,
      negativePrompt: ctx.imageStyle?.negativePrompt || '',
      imageCfg,
      writersRoom: { workId, analysisId, sceneId: scene.id },
    }), { silent: true }).catch((err) => {
      if (mountedRef.current) {
        toast.error(`Render failed: ${err.message}`);
        setGenStatus('idle');
      }
      return null;
    });
    if (!mountedRef.current) return;
    if (!res) return;
    const jobId = res.jobId || res.generationId || null;
    if (!jobId) {
      setGenStatus('idle');
      return;
    }
    const job = { jobId, sceneId: scene.id, analysisId, prompt };
    // Whether to wait on the socket. A fast/synchronous backend (some external
    // SD-API / Codex paths) returns a finished result whose image-gen:completed
    // socket event already fired before we set pendingJobRef — so the socket
    // handler ignored it and the button would stick on "Rendering…" with no
    // attach. Those responses carry a path/filename and NO (or terminal)
    // status, so treat a job as still-running ONLY when it explicitly reports
    // queued/running; otherwise finalize inline.
    const stillRunning = res.status === 'queued' || res.status === 'running';
    if (!stillRunning) {
      setGenStatus('idle');
      persistAttach(job);
      return;
    }
    if (orphanTerminals.take(jobId)) {
      // The job already ended; its event arrived before this response.
      setGenStatus('idle');
      return;
    }
    pendingJobRef.current = job;
    // Register into the shared render dock so the job shows alongside storyboard
    // renders.
    const num = hit.sceneNumber;
    const numLabel = Number.isFinite(num) ? `S${String(num).padStart(2, '0')}` : '';
    const sceneLabel = `${numLabel} ${scene.heading || ''}`.trim() || scene.heading || 'Scene';
    registerQueue?.({ jobId, sceneId: scene.id, sceneLabel: `Preview · ${sceneLabel}` });
    toast('Live preview rendering — see the render dock', { icon: '🎬' });
  }, [reserving, genStatus, getCursorOffset, scenes, body, analysisId, workId, workTitle, imageCfg, ctx, registerQueue, persistAttach, mountedRef, orphanTerminals]);

  if (!liveMode?.enabled) return null;

  const budget = liveMode?.dailyRenderBudget ?? 0;
  const spent = renderUsage?.count ?? 0;
  const busy = reserving || genStatus === 'running';
  const renderText = genStatus === 'running' ? 'Rendering…' : 'Render scene';
  const targetLabel = target
    ? `S${String(target.sceneNumber).padStart(2, '0')} ${target.scene.heading || ''}`.trim()
    : null;

  return (
    <div className="px-3 py-2 border-b border-port-border">
      <div className="flex items-center justify-between gap-x-2 gap-y-1 flex-wrap">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-port-success">
          <ImagePlus size={12} /> Live Render
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {busy && <RenderPracticeOffer />}
          <LiveBudgetBadge label="Renders" budget={budget} spent={spent} />
          {/* 44px tap target. No negative margin to claw the height back the
              way a list row can (#3565): this header WRAPS at phone widths, and
              a button pulled 8px up would then overlap the line above it. */}
          <button
            type="button"
            onClick={renderCursorScene}
            disabled={busy}
            className="flex items-center justify-center gap-1 min-h-[44px] px-2 text-[10px] rounded bg-port-bg border border-port-border text-gray-300 hover:text-white disabled:opacity-50"
            title={`${renderText}: ${RENDER_HINT}`}
            aria-label={`${renderText}: ${RENDER_HINT}`}
          >
            {busy ? <Loader2 size={10} className="animate-spin" /> : <ImagePlus size={10} />}
            {renderText}
          </button>
        </div>
      </div>
      {notice ? (
        <div className="mt-1.5 text-[10px] text-gray-400">{notice}</div>
      ) : (
        <>
          <div className="mt-1 text-[10px] text-gray-500">{RENDER_HINT}.</div>
          {/* The heading can be long, so this line (and only this line) truncates. */}
          <div className="text-[10px] text-gray-400 truncate" title={targetLabel || undefined}>
            {targetLabel ? `Cursor scene: ${targetLabel}` : 'Place your cursor in a scene to render it.'}
          </div>
        </>
      )}
    </div>
  );
}
