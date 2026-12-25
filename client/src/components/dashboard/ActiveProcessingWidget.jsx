import ProgressBar from '../ui/ProgressBar.jsx';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { AudioLines, Bot, Brain, Cpu, ExternalLink, Film, Image as ImageIcon, Layers3, Package, Terminal, X } from '../icons';
import { GreeblePressureBank, GreebleRelayBank } from '../greebles';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';
import { cancelMediaJob } from '../../services/apiMediaJobs.js';
import { getGpuTelemetry } from '../../services/apiSystem.js';
import { formatBytes, formatCount, formatDurationSec, shortAgentId } from '../../lib/formatters';
import { sameJsonShape } from '../../lib/sameJsonShape';
import { useTimeTick } from '../../hooks/useTimeTick';
import { useAutoRefetch } from '../../hooks/useAutoRefetch';
import { sameProcessingSnapshot, useSystemActivity } from '../../hooks/useSystemActivity';

export { sameProcessingSnapshot };

// nvidia-smi and external Ollama loads have no lifecycle event, so telemetry cannot ride the activity
// invalidation. Poll it only while this inspector intersects the viewport;
// useAutoRefetch also pauses while the tab is hidden. The activity snapshot
// itself is not polled.
const GPU_SAMPLE_MS = 3000;
function sameGpuSample(a, b) {
  const previous = a?.gpu;
  const next = b?.gpu;
  const previousGpus = previous?.gpus ?? [];
  const nextGpus = next?.gpus ?? [];
  return previous?.status === next?.status
    && previous?.memoryModel === next?.memoryModel
    && previous?.laneBusy === next?.laneBusy
    && previousGpus.length === nextGpus.length
    && previousGpus.every((gpu, index) => gpu?.utilizationPercent === nextGpus[index]?.utilizationPercent)
    && sameJsonShape(a?.ollama, b?.ollama);
}

function useElementVisible() {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    if (typeof IntersectionObserver !== 'function') {
      setVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(Boolean(entry?.isIntersecting));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, visible];
}

const elapsed = (startedAt, now = Date.now()) => {
  if (!startedAt) return 'queued';
  const parsed = Date.parse(startedAt);
  if (Number.isNaN(parsed)) return 'queued';
  const seconds = Math.max(0, Math.floor((now - parsed) / 1000));
  return formatDurationSec(seconds);
};
const eta = (etaMs) => (Number.isFinite(etaMs) && etaMs >= 0 ? `~${Math.ceil(etaMs / 60000)}m` : null);

function JobRow({ job, onCancel, canceling, now }) {
  const tag = job.params?.musicStudio;
  const kind = job.kind;
  const label = tag?.title || job.params?.characterName || job.params?.prompt || `${kind} render`;
  const target = tag?.trackId
    ? `/music/daw/track/${encodeURIComponent(tag.trackId)}`
    : kind === 'video' ? '/media/video'
      : kind === 'image' ? '/media/image'
        : kind === 'audio' ? '/media/history?type=audio'
          : kind === 'training' ? '/system-resources/queues' : '/media/history';
  const Icon = kind === 'video' ? Film : kind === 'audio' ? AudioLines : kind === 'training' ? Cpu : ImageIcon;
  const progress = Number.isFinite(job.progress) ? Math.max(0, Math.min(100, Math.round(job.progress * 100))) : null;
  return (
    <div className="group rounded-lg border border-port-border bg-port-bg/60 px-2.5 py-2 transition-colors hover:border-port-accent/50">
      <div className="flex items-center gap-2 text-xs">
        <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${job.status === 'running' ? 'bg-port-accent/15 text-port-accent' : 'bg-port-warning/15 text-port-warning'}`}><Icon size={14} aria-hidden="true" /></span>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${job.status === 'running' ? 'animate-pulse bg-port-accent' : 'bg-port-warning'}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-gray-200" title={label}>{label}</span>
        <span className="shrink-0 font-mono text-[10px] text-gray-500">{job.status === 'queued' ? `#${job.position || '—'}` : elapsed(job.startedAt, now)}{eta(job.etaMs) ? ` · ${eta(job.etaMs)}` : ''}</span>
        <Link to={target} title={`Open ${kind} activity`} aria-label={`Open ${kind} activity`} className="text-gray-500 opacity-70 transition-opacity hover:text-port-accent group-hover:opacity-100"><ExternalLink size={13} /></Link>
        <button
          type="button"
          onClick={() => onCancel(job.id)}
          disabled={canceling}
          title="Cancel render"
          aria-label={`Cancel ${label}`}
          className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 enabled:hover:text-port-warning disabled:cursor-wait disabled:opacity-50"
        >
          <X size={13} />
        </button>
      </div>
      {job.status === 'running' && (
        <div className="ml-8 mt-1.5 flex items-center gap-2">
          <ProgressBar
            percent={progress}
            label={`${label} progress`}
            valueText={progress == null ? 'Progress unavailable' : `${progress}%`}
            track="border"
            className="flex-1"
          />
          <span className="w-8 text-right font-mono text-[10px] text-gray-500">{progress == null ? '…' : `${progress}%`}</span>
        </div>
      )}
    </div>
  );
}

/** The Shell session a row's harness runs in: a terminal link, or a "Needs input" pill while it waits at a dialog. */
function ShellSessionLink({ shell, label }) {
  const to = `/shell?session=${encodeURIComponent(shell.sessionId)}`;
  if (shell.awaitingInput) {
    return (
      <Link to={to} title="Waiting for your answer: open its Shell session" aria-label={`${label} needs input: open its Shell session`} className="flex shrink-0 items-center gap-1 rounded-md bg-port-warning/15 px-2 py-1 pointer-coarse:min-h-11 text-[10px] font-semibold text-port-warning hover:bg-port-warning/25">
        <Terminal size={12} aria-hidden="true" />Needs input
      </Link>
    );
  }
  return (
    <Link to={to} title="Open its Shell session" aria-label={`Open the Shell session for ${label}`} className="flex shrink-0 items-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 justify-center text-gray-500 hover:text-port-accent">
      <Terminal size={13} aria-hidden="true" />
    </Link>
  );
}

/** A non-cancellable lane (mind, agents, app operations, 3D) as one linked row, with its Shell session when a harness drives it. */
function LaneRow({ to, icon: Icon, label, detail, shell = null }) {
  return (
    <div className={`mt-1.5 flex items-center gap-2 rounded-lg border bg-port-bg/60 px-2.5 py-2 text-xs text-gray-300 hover:border-port-accent/50 ${shell?.awaitingInput ? 'border-port-warning/60' : 'border-port-border'}`}>
      <Link to={to} className="flex min-w-0 flex-1 items-center gap-2">
        <Icon size={14} className="shrink-0 text-port-accent" />
        <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
        {detail ? <span className="shrink-0 font-mono text-gray-500">{detail}</span> : null}
        <ExternalLink size={13} className="shrink-0 text-gray-500" />
      </Link>
      {shell?.sessionId ? <ShellSessionLink shell={shell} label={label} /> : null}
    </div>
  );
}

function MediaJobsLane({ jobs, now }) {
  const pending = useRef(new Set());
  const [cancelingIds, setCancelingIds] = useState(() => new Set());

  async function cancel(id) {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    setCancelingIds(new Set(pending.current));
    try {
      await cancelMediaJob(id);
    } catch {
      // The API client reports the failure. Re-enable the row so it can be retried.
    } finally {
      pending.current.delete(id);
      setCancelingIds(new Set(pending.current));
    }
  }

  return (
    <div className="space-y-1.5">
      {jobs.map((job) => <JobRow key={job.id} job={job} onCancel={cancel} canceling={cancelingIds.has(job.id)} now={now} />)}
    </div>
  );
}

const renderLabel = ({ noun }) => (noun ? noun.charAt(0).toUpperCase() + noun.slice(1) : 'Render');

// Renders outside the media queue (music video, video timeline, Code Animation). A film can have
// a hundred shots waiting, so the waiting ones of one page share a row.
function RenderLane({ renders, now }) {
  const waiting = new Map();
  for (const render of renders.filter((entry) => entry.queued)) {
    const key = `queued-${render.kind}-${render.to}`;
    waiting.set(key, { render, count: (waiting.get(key)?.count || 0) + 1 });
  }
  return (
    <>
      {renders.filter((render) => !render.queued).map((render) => (
        <LaneRow
          key={`render-${render.kind}-${render.id || render.jobId || `${render.to}-${render.startedAt}`}`}
          to={render.to || '/system-resources/overview'}
          icon={Film}
          label={renderLabel(render)}
          detail={elapsed(render.startedAt, now)}
          shell={render.shell}
        />
      ))}
      {[...waiting].map(([key, { render, count }]) => (
        <LaneRow key={key} to={render.to || '/system-resources/overview'} icon={Film} label={renderLabel(render)} detail={`${formatCount(count)} queued`} />
      ))}
    </>
  );
}

function ollamaModelDetail({ size, sizeVram }) {
  const formattedSize = size == null ? 'size unknown' : formatBytes(size);
  const processor = sizeVram == null ? 'processor unknown'
    : sizeVram === 0 ? 'CPU'
      : size != null && sizeVram >= size ? 'GPU' : 'GPU/CPU';
  return `${formattedSize} · ${processor}`;
}

function LlmAndOllamaLanes({ llm, ollama, now }) {
  const runs = llm?.runs ?? [];
  const extraRuns = (llm?.active ?? 0) - runs.length;
  return (
    <>
      {runs.map((run) => (
        <LaneRow key={`llm-${run.runId}`} to={`/cos/runs?run=${encodeURIComponent(run.runId)}`} icon={Cpu}
          label={`${run.providerId || 'LLM'} · ${run.model || 'default model'} · ${run.source || 'run'}`}
          detail={elapsed(run.startedAt, now)} shell={run.shell} />
      ))}
      {extraRuns > 0 ? <LaneRow to="/cos/runs" icon={Cpu} label="Additional LLM runs" detail={formatCount(extraRuns)} /> : null}
      {(ollama?.models ?? []).map((model) => (
        <LaneRow key={`ollama-${model.id}`} to="/models/llms" icon={Cpu}
          label={`Ollama loaded · ${model.name || model.id}`} detail={ollamaModelDetail(model)} />
      ))}
      {ollama?.trusted === false ? <p className="mt-1.5 text-xs text-gray-500">Ollama residency unavailable</p> : null}
    </>
  );
}

function SystemWorkLanes({ imageTo3d, mind, agents, appOperations, now }) {
  const activeAgents = agents?.active ?? 0;
  const queuedAgents = agents?.queued ?? 0;
  return (
    <>
      {imageTo3d.map((item) => <LaneRow key={`3d-${item.id}`} to="/3d" icon={Layers3} label={`Image-to-3D · ${item.name}${item.waitingFor ? ` · ${item.waitingFor}` : ''}`} />)}
      {/* Counts and lifecycle only — never what the mind is thinking ABOUT. */}
      {mind?.thinking || mind?.queued ? (
        <LaneRow
          to="/cos/mind"
          icon={Brain}
          label={mind.thinking ? 'Persistent Mind is thinking' : 'Persistent Mind has queued work'}
          detail={[mind.thinking ? elapsed(mind.thinkingSince, now) : null, mind.queued ? `${mind.queued} queued` : null].filter(Boolean).join(' · ')}
        />
      ) : null}
      {(agents?.sessions ?? []).map((agent) => (
        <LaneRow key={`agent-${agent.agentId}`} to={`/cos/agents/${encodeURIComponent(agent.agentId)}`} icon={Bot}
          label={`Agent ${shortAgentId(agent.agentId)}`} shell={agent.shell} />
      ))}
      {activeAgents || queuedAgents ? (
        <LaneRow to="/cos/agents" icon={Bot} label="Chief of Staff agents"
          detail={`${activeAgents} active${queuedAgents ? ` · ${queuedAgents} queued` : ''}`} />
      ) : null}
      {appOperations.map((op) => (
        <LaneRow key={`op-${op.appId || op.appName}-${op.type}`}
          to={op.appId ? `/apps/${encodeURIComponent(op.appId)}` : '/apps'} icon={Package}
          label={`${op.appName} · ${op.type}`} />
      ))}
    </>
  );
}

function GpuUtilization({ gpu }) {
  const gpus = gpu?.gpus ?? [];
  if (gpu?.status !== 'available' || !gpus.length) return null;
  const readings = gpus.map((sample, index) => {
    const label = gpus.length > 1 ? `GPU ${index + 1}` : 'GPU';
    const percent = sample?.utilizationPercent;
    return `${label} ${percent == null ? 'utilization unknown' : `${Math.round(percent)}% utilized`}`;
  });
  const measurable = gpus.some((sample) => Number.isFinite(sample?.utilizationPercent));
  return (
    <div className="mt-3 space-y-1.5">
      {measurable && (
        <div className="overflow-hidden rounded-lg">
          <GreeblePressureBank
            channels={gpus.map((sample, index) => {
              const pct = sample?.utilizationPercent;
              return {
                label: gpus.length > 1 ? `GPU ${index + 1}` : 'GPU',
                ratio: Number.isFinite(pct) ? pct / 100 : null,
                tone: (pct ?? 0) >= 90 ? 'warning' : 'accent',
                active: (pct ?? 0) > 5,
              };
            })}
            animate={gpus.some((sample) => (sample?.utilizationPercent ?? 0) > 5)}
            height={Math.min(72, 16 + gpus.length * 16)}
            tooltip={readings.join(' · ')}
            decorative
          />
        </div>
      )}
      <div className="text-[11px] text-gray-500">{readings.join(' · ')}</div>
    </div>
  );
}

function deriveProcessingSummary(snapshot, status, telemetry) {
  const { activity, extras, mind, llm, agents, appOperations } = snapshot ?? {};
  const jobs = snapshot?.jobs ?? [];
  const renders = snapshot?.renders ?? [];
  const gpu = telemetry?.gpu;
  const runningJobs = jobs.filter((job) => job.status !== 'queued').length + renders.filter((render) => !render.queued).length;
  const confirmed = status === 'ready';
  // The server's verdict also controls the unattended updater. Retain the last
  // rows after a failed read, but only a confirmed verdict can show idle.
  return {
    activity, confirmed, idle: confirmed && activity?.idle === true,
    jobs, renders, imageTo3d: extras?.imageTo3d ?? [], mind, llm, agents, appOperations: appOperations ?? [],
    runningJobs, gpu, ollama: telemetry?.ollama ?? snapshot?.ollama,
    hasTimedActivity: runningJobs > 0 || Boolean(llm?.runs?.length) || Boolean(mind?.thinking),
  };
}

function ActivityHeader({ confirmed, idle, activity }) {
  const statusLabel = !confirmed ? 'unknown' : idle ? 'idle'
    : `${activity.activeCount} active${activity.queuedCount ? ` · ${activity.queuedCount} queued` : ''}`;
  return (
    <div className="mb-3 flex items-start justify-between gap-3">
      <div>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
          <span className={`relative flex h-6 w-6 items-center justify-center rounded-lg ${idle ? 'bg-port-border/60 text-gray-400' : 'bg-port-accent/15 text-port-accent'}`}>
            <Cpu size={15} />
            {!idle ? <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-ping rounded-full bg-port-accent" /> : null}
          </span>
          Live activity
        </h2>
        <p className="mt-1 text-[11px] text-gray-500">What PortOS is working on right now</p>
      </div>
      <span className={`rounded-full px-2 py-1 text-[10px] font-medium uppercase tracking-wider ${idle ? 'bg-port-border/60 text-gray-500' : 'bg-port-accent/15 text-port-accent'}`}>
        {statusLabel}
      </span>
    </div>
  );
}

function ActivityMetrics({ idle, gpu, agents, runningJobs, llm, mind }) {
  const unified = gpu?.memoryModel === 'unified';
  const available = gpu?.status === 'available';
  if (idle) {
    const gpuSummary = unified ? 'GPU · unified memory' : available ? 'GPU ready'
      : gpu?.status === 'absent' ? 'No NVIDIA GPU detected' : 'GPU status unknown';
    return (
      <Link to="/system-resources/overview" className="flex items-center justify-between rounded-lg border border-port-border bg-port-bg px-3 py-3 text-xs text-gray-400 transition-colors hover:border-port-accent/50 hover:text-gray-200">
        <span>Nothing is running</span>
        <span>{gpuSummary} →</span>
      </Link>
    );
  }
  const gpuMetric = unified ? 'unified' : available ? (gpu.laneBusy ? 'busy' : 'ready') : 'unknown';
  return (
    <div className="mb-3 grid grid-cols-2 gap-1.5 text-center @xs:grid-cols-5">
      <Metric icon={Bot} value={agents?.active ?? 0} label="agents" />
      <Metric icon={Layers3} value={runningJobs} label="rendering" />
      <Metric icon={Cpu} value={llm?.trusted === false ? '?' : formatCount(llm?.active ?? 0)} label="LLM" />
      <Metric icon={Brain} value={mind?.thinking ? 'yes' : 'no'} label="thinking" />
      <Metric icon={Cpu} value={gpuMetric} label="GPU" />
    </div>
  );
}

function ActiveProcessingWidget() {
  const [rootRef, visible] = useElementVisible();
  const { snapshot, status } = useSystemActivity();
  const { data: telemetry } = useAutoRefetch(
    () => getGpuTelemetry({ silent: true }),
    GPU_SAMPLE_MS,
    { enabled: visible, compare: sameGpuSample },
  );
  const {
    activity, confirmed, idle, jobs, renders, imageTo3d, mind, llm, agents,
    appOperations, runningJobs, gpu, ollama, hasTimedActivity,
  } = deriveProcessingSummary(snapshot, status, telemetry);
  const now = useTimeTick(1000, { enabled: visible && hasTimedActivity });
  const hasActiveRenderWork =
    runningJobs > 0
    || imageTo3d.length > 0
    || (agents?.active ?? 0) > 0
    || (llm?.active ?? 0) > 0
    || Boolean(mind?.thinking);
  const laneSlots = useMemo(() => {
    const agentActive = (agents?.active ?? 0) > 0;
    const agentQueued = (agents?.queued ?? 0) > 0;
    const renderActive = runningJobs > 0;
    const renderQueued = jobs.some((job) => job.status === 'queued') || renders.some((render) => render.queued);
    const llmActive = (llm?.active ?? 0) > 0;
    const mindActive = Boolean(mind?.thinking);
    const mindQueued = Boolean(mind?.queued);
    const gpuActive = Boolean(gpu?.laneBusy) || (gpu?.gpus ?? []).some((g) => (g?.utilizationPercent ?? 0) > 5);
    return [
      { label: 'AGT', state: agentActive ? 'active' : agentQueued ? 'queued' : 'idle', tone: 'accent', pulse: agentActive },
      { label: 'RND', state: renderActive ? 'active' : renderQueued ? 'queued' : 'idle', tone: 'accent2', pulse: renderActive },
      { label: 'LLM', state: llmActive ? 'active' : 'idle', tone: 'accent', pulse: llmActive },
      { label: 'MIND', state: mindActive ? 'active' : mindQueued ? 'queued' : 'idle', tone: 'success', pulse: mindActive },
      { label: 'GPU', state: gpuActive ? 'active' : gpu?.status === 'available' ? 'online' : 'idle', tone: gpuActive ? 'warning' : 'success', pulse: gpuActive },
    ];
  }, [agents, runningJobs, jobs, renders, llm, mind, gpu]);
  return (
    <div ref={rootRef} className="@container h-full rounded-xl border border-port-border bg-port-card p-4">
      <ActivityHeader confirmed={confirmed} idle={idle} activity={activity} />
      {snapshot ? (
        <>
          <div className="mb-3 overflow-hidden rounded-lg">
            <GreebleRelayBank
              slots={laneSlots}
              tone={idle ? 'muted' : 'accent'}
              animate={!idle && visible}
              height={34}
              tooltip="Live subsystem bus — Agents, Rendering, LLM, Mind, GPU"
              decorative
            />
          </div>
          <ActivityMetrics idle={idle} gpu={gpu} agents={agents} runningJobs={runningJobs} llm={llm} mind={mind} />
          <MediaJobsLane jobs={jobs} now={now} />
          <RenderLane renders={renders} now={now} />
          <LlmAndOllamaLanes llm={llm} ollama={ollama} now={now} />
          <SystemWorkLanes imageTo3d={imageTo3d} mind={mind} agents={agents} appOperations={appOperations} now={now} />
          {!idle ? <GpuUtilization gpu={gpu} /> : null}
          {hasActiveRenderWork ? (
            <div className="mt-2 flex items-center empty:hidden">
              <RenderPracticeOffer />
            </div>
          ) : null}
        </>
      ) : <p className="text-xs text-gray-500">{confirmed ? 'Activity unknown' : 'Checking render lanes…'}</p>}
    </div>
  );
}

function Metric({ icon: Icon, value, label }) {
  return <div className="rounded-md border border-port-border/70 bg-port-bg/40 px-1.5 py-1.5"><div className="flex items-center justify-center gap-1 text-xs font-semibold text-gray-200"><Icon size={12} className="text-gray-500" />{value}</div><div className="mt-0.5 text-[9px] uppercase tracking-wider text-gray-500">{label}</div></div>;
}

export default memo(ActiveProcessingWidget);
