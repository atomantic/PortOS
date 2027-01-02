import ProgressBar from '../ui/ProgressBar.jsx';
import Pill from '../ui/Pill';
import { jobStatusTone } from '../../lib/jobStatusTone.js';
import { useState, useEffect, useId } from 'react';
import { Link } from '../../lib/router/index.js';
import { Image as ImageIcon, Film, Cpu, X, Trash2, RotateCw, Zap, Pencil, ChevronsUp, ChevronDown, ChevronRight } from '../icons';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import { isCloudCliMode, IMAGE_GEN_MODE, CODEX_IMAGEGEN_DEFAULT_EFFORT, modeLabel, isCloudVideoMode } from '../../lib/imageGenBackends';
import { mediaJobLane } from '../../lib/imageGenModes';
import { filmShotPath } from '../../lib/filmFiling.js';
import { ANTIGRAVITY_CONFIGURED_DEFAULT } from '../../lib/providers/providerModels';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useMounted from '../../hooks/useMounted';
import useSingleFlight from '../../hooks/useSingleFlight';
import { formatTimeOfDaySeconds } from '../../lib/formatters';
import { assetDownloadUrl } from '../../lib/standaloneDownload.js';
import {
  getVideoHistoryItem,
  getTopazJobStatus,
  cancelTopazRemoteJob,
  recoverTopazJob,
} from '../../services/apiImageVideo.js';
import ContinuationDetails from '../videoGen/ContinuationDetails';
import EditRetryForm from './EditRetryForm';
import VideoRetryForm from './VideoRetryForm';
import { codexEffortOf } from './retryOverrides';

// One-line training summary in place of the (absent) prompt: who's training,
// the LoRA rank, and the step budget.
function trainingSummary(params) {
  if (!params) return 'training';
  const who = (params.characterName || '').trim();
  const bits = [
    who ? `Training "${who}"` : 'Training',
    Number.isFinite(params.rank) ? `rank ${params.rank}` : null,
    Number.isFinite(params.steps) ? `${params.steps} steps` : null,
  ].filter(Boolean);
  return bits.join(' · ');
}

// The queue API already projects the complete conditioning text, including the
// effective prompt for routed jobs. Keep it read-only and distinct from retryPrompt.
function JobPromptDetails({ params }) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const prompt = typeof params?.prompt === 'string' ? params.prompt : '';
  const negative = typeof params?.negativePrompt === 'string' ? params.negativePrompt : '';
  const segments = Array.isArray(params?.chunkPrompts) ? params.chunkPrompts : [];
  const blocks = [
    ...(prompt ? [{ label: 'Prompt', text: prompt }] : []),
    ...(negative ? [{ label: 'Negative prompt', text: negative }] : []),
    ...segments.flatMap((text, index) => typeof text === 'string' && text.trim()
      ? [{ label: `Segment ${index + 1} prompt`, text }] : []),
  ];
  if (!blocks.length) return null;
  return (
    <div className="mt-1 min-w-0 text-xs">
      <button type="button" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} onClick={() => setExpanded(open => !open)}
        className="inline-flex min-h-6 items-center gap-1 rounded py-0.5 text-port-accent hover:underline pointer-coarse:min-h-11">
        {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        {expanded ? 'Hide full job prompt' : 'Show full job prompt'}
      </button>
      {expanded && <div id={panelId} className="mt-1 space-y-2 rounded border border-port-border bg-port-card p-2">
        {blocks.map(({ label, text }) => (
          <div key={label}>
            <div className="mb-1 font-medium text-port-text-muted">{label}</div>
            <pre className="select-text whitespace-pre-wrap wrap-anywhere text-port-text font-sans">{text}</pre>
          </div>
        ))}
      </div>}
    </div>
  );
}

const KIND_ICON = { video: Film, image: ImageIcon, training: Cpu };

// Creative Director scene renders use the same durable media queue as manual
// Video Gen renders, but carry an owner tag so the orchestrator can reconcile
// completion. Keep that ownership visible in the shared queue: otherwise an
// agent-enqueued render looks like an unrelated anonymous video job (or, when
// the prompt is absent on a malformed projection, like no useful row at all).
const isCreativeDirectorJob = (job) => typeof job?.owner === 'string'
  && (job.owner.startsWith('cd:') || job.owner.startsWith('creative-director:'));

// Where a tagged job belongs (server-projected `origin`, ids only), one row per app:
// the label and the page that shows it. An untagged job renders as before.
const e = encodeURIComponent;
const ORIGIN_LINKS = {
  'music-video': {
    label: (origin) => {
      if (origin.castKey && !origin.sceneId) return `Cast & Sets · ${origin.castKey}`;
      if (!origin.sceneId) return 'Music video';
      return [origin.shotNumber ? `Shot ${origin.shotNumber}` : 'Shot', origin.slot === 'end' ? 'end frame' : null].filter(Boolean).join(' · ');
    },
    href: (origin) => {
      const base = `/music-video/${e(origin.projectId)}`;
      if (origin.castKey && !origin.sceneId) return `${base}/cast-sets`;
      return `${base}/produce${origin.sceneId ? `#scene-${e(origin.sceneId)}` : ''}`;
    },
  },
  film: {
    label: (origin) => `Film · Shot ${origin.shotId}`,
    href: (origin) => filmShotPath(origin),
  },
  storyboard: {
    label: () => 'Storyboard panel',
    href: (origin) => `/storyboards/${e(origin.storyboardId)}/panel/${e(origin.panelId)}`,
  },
  'mood-board': {
    label: () => 'Mood board note',
    href: (origin) => `/mood-boards/${e(origin.boardId)}`,
  },
};
const originLabel = (origin) => ORIGIN_LINKS[origin?.app]?.label(origin) ?? null;
const originHref = (origin) => ORIGIN_LINKS[origin.app].href(origin);

const ownerLabel = (job) => isCreativeDirectorJob(job) ? 'Creative Director' : job?.owner;

// Compact "engine / model" badge so a failed row tells the user *what* failed,
// not just that it failed. Codex jobs carry `params.model`; local image/video
// jobs carry `params.modelId`; historical training jobs carry a runtime + character. A
// federated job is badged `remote` off the server-projected `job.renderer`.
// Trims long HF repo paths to the tail segment.
function modelLabel(params, renderer) {
  if (!params) return null;
  if (params.runtime || params.runId) {
    // Training job — surface the engine + who's being trained, not a prompt.
    const who = (params.characterName || '').trim();
    return `${params.runtime || 'training'}${who ? ` / ${who}` : ''}`;
  }
  if (params.mode === IMAGE_GEN_MODE.CODEX) {
    const m = (params.model || '').trim();
    // Resolve the effective effort. `codexEffortOf` mirrors codex.js's own guard
    // (`typeof === 'string' && trim`) so a non-string effort from hand-edited
    // media-jobs.json can't throw on `.trim()`; an absent/blank value resolves to
    // the shipped default the server actually rendered at.
    const eff = codexEffortOf(params.effort) || CODEX_IMAGEGEN_DEFAULT_EFFORT;
    const base = m ? `codex / ${m}` : 'codex';
    return `${base} · ${eff}`;
  }
  if (params.mode === IMAGE_GEN_MODE.GROK) {
    // No model/effort knobs — grok's image tools run on xAI's fixed backend;
    // the aspect ratio is the only distinguishing render param.
    const ratio = (typeof params.aspectRatio === 'string' ? params.aspectRatio.trim() : '');
    return ratio ? `grok · ${ratio}` : 'grok';
  }
  if (params.mode === IMAGE_GEN_MODE.AGY) {
    const model = (typeof params.model === 'string' ? params.model.trim() : '');
    return model && model !== ANTIGRAVITY_CONFIGURED_DEFAULT
      ? `agy / ${model}`
      : 'agy / configured default';
  }
  if (params.mode === IMAGE_GEN_MODE.EXTERNAL) return modeLabel(params.mode);
  if (renderer !== 'remote' && isCloudVideoMode(params.mode)) {
    // fal.ai / Reactor renders happen in the provider's cloud on a model id the
    // provider owns, so the row must name the provider rather than fall through
    // to the local-engine badge below (grok video is caught by the mode branch
    // above, which adds its aspect ratio).
    // Video jobs carry `modelId`; a fal.ai IMAGE job (same 'fal' literal)
    // carries its catalog id in `model`.
    const cloudModel = (params.modelId || params.model || '').trim();
    const provider = modeLabel(params.mode);
    return cloudModel ? `${provider} / ${cloudModel}` : provider;
  }
  const id = (params.modelId || '').trim();
  // A federated render ran on a peer, so it must not wear the local badge. The
  // server projects `job.renderer` (and rebuilds `modelId` off the wire request)
  // for exactly this — the raw job nulls both to fail closed on a downgrade.
  const where = renderer === 'remote' ? 'remote' : 'local';
  if (!id) return where;
  const tail = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
  return `${where} / ${tail}`;
}

function RunningJobProgress({ job, snapshotRequestedAt }) {
  const { id, startedAt } = job;
  const [frame, setFrame] = useState(null);
  useEffect(() => {
    const onProgress = (update) => {
      if (update.id === id && update.startedAt === startedAt) {
        setFrame({ ...update, receivedAt: performance.now() });
      }
    };
    const stopJobsProgress = subscribeSocketEvent('media-jobs:progress', onProgress);
    return () => stopJobsProgress();
  }, [id, startedAt]);

  // A frame received during a snapshot request may be newer than that response.
  const latest = frame?.id === id && frame.startedAt === startedAt && frame.receivedAt >= snapshotRequestedAt ? frame : job;
  const progressPct = Number.isFinite(latest.progress)
    ? Math.max(0, Math.min(100, Math.round(latest.progress * 100)))
    : 0;
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs text-port-text-muted">
        <span className="truncate" title={latest.statusMsg || undefined}>{latest.statusMsg || 'Running'}</span>
        <span className="font-mono shrink-0">{progressPct}%</span>
      </div>
      <ProgressBar
        percent={progressPct}
        label={job.kind === "training" ? "Training progress" : "Render progress"}
        valueText={`${progressPct}%`}
        track="border"
      />
    </div>
  );
}

// Topaz upscale rows carry remote-provider state (status checks, cancellation,
// recovery, and original-vs-result comparison) that no other job kind has, so
// it lives in its own component instead of widening JobRow's state.
function TopazJobSection({ job, canCancel }) {
  const [topazStatus, setTopazStatus] = useState(null);
  const [checkingTopaz, setCheckingTopaz] = useState(false);
  const [topazSource, setTopazSource] = useState(null);
  const mounted = useMounted();
  useEffect(() => {
    if (job.status !== 'completed' || !job.result?.upscaledFrom) return undefined;
    let current = true;
    getVideoHistoryItem(job.result.upscaledFrom, { silent: true })
      .then(item => { if (current) setTopazSource(item); })
      .catch(() => { if (current) setTopazSource(null); });
    return () => { current = false; };
  }, [job.status, job.result?.upscaledFrom]);
  const inspectTopaz = useSingleFlight(async (request, describeResult, fallbackError) => {
    if (!mounted.current) return;
    setCheckingTopaz(true);
    try {
      const result = await request(job.id, { silent: true });
      if (mounted.current) setTopazStatus(describeResult(result));
    } catch (error) {
      if (mounted.current) setTopazStatus(error?.message || fallbackError);
    } finally {
      if (mounted.current) setCheckingTopaz(false);
    }
  });
  const checkTopaz = (cancelRemote = false) => inspectTopaz(
    cancelRemote ? cancelTopazRemoteJob : getTopazJobStatus,
    (result) => `Topaz request ${result.requestId}: ${result.status}`,
    'Could not check Topaz status',
  );
  const recoverTopaz = () => inspectTopaz(recoverTopazJob, () => 'Result retrieval queued.', 'Could not retrieve Topaz result');
  return (
    <>
      {!canCancel && (job.result?.topazUncertain || topazStatus || job.result?.topazProviderStatus || job.result?.topazRecoveryAvailable) && (
        <div className="mt-2 space-y-1 text-xs text-port-warning">
          {job.result?.topazUncertain && <>
            <p>Topaz processing or charges may continue. Check the existing request before starting another.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => checkTopaz()} disabled={checkingTopaz} className="pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 disabled:opacity-50">{checkingTopaz ? 'Checking…' : 'Check Topaz status'}</button>
              <button type="button" onClick={() => checkTopaz(true)} disabled={checkingTopaz} className="pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 disabled:opacity-50">Request Topaz cancellation</button>
            </div>
          </>}
          {job.result?.topazRecoveryAvailable && <button type="button" onClick={recoverTopaz} disabled={checkingTopaz} className="pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 disabled:opacity-50">Retrieve Topaz result</button>}
          {(topazStatus || job.result?.topazProviderStatus) && <p role="status">{topazStatus || `Topaz status: ${job.result.topazProviderStatus}`}</p>}
        </div>
      )}
      {job.status === 'completed' && job.result?.filename && (
        <div className="mt-2 space-y-1 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {topazSource?.filename && <div><p>Original master</p><video aria-label="Original master video" controls preload="metadata" src={`/data/videos/${encodeURIComponent(topazSource.filename)}`} className="max-w-full max-h-64" /></div>}
            <div><p>Topaz result</p><video aria-label="Topaz result video" controls preload="metadata" src={`/data/videos/${encodeURIComponent(job.result.filename)}`} className="max-w-full max-h-64" /></div>
          </div>
          <a href={assetDownloadUrl(`/data/videos/${encodeURIComponent(job.result.filename)}`)} download className="text-port-accent">Download upscaled video</a>
        </div>
      )}
    </>
  );
}

export default function JobRow({ job, snapshotRequestedAt, onCancel, onRetry, onRunNow, onRunNext, onDelete, onBypassGpu }) {
  const Icon = KIND_ICON[job.kind] || Film;
  const isTopaz = job.kind === 'video-upscale' && job.params?.mode === 'topaz';
  const canCancel = job.status === 'queued' || job.status === 'running';
  const canRetry = !isTopaz && job.kind !== 'training' && (job.status === 'failed' || job.status === 'canceled') && typeof onRetry === 'function';
  // Delete only on terminal rows — live jobs go through Cancel.
  const canDelete = (job.status === 'failed' || job.status === 'canceled' || job.status === 'completed')
    && !job.result?.topazUncertain && typeof onDelete === 'function';
  // Run-now is cloud-only — GPU jobs serialize on the single MLX runtime. A
  // local finish replay keeps its cloud mode but is projected on the GPU lane.
  const isQueuedCloud = job.status === 'queued' && job.kind === 'image' && isCloudCliMode(job.params?.mode)
    && mediaJobLane(job) === 'cloud';
  const canRunNow = isQueuedCloud && typeof onRunNow === 'function';
  const canRunNext = job.status === 'queued' && typeof onRunNext === 'function';
  // Inline edit form for retry-with-overrides.
  const [editing, setEditing] = useState(false);
  const [bypassingGpu, setBypassingGpu] = useState(false);
  const allowDuringQuietHours = async () => {
    setBypassingGpu(true);
    try {
      await onBypassGpu(job.id);
    } finally {
      setBypassingGpu(false);
    }
  };
  const mounted = useMounted();
  const [acting, setActing] = useState(false);
  const runJobAction = useSingleFlight(async (action, ...args) => {
    if (!mounted.current) return;
    setActing(true);
    try {
      await action(job.id, ...args);
    } finally {
      if (mounted.current) setActing(false);
    }
  });
  const submitRetry = (overrides) => runJobAction(onRetry, overrides);
  // A federated job renders from the wire request inside its `remoteMedia`
  // marker, so a prompt/model edit here would never reach the peer — and the
  // server re-normalizes the retry anyway. Offer the plain Retry, not the
  // editor, rather than showing a form whose edits are silently discarded.
  // The editors exist for image and video jobs only; the other kinds (audio,
  // stitch, composition, ...) have no knob grid, so they keep the plain Retry.
  const isImageUpscale = job.kind === 'image' && job.params?.mode === 'realesrgan';
  const canEdit = canRetry && !isImageUpscale && job.renderer !== 'remote' && (job.kind === 'image' || job.kind === 'video');
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const badge = modelLabel(job.params, job.renderer);
  return (
    <div id={`job-${job.id}`} tabIndex={-1} className="bg-port-bg border border-port-border rounded p-2.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-4 h-4 text-port-accent shrink-0" />
          <div className="min-w-0">
            <div className="text-sm font-medium truncate">
              <span className="font-mono">{job.id.slice(0, 8)}</span>
              <span className="text-port-text-muted"> · {job.kind}</span>
              {badge && (
                <span className="text-port-text-muted" title={job.params.model || job.params.modelId || ''}>
                  {' · '}{badge}
                </span>
              )}
              {job.position && job.status === 'queued' && (
                <span className="text-port-text-muted"> · #{job.position} in queue</span>
              )}
            </div>
            <div className="text-xs text-port-text-muted truncate" title={job.params?.prompt || undefined}>
              {job.kind === 'training'
                ? trainingSummary(job.params)
                : (job.params?.prompt ? `"${job.params.prompt.slice(0, 80)}${job.params.prompt.length > 80 ? '…' : ''}"` : 'no prompt')}
              {originLabel(job.origin)
                ? <> · <Link to={originHref(job.origin)} className="text-port-accent hover:underline" data-testid="job-origin-link">{originLabel(job.origin)}</Link></>
                : ownerLabel(job) && <span> · {ownerLabel(job)}</span>}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Pill tone={jobStatusTone(job.hold ? 'held' : job.status)}>{job.hold ? 'held' : job.status}</Pill>
          {job.cancelRequested && (
            <span className="text-xs text-port-warning" title="Cancellation requested — waiting for worker">cancelling…</span>
          )}
          {canRunNow && (
            <button
              type="button"
              onClick={() => runJobAction(onRunNow)}
              disabled={acting}
              className="pointer-coarse:min-h-11 pointer-coarse:px-3 flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-port-text hover:text-port-warning hover:border-port-warning/50 disabled:opacity-50"
              title="Run now — start in parallel with currently-running jobs (bypasses the configured codex parallel limit for this one job)"
            >
              <Zap className="w-3 h-3" />
              <span>Run now</span>
            </button>
          )}
          {canRunNext && (
            <button
              type="button"
              onClick={() => runJobAction(onRunNext)}
              disabled={acting}
              className="pointer-coarse:min-h-11 pointer-coarse:px-3 flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-port-text hover:text-port-accent hover:border-port-accent/50 disabled:opacity-50"
              title="Run next — move to the front of this lane, behind whatever is running. Holds and quiet hours still apply."
            >
              <ChevronsUp className="w-3 h-3" />
              <span>Run next</span>
            </button>
          )}
          {canCancel && !job.cancelRequested && (
            <button
              type="button"
              onClick={() => runJobAction(onCancel)}
              disabled={acting}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs hover:bg-port-error/20 hover:text-port-error disabled:opacity-50"
              aria-label="Cancel"
              title="Cancel"
            >
              <X className="w-3 h-3" />
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              disabled={acting}
              onClick={() => setEditing((s) => !s)}
              className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1 px-2 py-1 bg-port-bg border rounded text-xs ${editing ? 'border-port-accent/60 text-port-accent' : 'border-port-border text-port-text-muted hover:text-port-text hover:border-port-border'} disabled:opacity-50`}
              title="Edit prompt / config, then retry"
              aria-label="Edit and retry"
              aria-expanded={editing}
            >
              <Pencil className="w-3 h-3" />
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              disabled={acting}
              onClick={() => submitRetry(null)}
              className="pointer-coarse:min-h-11 pointer-coarse:px-3 flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-port-text hover:text-port-accent hover:border-port-accent/50 disabled:opacity-50"
              title="Re-queue this job with the same params"
            >
              <RotateCw className="w-3 h-3" />
              <span>Retry</span>
            </button>
          )}
          {canDelete && (
            isConfirming(job.id) ? (
              <ConfirmButtonPair
                prompt="Remove?"
                confirmText="Remove"
                onConfirm={() => confirmDelete(() => onDelete(job.id))}
                onCancel={cancelDelete}
                ariaLabel="Confirm remove job from history"
              />
            ) : (
              <button
                type="button"
                onClick={() => requestDelete(job.id)}
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs text-port-text-muted hover:text-port-error hover:border-port-error/50"
                title="Remove this row from the history"
                aria-label="Delete from history"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )
          )}
        </div>
      </div>
      {(job.kind === 'image' || job.kind === 'video') && <JobPromptDetails key={job.id} params={job.params} />}
      {job.status === 'failed' && job.error && (
        <div role="status" className="text-xs text-port-error mt-2 break-words" title={job.error}>{job.error}</div>
      )}
      {isTopaz && <TopazJobSection job={job} canCancel={canCancel} />}
      {job.status === 'queued' && job.statusMsg && (
        <div role="status" className="text-xs text-port-warning-text mt-2 truncate" title={job.statusMsg}>{job.statusMsg}</div>
      )}
      {onBypassGpu && job.status === 'queued' && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {job.bypassGpuQuietHours ? (
            <span className="text-port-text-muted">Allowed during GPU quiet hours</span>
          ) : (
            <>
              <span className="text-port-warning">Waiting for the GPU reservation</span>
              <button type="button" disabled={bypassingGpu} onClick={allowDuringQuietHours}
                className="pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 hover:border-port-warning disabled:opacity-50">
                Allow this job
              </button>
            </>
          )}
        </div>
      )}
      {job.status === 'running' && <RunningJobProgress job={job} snapshotRequestedAt={snapshotRequestedAt} />}
      {job.kind === 'video' && job.params?.continuation && (
        <details className="mt-2 text-xs text-port-text-muted">
          <summary className="cursor-pointer">Continuation details</summary>
          <div className="mt-2"><ContinuationDetails continuation={job.params.continuation} /></div>
        </details>
      )}
      <div className="text-xs text-port-text-muted mt-1">
        {job.queuedAt && `queued ${formatTimeOfDaySeconds(job.queuedAt)}`}
        {job.startedAt && ` · started ${formatTimeOfDaySeconds(job.startedAt)}`}
        {job.completedAt && ` · finished ${formatTimeOfDaySeconds(job.completedAt)}`}
      </div>
      {editing && canEdit && (job.kind === 'video' ? (
          <VideoRetryForm
            job={job}
            retrying={acting}
            onSubmit={submitRetry}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <EditRetryForm
            job={job}
            retrying={acting}
            onSubmit={submitRetry}
            onCancel={() => setEditing(false)}
          />
        ))}
    </div>
  );
}
