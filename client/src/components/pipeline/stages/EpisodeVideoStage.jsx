import { useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Film, ExternalLink, Loader2, Sparkles, AlertCircle, CheckCircle2 } from '../../icons';
import toast from '../../ui/Toast';
import Banner from '../../ui/Banner';
import ProgressBar from '../../ui/ProgressBar';
import { generatePipelineVisualImage } from '../../../services/apiPipeline.js';
import { listVideoModels } from '../../../services/apiImageVideo.js';
import { getCreativeDirectorProject } from '../../../services/apiCreativeDirector';
import { getSceneStatusBadge, PROJECT_STATUS_LABEL } from '../../creative-director/sceneStatus';
import ScenePreview from '../../creative-director/ScenePreview';
import ModelSelect from '../../ModelSelect';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc';
import useListResource from '../../../hooks/useListResource';
import ListLoadError from '../../ui/ListLoadError';
import { sceneShotWarnings } from '../../../lib/shotContinuity';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const fetchVideoModels = () => listVideoModels({ silent: true });

const PROJECT_EVENTS = ['creative-director:project:changed'];

const isTerminalProjectStatus = (s) => s === 'complete' || s === 'failed';

// Extra labels EpisodeVideoStage uses beyond the shared scene-status map —
// these are CD project statuses specific to the long-form pipeline (planning,
// stitching, paused). Fall through to PROJECT_STATUS_LABEL for the shared ones.
const STATUS_LABEL = {
  ...PROJECT_STATUS_LABEL,
  planning: 'Planning',
  stitching: 'Stitching final cut',
  paused: 'Paused',
};

// Shared inline render-settings controls — aspect ratio, quality, and (when
// the video-model list loaded) the video model. Rendered identically in the
// initial-start and restart-confirm toolbars so the two paths can't drift.
const SELECT_CLS = 'bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-300';
function RenderControls({ aspectRatio, setAspectRatio, quality, setQuality, modelId, setModelId, videoModels, modelsError, onRetryModels, disabled }) {
  return (
    <>
      <select
        value={aspectRatio}
        onChange={(e) => setAspectRatio(e.target.value)}
        disabled={disabled}
        aria-label="Aspect ratio"
        title="Aspect ratio for the rendered scenes"
        className={SELECT_CLS}
      >
        <option value="16:9">16:9</option>
        <option value="9:16">9:16</option>
        <option value="1:1">1:1</option>
      </select>
      <select
        value={quality}
        onChange={(e) => setQuality(e.target.value)}
        disabled={disabled}
        aria-label="Render quality"
        title="Render quality — higher = slower + more GPU time"
        className={SELECT_CLS}
      >
        <option value="draft">draft</option>
        <option value="standard">standard</option>
        <option value="high">high</option>
      </select>
      {videoModels.length > 0 && (
        <ModelSelect
          models={videoModels}
          value={modelId}
          onChange={(e) => setModelId(e.target.value)}
          getLabel={(m) => m.name || m.id}
          disabled={disabled}
          emptyOption="Default model"
          ariaLabel="Video model"
          title="Video model used to render each scene (Default follows the server setting)"
          className={`${SELECT_CLS} max-w-[180px]`}
        />
      )}
      {modelsError && <ListLoadError what="video models" error={modelsError} onRetry={onRetryModels} />}
    </>
  );
}

export default function EpisodeVideoStage({ issue, onStageUpdate }) {
  const stage = issue.stages?.episodeVideo || {};
  const cdProjectId = stage.cdProjectId || null;
  const storyboardScenes = issue.stages?.storyboards?.scenes || [];
  const usableScenes = storyboardScenes.filter((s) => (s?.description || '').trim().length > 0);

  // Pre-render continuity gate (#1468): the same deterministic shot-continuity
  // hazards (180°-rule axis jumps, shot-type monotony) the server
  // `visual.shot-continuity` editorial check surfaces, aggregated across every
  // scene's shot list so the user is warned before spending episode-render time.
  // Soft gate — the warning surfaces below the Generate button (which stays
  // enabled); the fix lives in the Storyboards stage's shot-grammar editor.
  const continuityWarnings = useMemo(
    () => storyboardScenes.flatMap((scene, i) => {
      const sceneName = (scene?.slugline || scene?.heading || `Scene ${i + 1}`).trim() || `Scene ${i + 1}`;
      return sceneShotWarnings(scene).map((w) => ({ ...w, scene: sceneName }));
    }),
    [storyboardScenes],
  );

  const [confirmRestart, setConfirmRestart] = useState(false);
  const restartRef = useSwapFocus(confirmRestart);
  // Initialize from the persisted stage values so a page reload (or a fresh
  // tab) doesn't lose the user's previous picks. Falls through to defaults
  // for an unstarted episodeVideo stage.
  const [aspectRatio, setAspectRatio] = useState(stage.aspectRatio || '16:9');
  const [quality, setQuality] = useState(stage.quality || 'standard');
  // '' = use the server/settings default video model. A persisted concrete id
  // (set after a render starts) restores the user's prior choice on reload.
  const [modelId, setModelId] = useState(stage.modelId || '');

  // Secondary control: on a failed read the picker is replaced by an inline
  // error with Retry; rendering still works against the server default model.
  const { items: videoModels, state: modelsState, error: modelsError, retry: retryModels } = useListResource(fetchVideoModels);

  const { data: rawCdProject } = useSocketResource(
    () => cdProjectId ? getCreativeDirectorProject(cdProjectId, { slim: true }) : null,
    {
      events: PROJECT_EVENTS,
      resourceKey: cdProjectId,
      matchesEvent: event => !!cdProjectId && event?.id === cdProjectId,
    },
  );
  const cdProject = rawCdProject?.id === cdProjectId ? rawCdProject : null;

  const [runSubmit, submitting] = useAsyncAction(
    async ({ force }) => {
      const payload = { aspectRatio, quality };
      // Omit modelId on the "Default model" sentinel so the server resolves
      // its own default (videoGen.defaultModelId → registry default).
      if (modelId) payload.modelId = modelId;
      if (force) payload.force = true;
      return generatePipelineVisualImage(issue.id, 'episodeVideo', payload, { silent: true }).catch((err) => {
        // Re-throw with a force-aware fallback so useAsyncAction's toaster
        // surfaces the right verb (start vs restart) if the server didn't
        // include a message.
        throw new Error(err.message || (force ? 'Failed to restart episode render' : 'Failed to start episode render'));
      });
    },
  );

  const submit = async ({ force }) => {
    if (!force && !usableScenes.length) {
      toast.error('Add storyboard scenes with descriptions first');
      return;
    }
    setConfirmRestart(false);
    const result = await runSubmit({ force });
    if (!result) return;
    if (force) {
      // The prior project view clears automatically because the cdProjectId
      // filter on `rawCdProject` drops the stale snapshot once onStageUpdate
      // swaps to the new id. A failed restart leaves the previous project
      // visible because cdProjectId is unchanged in that path.
      toast.success(`Restarted: ${result.cdProjectId?.slice(0, 8) ?? '?'}`);
    } else if (result.reused) {
      toast.success(`Reusing in-flight CD project ${result.cdProjectId?.slice(0, 8) ?? '?'}`);
    } else {
      toast.success(`Queued ${result.scenes} scene${result.scenes === 1 ? '' : 's'}`);
    }
    onStageUpdate?.('episodeVideo', {
      ...stage,
      status: 'generating',
      cdProjectId: result.cdProjectId,
      // Mirror the server's persisted render settings on the client-side
      // issue model so a same-session navigate-away-and-back doesn't reset
      // the restart pickers to defaults before a full refetch lands. modelId
      // mirrors the request value ('' when the user left it on Default);
      // a full refetch later replaces it with the server-resolved concrete id.
      aspectRatio,
      quality,
      modelId: modelId || null,
    });
  };

  const sortedScenes = useMemo(
    () => [...(cdProject?.treatment?.scenes || [])].sort((a, b) => a.order - b.order),
    [cdProject?.treatment?.scenes],
  );
  const accepted = sortedScenes.filter((s) => s.status === 'accepted').length;
  const total = sortedScenes.length;
  const finalVideoId = cdProject?.finalVideoId || null;
  // A CD final is a video-history id, NOT a filename stem — the timeline
  // renderer that stitches it mints `timeline-<project>-<ts>.mp4` beside a
  // randomUUID() id, so ScenePreview's `<jobId>.mp4` reconstruction 404s here
  // (under a poster that loads fine, since thumbnails ARE `<jobId>.jpg`).
  // Resolve through the stored filename like the CD surfaces do (#2702).
  const { src: finalVideoSrc, retry: retryFinalVideo } = useVideoFileSrc(finalVideoId, {
    enabled: Boolean(finalVideoId),
  });
  const isComplete = cdProject?.status === 'complete' && finalVideoId;
  const isFailed = cdProject?.status === 'failed';
  const generating = cdProject && !isTerminalProjectStatus(cdProject.status);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <Film className="w-5 h-5 text-port-accent" />
          <div>
            <h2 className="text-lg font-semibold text-white">Episode Video</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Renders each storyboard scene as a video clip, then stitches them into a final episode.
            </p>
          </div>
        </div>
        {!cdProjectId ? (
          <div className="flex items-center gap-2 flex-wrap">
            <RenderControls
              aspectRatio={aspectRatio} setAspectRatio={setAspectRatio}
              quality={quality} setQuality={setQuality}
              modelId={modelId} setModelId={setModelId}
              videoModels={videoModels} modelsError={modelsState === 'error' ? modelsError : null} onRetryModels={retryModels}
              disabled={submitting}
            />
            <button
              type="button"
              onClick={() => submit({ force: false })}
              disabled={submitting || !usableScenes.length}
              className="port-btn port-btn-primary gap-2"
              title={!usableScenes.length ? 'Add storyboard scenes with descriptions first' : ''}
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              Generate Episode ({usableScenes.length} scene{usableScenes.length === 1 ? '' : 's'})
            </button>
          </div>
        ) : confirmRestart ? (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-port-warning">Start a new CD project?</span>
            <RenderControls
              aspectRatio={aspectRatio} setAspectRatio={setAspectRatio}
              quality={quality} setQuality={setQuality}
              modelId={modelId} setModelId={setModelId}
              videoModels={videoModels} modelsError={modelsState === 'error' ? modelsError : null} onRetryModels={retryModels}
              disabled={submitting}
            />
            <button
              type="button"
              onClick={() => submit({ force: true })}
              disabled={submitting}
              className="px-2 py-1 rounded bg-port-error text-white text-xs disabled:opacity-50"
            >
              {submitting ? <Loader2 size={12} className="animate-spin" /> : 'Yes, restart'}
            </button>
            <button
              ref={restartRef}
              type="button"
              onClick={() => setConfirmRestart(false)}
              className="px-2 py-1 rounded bg-port-card border border-port-border text-white text-xs"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            ref={restartRef}
            type="button"
            onClick={() => setConfirmRestart(true)}
            disabled={submitting}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-card border border-port-border text-white text-sm hover:border-port-accent/50 disabled:opacity-50"
          >
            <Sparkles size={14} />
            Restart
          </button>
        )}
      </div>

      {!cdProjectId ? (
        <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-2">
          {usableScenes.length === 0 ? (
            <p className="text-sm text-gray-400 flex items-center gap-2">
              <AlertCircle size={14} className="text-port-warning" />
              No storyboard scenes with descriptions yet. Fill in the Storyboards stage first.
            </p>
          ) : (
            <p className="text-sm text-gray-300">
              Ready to render {usableScenes.length} scene{usableScenes.length === 1 ? '' : 's'}. Each one becomes a short video clip; the first is text-to-video and every subsequent scene chains from the prior scene's last frame for visual continuity. Audio is disabled and scenes are auto-accepted (no LLM evaluator round-trip).
            </p>
          )}
          {continuityWarnings.length > 0 ? (
            <ul className="rounded border border-port-warning/30 bg-port-warning/5 px-2.5 py-1.5 space-y-0.5">
              <li className="text-[11px] text-gray-400">
                Shot-continuity check flagged {continuityWarnings.length} issue{continuityWarnings.length === 1 ? '' : 's'} — fix in the Storyboards stage before rendering to avoid wasted render time:
              </li>
              {continuityWarnings.map((w, i) => (
                <li key={i} className="text-[11px] text-port-warning">
                  ⚠ {w.scene}: {w.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <div className="p-4 bg-port-card border border-port-border rounded-lg space-y-3">
          <div className="flex items-center justify-between text-sm">
            <div className="flex items-center gap-2">
              <span role="status" className="flex items-center gap-2 text-white">
                {isComplete ? (
                  <CheckCircle2 size={16} aria-hidden="true" className="text-port-success" />
                ) : isFailed ? (
                  <AlertCircle size={16} aria-hidden="true" className="text-port-error" />
                ) : (
                  <Loader2 size={16} aria-hidden="true" className={generating ? 'animate-spin text-port-accent' : 'text-gray-500'} />
                )}
                {STATUS_LABEL[cdProject?.status || 'draft'] || cdProject?.status || 'Preparing'}
              </span>
              {total > 0 && (
                <span className="text-xs text-gray-500">— {accepted}/{total} scenes</span>
              )}
            </div>
            <Link
              to={`/creative-director/${cdProjectId}`}
              className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline"
            >
              Open in Creative Director <ExternalLink size={11} />
            </Link>
          </div>

          {/* A complete cut can still carry a reason: it was saved without its audio. */}
          {(isFailed || isComplete) && cdProject?.failureReason && (
            <Banner tone={isFailed ? 'error' : 'warning'} size="sm">{cdProject.failureReason}</Banner>
          )}

          {total > 0 && (
            <div className="space-y-1">
              <ProgressBar
                percent={(accepted / total) * 100}
                label={`Scenes accepted: ${accepted} of ${total}`}
                duration={150}
              />
              <ul className="flex flex-wrap gap-1.5 pt-1">
                {sortedScenes.map((s) => {
                  const badge = getSceneStatusBadge(s.status);
                  return (
                    <li
                      key={s.sceneId}
                      className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${badge.cls}`}
                      title={s.intent || s.sceneId}
                    >
                      #{s.order + 1} {badge.text}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {isComplete && finalVideoId && (
            <div className="space-y-2 pt-1">
              <ScenePreview jobId={finalVideoId} src={finalVideoSrc} onRetry={retryFinalVideo} label="Final episode video" />
              <div className="text-xs text-gray-500">
                <span className="font-mono">final {finalVideoId.slice(0, 8)}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
