import ProgressBar from '../ui/ProgressBar.jsx';
import { generateImage } from '../../services/apiImageVideo';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Loader2,
  MoreHorizontal,
  Sparkles,
  Users,
  FileSignature,
  Crosshair,
} from '../icons';
import toast from '../ui/Toast';

import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { createOrphanTerminalBuffer } from '../../lib/orphanTerminalBuffer';
import { getWritersRoomAnalysis } from '../../services/apiWritersRoom';
import useMediaJobReconnectSettle from '../../hooks/useMediaJobReconnectSettle';
import useClickOutside from '../../hooks/useClickOutside';
import { WR_IMAGE_DEFAULTS, buildSceneRenderPayload } from '../../lib/wrImageDefaults';
import {
  buildScenePromptParts,
  matchSceneCharacters,
  matchScenePlace,
  normCharKey,
} from '../../lib/scenePrompt';

const SceneCard = forwardRef(function SceneCard({
  scene,
  sceneNumber = null,
  workId,
  analysisId,
  workTitle,
  imageCfg = WR_IMAGE_DEFAULTS,
  imageStyle = null,
  initialImage = null,
  readingTheme = 'dark',
  charByKey = null,
  placeByKey = null,
  isActive = false,
  onJumpToProse = null,
  onDebug = null,
  hotRef = null,
  onHoverEnter = null,
  onHoverLeave = null,
  onRenderStart = null,
  onSceneImageAttached = null,
}, ref) {
  const light = readingTheme === 'light';
  const matchedCharacters = useMemo(
    () => matchSceneCharacters(scene.characters, charByKey),
    [scene.characters, charByKey]
  );
  const matchedPlace = useMemo(
    () => matchScenePlace(scene.slugline, placeByKey),
    [scene.slugline, placeByKey]
  );
  // Per-chip lookup map — name/alias keys → matched character profile. Built
  // once so the chip render is O(1) per chip instead of an O(chars × aliases)
  // .find()+.some() scan for every chip on every render. Big casts can have
  // dozens of aliases per character; the inner double-loop showed up in
  // perf traces.
  const chipProfileByKey = useMemo(() => {
    const map = new Map();
    for (const profile of matchedCharacters) {
      map.set(normCharKey(profile.name), profile);
      for (const alias of profile.aliases || []) map.set(normCharKey(alias), profile);
    }
    return map;
  }, [matchedCharacters]);
  const [genStatus, setGenStatus] = useState(initialImage ? 'done' : 'idle');
  const [generated, setGenerated] = useState(initialImage
    ? { path: `/data/images/${initialImage.filename}`, jobId: initialImage.jobId, prompt: initialImage.prompt }
    : null);
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState(null);
  const [showDebugMenu, setShowDebugMenu] = useState(false);
  const jobIdRef = useRef(null);
  // A terminal event that beats the kickoff response (a still that fails at once) is kept until the id is known.
  const [orphanTerminals] = useState(createOrphanTerminalBuffer);
  const debugMenuRef = useRef(null);
  // Terminal handlers of the live socket effect, reused by the reconnect settle below.
  const terminalHandlersRef = useRef(null);
  // Picture a render replaced when it started. A failed or refused render puts
  // it back (the file is still on the server) so the card shows it beside the
  // error. Cleared on every terminal path.
  const previousImageRef = useRef(null);
  const restorePreviousImage = () => {
    setGenerated(previousImageRef.current);
    previousImageRef.current = null;
  };

  // Sync local image state when parent reloads analyses (e.g. post-re-Adapt)
  // so a fresh image appears without forcing the user to re-click Generate.
  useEffect(() => {
    if (!initialImage) return;
    setGenerated({
      path: `/data/images/${initialImage.filename}`,
      jobId: initialImage.jobId,
      prompt: initialImage.prompt,
    });
    setGenStatus('done');
  }, [initialImage?.filename]);

  useClickOutside(debugMenuRef, showDebugMenu, () => setShowDebugMenu(false));

  useEffect(() => {
    const onStarted = (data) => {
      if (!jobIdRef.current || data.generationId !== jobIdRef.current) return;
      setProgress((prev) => ({
        ...(prev || {}),
        progress: 0,
        step: 0,
        totalSteps: data.totalSteps ?? prev?.totalSteps ?? null,
        currentImage: null,
      }));
    };
    const onProgress = (data) => {
      if (!jobIdRef.current || data.generationId !== jobIdRef.current) return;
      setProgress((prev) => ({
        ...(prev || {}),
        progress: data.progress ?? prev?.progress ?? 0,
        step: data.step ?? prev?.step ?? 0,
        totalSteps: data.totalSteps ?? prev?.totalSteps ?? null,
        eta: data.eta ?? prev?.eta ?? null,
        currentImage: data.currentImage ?? prev?.currentImage ?? null,
      }));
    };
    const onCompleted = (data) => {
      if (!jobIdRef.current) {
        orphanTerminals.note(data.generationId, { handler: 'onCompleted', data });
        return;
      }
      if (data.generationId !== jobIdRef.current) return;
      // The optimistic preview already shows this render; the durable attach
      // onto the analysis snapshot is filed server-side by writersRoomSceneImageHook
      // off the same job's `writersRoom` tag (#1363), so no client round-trip here.
      setGenerated((prev) => prev ? { ...prev, path: data.path || prev.path } : prev);
      setGenStatus('done');
      setProgress(null);
      previousImageRef.current = null;
      jobIdRef.current = null;
    };
    const onFailed = (data) => {
      if (!jobIdRef.current) {
        orphanTerminals.note(data.generationId, { handler: 'onFailed', data });
        return;
      }
      if (data.generationId !== jobIdRef.current) return;
      setError(data.error || data.message || 'Generation failed');
      setGenStatus('error');
      setProgress(null);
      restorePreviousImage();
      jobIdRef.current = null;
    };
    const onCanceled = (data) => {
      if (!jobIdRef.current) {
        orphanTerminals.note(data.generationId, { handler: 'onCanceled', data });
        return;
      }
      if (data.generationId !== jobIdRef.current) return;
      previousImageRef.current = null;
      jobIdRef.current = null;
      setProgress(null);
      setError(null);
      setGenerated(initialImage
        ? { path: `/data/images/${initialImage.filename}`, jobId: initialImage.jobId, prompt: initialImage.prompt }
        : null);
      setGenStatus(initialImage ? 'done' : 'idle');
    };
    terminalHandlersRef.current = { onCompleted, onFailed, onCanceled };
    const stopGenStarted = subscribeSocketEvent('image-gen:started', onStarted);
    const stopGenProgress = subscribeSocketEvent('image-gen:progress', onProgress);
    const stopGenCompleted = subscribeSocketEvent('image-gen:completed', onCompleted);
    const stopGenFailed = subscribeSocketEvent('image-gen:failed', onFailed);
    const stopGenCanceled = subscribeSocketEvent('image-gen:canceled', onCanceled);
    return () => {
      stopGenStarted();
      stopGenProgress();
      stopGenCompleted();
      stopGenFailed();
      stopGenCanceled();
    };
  }, [workId, analysisId, scene.id, initialImage, orphanTerminals]);

  // A terminal event emitted while the socket was down is never replayed, so a
  // reconnect re-reads the pending job and runs the same handler the event would
  // have (#15167). The durable attach was filed server-side; the missed
  // `writers-room:scene-image` event is replaced by re-reading the snapshot.
  useMediaJobReconnectSettle(
    () => (jobIdRef.current ? [jobIdRef.current] : []),
    (jobId, job) => {
      const handlers = terminalHandlersRef.current;
      if (!handlers) return;
      const data = { generationId: jobId, path: job.result?.path, error: job.error };
      if (job.status === 'completed') {
        handlers.onCompleted(data);
        if (!onSceneImageAttached || !workId || !analysisId) return;
        getWritersRoomAnalysis(workId, analysisId, { silent: true })
          .then((analysis) => { if (analysis) onSceneImageAttached(analysis); })
          .catch((err) => { console.warn(`⚠️ scene image refresh failed: ${err.message}`); });
      } else if (job.status === 'failed') {
        handlers.onFailed(data);
      } else {
        handlers.onCanceled(data);
      }
    },
  );

  const generate = async () => {
    if (genStatus === 'running') return;
    if (!scene.visualPrompt?.trim()) {
      toast('No visual prompt for this scene', { icon: '⚠️' });
      return;
    }
    setGenStatus('running');
    setError(null);
    setProgress(null);
    // A picture already on the card stays until the render settles; only an
    // empty card is reset to null.
    previousImageRef.current = generated?.path ? generated : null;
    if (!previousImageRef.current) setGenerated(null);
    const { prompt, additions } = buildScenePromptParts(workTitle, scene, matchedCharacters, imageStyle?.prompt || '', matchedPlace);
    const res = await generateImage(buildSceneRenderPayload({
      prompt,
      promptAdditions: additions,
      negativePrompt: imageStyle?.negativePrompt || '',
      imageCfg,
      writersRoom: workId && analysisId && scene.id
        ? { workId, analysisId, sceneId: scene.id }
        : null,
    }), { silent: true }).catch((err) => {
      setError(err.message);
      setGenStatus('error');
      restorePreviousImage();
      return null;
    });
    if (!res) return;
    jobIdRef.current = res.jobId || res.generationId || null;
    if (jobIdRef.current && onRenderStart) {
      // The script-shaper output doesn't include a `number` field; the
      // canonical 1-based index is passed from StoryboardPanel as
      // sceneNumber. Fall back to scene.number for any external caller
      // that does set it, then to a generic label.
      const num = scene.number ?? sceneNumber;
      const numLabel = Number.isFinite(num) ? `S${String(num).padStart(2, '0')}` : '';
      const sceneLabel = `${numLabel} ${scene.heading || ''}`.trim()
        || scene.heading
        || 'Scene';
      onRenderStart({
        jobId: jobIdRef.current,
        sceneId: scene.id,
        sceneLabel,
      });
    }
    setGenerated({ path: res.path, jobId: res.jobId, prompt });
    if (res.status !== 'queued' && res.status !== 'running') {
      previousImageRef.current = null;
      setGenStatus('done');
    }
    const early = jobIdRef.current && orphanTerminals.take(jobIdRef.current);
    if (early) terminalHandlersRef.current?.[early.handler](early.data);
  };

  // Drops jobIdRef so late socket events for the cancelled job are ignored,
  // and rolls state back to idle (or to the prior image if there was one).
  // Server-side cancellation is issued in bulk by the parent.
  const cancelLocal = () => {
    previousImageRef.current = null;
    jobIdRef.current = null;
    setProgress(null);
    setError(null);
    setGenerated(initialImage
      ? { path: `/data/images/${initialImage.filename}`, jobId: initialImage.jobId, prompt: initialImage.prompt }
      : null);
    setGenStatus(initialImage ? 'done' : 'idle');
  };

  // canGenerate() returns false for cards that already have an image, are
  // mid-render, or lack a visualPrompt — the parent uses it to skip
  // ineligible scenes silently when batch-queueing renders after Adapt.
  useImperativeHandle(ref, () => ({
    generate,
    cancel: cancelLocal,
    canGenerate: () => genStatus === 'idle' && !!scene.visualPrompt?.trim(),
    isRunning: () => genStatus === 'running',
  }), [genStatus, scene.visualPrompt, initialImage?.filename]);

  const progressPct = progress?.progress != null ? Math.round(progress.progress * 100) : null;
  const view = progress?.currentImage ? 'live'
    : genStatus === 'done' && generated?.path ? 'final'
    : genStatus === 'running' ? 'spinner'
    : genStatus === 'error' ? 'error'
    : 'placeholder';

  const cardBorder = isActive
    ? 'border-port-accent ring-2 ring-port-accent/20 shadow-[0_0_0_3px_rgba(59,130,246,0.08)]'
    : light ? 'border-gray-300' : 'border-port-border';
  const cardBg = isActive
    ? (light ? 'bg-port-accent/10 text-gray-900' : 'bg-port-accent/[0.06]')
    : (light ? 'bg-[var(--wr-reading-paper)] text-gray-900' : 'bg-port-card/40');

  // hotRef shape: {kind, refId} or null. Char hot state rings the matching
  // name chip; place hot state rings the slugline. Object hot state has no
  // SceneCard surface today (no per-scene object chip) — it only highlights
  // the matching ObjectsBible row in the sidebar; if a scene-card object
  // affordance is added later, plumb a hotObjectId here.
  const hotCharId = hotRef?.kind === 'char' ? hotRef.refId : null;
  const hotPlaceId = hotRef?.kind === 'place' ? hotRef.refId : null;

  return (
    <div
      data-scene-id={scene.id}
      onMouseEnter={onHoverEnter || undefined}
      onMouseLeave={onHoverLeave || undefined}
      className={`border rounded-lg p-2 space-y-1.5 transition-colors ${cardBorder} ${cardBg}`}
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={onJumpToProse}
          disabled={!onJumpToProse}
          className="flex-1 min-w-0 text-left disabled:cursor-default"
          title={onJumpToProse ? 'Jump to this scene in the prose' : undefined}
        >
          <div className={`font-semibold truncate text-[12px] ${light ? 'text-gray-900' : 'text-white'}`}>
            {scene.heading}
          </div>
          {scene.slugline && (
            <div
              className={`text-[10px] uppercase tracking-wide truncate transition-all ${
                hotPlaceId && matchedPlace?.id === hotPlaceId
                  ? 'text-white bg-port-accent/30 ring-1 ring-port-accent rounded px-1 -mx-1'
                  : 'text-port-accent'
              }`}
            >
              {scene.slugline}
            </div>
          )}
        </button>
        <button
          onClick={generate}
          disabled={genStatus === 'running'}
          className="flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-[10px] pointer-coarse:min-h-11 text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
          title="Queue an image render using this scene's visual prompt"
        >
          {genStatus === 'running' ? <Loader2 size={10} className="animate-spin" /> : <ImageIcon size={10} />}
          {genStatus === 'running' ? '…' : genStatus === 'done' ? '↻' : 'Image'}
        </button>
        {onDebug && (
          <div className="relative" ref={debugMenuRef}>
            <button
              onClick={() => setShowDebugMenu((v) => !v)}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center -my-1 text-gray-500 hover:text-white"
              aria-label="Debug this scene"
              title="Debug this scene"
            >
              <MoreHorizontal size={14} />
            </button>
            {showDebugMenu && (
              <div className="absolute right-0 top-full mt-1 z-30 w-48 rounded-md border border-port-border bg-port-card shadow-lg py-1 text-[11px]">
                <DebugMenuItem icon={Sparkles} label="Why this image?" onClick={() => { setShowDebugMenu(false); onDebug({ kind: 'why-image', scene }); }} />
                <DebugMenuItem icon={Users} label="Check characters" onClick={() => { setShowDebugMenu(false); onDebug({ kind: 'check-characters', scene }); }} />
                <DebugMenuItem icon={FileSignature} label="Editorial pass" onClick={() => { setShowDebugMenu(false); onDebug({ kind: 'editorial', scene }); }} />
                <DebugMenuItem icon={Crosshair} label="Jump to prose" onClick={() => { setShowDebugMenu(false); onJumpToProse?.(); }} />
              </div>
            )}
          </div>
        )}
      </div>

      <div
        style={{ aspectRatio: `${imageCfg.width} / ${imageCfg.height}` }}
        className="w-full bg-port-bg/60 border border-port-border rounded-lg overflow-hidden flex items-center justify-center relative">
        {view === 'live' && (
          <img
            src={`data:image/png;base64,${progress.currentImage}`}
            alt="Diffusing…"
            decoding="async"
            className="w-full h-full object-contain"
          />
        )}
        {(view === 'final' || (view === 'error' && generated?.path)) && (
          <a href={generated.path} target="_blank" rel="noreferrer" className="block w-full h-full">
            <img
              src={generated.path}
              alt={scene.heading}
              loading="lazy"
              className="w-full h-full object-contain"
              onError={(e) => { e.currentTarget.style.display = 'none'; }}
            />
          </a>
        )}
        {view === 'spinner' && (
          <div role="status" className="text-gray-500 text-[11px] flex flex-col items-center gap-2 px-3 text-center">
            <Loader2 size={20} aria-hidden="true" className="animate-spin text-port-accent" />
            <span className="font-medium text-gray-300">
              {progress?.step != null && progress?.totalSteps
                ? `Step ${progress.step}/${progress.totalSteps}`
                : 'Queued…'}
            </span>
            {progress?.eta != null && (
              <span className="text-[10px] text-gray-500">~{Math.max(0, Math.round(progress.eta))}s</span>
            )}
          </div>
        )}
        {view === 'error' && (
          generated?.path ? (
            <div role="alert" className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-port-bg/90 px-2 py-1.5 text-port-error text-[11px]">
              <span className="flex-1 min-w-0 break-words">{error || 'Generation failed'}</span>
              <button
                type="button"
                onClick={() => generate()}
                className="shrink-0 px-2 py-0.5 bg-port-bg border border-port-border rounded text-gray-300 hover:border-port-accent hover:text-white"
              >
                Retry
              </button>
            </div>
          ) : (
            <div role="alert" className="text-port-error text-[11px] px-3 text-center break-words">
              {error || 'Generation failed'}
            </div>
          )
        )}
        {view === 'placeholder' && (
          <div className="text-gray-500 text-[10px] flex flex-col items-center gap-1 px-3 text-center">
            <ImageIcon size={18} className="opacity-40" />
            <span>No image yet — click Image</span>
          </div>
        )}

        {genStatus === 'running' && progressPct != null && (
          <ProgressBar
            percent={progressPct}
            label="Scene image generation progress"
            track="borderMuted"
            className="absolute bottom-0 left-0 right-0"
          />
        )}
      </div>

      {scene.summary && (
        <div className={`text-[11px] ${light ? 'text-gray-700' : 'text-gray-400'}`}>{scene.summary}</div>
      )}

      {scene.characters?.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {scene.characters.map((c, i) => {
            const matchedProfile = chipProfileByKey.get(normCharKey(c)) || null;
            const isMatched = !!matchedProfile;
            const isHot = isMatched && hotCharId && matchedProfile.id === hotCharId;
            return (
              <span
                key={i}
                title={isMatched ? 'Profile linked' : 'No matching profile'}
                className={`px-1.5 py-0.5 border rounded text-[9px] uppercase tracking-wider transition-all ${
                  isHot
                    ? 'border-port-accent text-white bg-port-accent/30 ring-1 ring-port-accent'
                    : isMatched
                      ? 'border-port-accent text-port-accent bg-port-accent/10'
                      : light ? 'bg-white border-gray-300 text-gray-700' : 'bg-port-bg border-port-border'
                }`}>
                {c}
              </span>
            );
          })}
        </div>
      )}

      {scene.visualPrompt && (
        <details className="text-[10px] text-gray-500">
          <summary className="cursor-pointer hover:text-white">Visual prompt</summary>
          <div className="mt-1 italic">{scene.visualPrompt}</div>
        </details>
      )}
    </div>
  );
});

export default SceneCard;

function DebugMenuItem({ icon: Icon, label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-gray-300 hover:bg-port-bg hover:text-white"
    >
      <Icon size={11} className="text-gray-500" /> {label}
    </button>
  );
}
