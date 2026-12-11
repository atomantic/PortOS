import ProgressBar from '../ui/ProgressBar.jsx';
import { memo, useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { AudioLines, Bot, Brain, Cpu, ExternalLink, Film, Image as ImageIcon, Layers3, Package, Terminal, X } from '../icons';
import { cancelMediaJob } from '../../services/apiMediaJobs.js';
import { getGpuTelemetry } from '../../services/apiSystem.js';
import { formatBytes, formatCount } from '../../lib/formatters';
import { useTimeTick } from '../../hooks/useTimeTick';
import { useAutoRefetch } from '../../hooks/useAutoRefetch';
import { sameProcessingSnapshot, useSystemActivity } from '../../hooks/useSystemActivity';

export { sameProcessingSnapshot };

// nvidia-smi and external Ollama loads have no lifecycle event, so telemetry cannot ride the activity
// invalidation. Poll it only while this inspector intersects the viewport;
// useAutoRefetch also pauses while the tab is hidden. The activity snapshot
// itself is not polled.
const GPU_SAMPLE_MS = 3000;
const sameGpuSample = (a, b) => a?.gpu?.status === b?.gpu?.status
  && a?.gpu?.memoryModel === b?.gpu?.memoryModel
  && a?.gpu?.laneBusy === b?.gpu?.laneBusy
  && a?.gpu?.gpus?.[0]?.utilizationPercent === b?.gpu?.gpus?.[0]?.utilizationPercent
  && JSON.stringify(a?.ollama) === JSON.stringify(b?.ollama);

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
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
const eta = (etaMs) => (Number.isFinite(etaMs) && etaMs >= 0 ? `~${Math.ceil(etaMs / 60000)}m` : null);

function JobRow({ job, onCancel, now }) {
  const tag = job.params?.musicStudio;
  const kind = job.kind;
  const label = tag?.title || job.params?.characterName || job.params?.prompt || `${kind} render`;
  const target = tag?.trackId
    ? `/music/tracks/${encodeURIComponent(tag.trackId)}`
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
        <button type="button" onClick={() => onCancel(job.id)} title="Cancel render" aria-label={`Cancel ${label}`} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 hover:text-port-warning"><X size={13} /></button>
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

function ActiveProcessingWidget() {
  const [rootRef, visible] = useElementVisible();
  const { snapshot, status } = useSystemActivity();
  // Samples only. `enabled: visible` is the "inspector on screen" gate; the
  // hook's own visibility pause covers a hidden tab. No activity fields here.
  const { data: telemetry } = useAutoRefetch(
    () => getGpuTelemetry({ silent: true }),
    GPU_SAMPLE_MS,
    { enabled: visible, compare: sameGpuSample },
  );
  const data = snapshot;
  const cancel = (id) => cancelMediaJob(id).catch(() => undefined);
  const jobs = data?.jobs || [];
  const gpu = telemetry?.gpu;
  const unifiedGpu = gpu?.memoryModel === 'unified';
  const gpuMetric = unifiedGpu ? 'unified' : gpu?.status === 'available' ? (gpu.laneBusy ? 'busy' : 'ready') : 'unknown';
  const gpuSummary = unifiedGpu ? 'GPU · unified memory'
    : gpu?.status === 'available' ? 'GPU ready'
      : gpu?.status === 'absent' ? 'No NVIDIA GPU detected' : 'GPU status unknown';
  const imageTo3d = data?.extras?.imageTo3d || [];
  const mind = data?.mind;
  const llm = data?.llm;
  const ollama = telemetry?.ollama ?? data?.ollama;
  const appOperations = data?.appOperations || [];
  // Renders outside the media queue (music video, video timeline, Code Animation).
  const renders = data?.renders || [];
  const activeAgents = data?.agents?.active || 0;
  // Derived server-side (server/lib/systemIdle.js) and rendered as sent: the
  // unattended auto-updater refuses to restart the install on this same verdict,
  // so a second definition here is exactly what that module exists to prevent.
  const activity = data?.activity ?? null;
  // Unknown and failed reads are not idle. The last good rows can stay on
  // screen, but the idle headline is only the server's confirmed verdict.
  const confirmed = status === 'ready';
  const idle = confirmed && activity?.idle === true;
  const runningJobs = jobs.filter((job) => job.status !== 'queued').length + renders.length;
  const hasTimedActivity = runningJobs > 0 || (llm?.runs?.length || 0) > 0 || Boolean(mind?.thinking);
  const now = useTimeTick(1000, { enabled: visible && hasTimedActivity });
  return (
    // @container on the widget's OWN root: a dashboard cell is ~250px wide on a
    // 2560px screen, so a viewport breakpoint here would pin the four-up metric
    // row into the narrowest column. See the dashboard AGENTS.md.
    <div ref={rootRef} className="@container h-full rounded-xl border border-port-border bg-port-card p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div><h2 className="flex items-center gap-2 text-sm font-semibold text-white"><span className={`relative flex h-6 w-6 items-center justify-center rounded-lg ${idle ? 'bg-port-border/60 text-gray-400' : 'bg-port-accent/15 text-port-accent'}`}><Cpu size={15} />{!idle ? <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-ping rounded-full bg-port-accent" /> : null}</span> Live activity</h2><p className="mt-1 text-[11px] text-gray-500">What PortOS is working on right now</p></div>
        <span className={`rounded-full px-2 py-1 text-[10px] font-medium uppercase tracking-wider ${idle ? 'bg-port-border/60 text-gray-500' : 'bg-port-accent/15 text-port-accent'}`}>{!confirmed ? 'unknown' : idle ? 'idle' : `${activity.activeCount} active${activity.queuedCount ? ` · ${activity.queuedCount} queued` : ''}`}</span>
      </div>
      {!confirmed && !data ? <p className="text-xs text-gray-500">Checking render lanes…</p> : !data ? <p className="text-xs text-gray-500">Activity unknown</p> : <>
        {!idle ? <div className="mb-3 grid grid-cols-2 gap-1.5 text-center @xs:grid-cols-5"><Metric icon={Bot} value={activeAgents} label="agents" /><Metric icon={Layers3} value={runningJobs} label="rendering" /><Metric icon={Cpu} value={llm?.trusted === false ? '?' : formatCount(llm?.active || 0)} label="LLM" /><Metric icon={Brain} value={mind?.thinking ? 'yes' : 'no'} label="thinking" /><Metric icon={Cpu} value={gpuMetric} label="GPU" /></div> : null}
        {idle ? <Link to="/system-resources/overview" className="flex items-center justify-between rounded-lg border border-port-border bg-port-bg px-3 py-3 text-xs text-gray-400 transition-colors hover:border-port-accent/50 hover:text-gray-200"><span>Nothing is running</span><span>{gpuSummary} →</span></Link> : null}
        <div className="space-y-1.5">{jobs.map((job) => <JobRow key={job.id} job={job} onCancel={cancel} now={now} />)}</div>
        {renders.map((render, index) => <LaneRow key={`render-${render.kind}-${index}`} to={render.to || '/system-resources/overview'} icon={Film} label={render.noun ? render.noun.charAt(0).toUpperCase() + render.noun.slice(1) : 'Render'} detail={elapsed(render.startedAt, now)} shell={render.shell} />)}
        {(llm?.runs || []).map((run) => <LaneRow key={`llm-${run.runId}`} to={`/cos/runs?run=${encodeURIComponent(run.runId)}`} icon={Cpu} label={`${run.providerId || 'LLM'} · ${run.model || 'default model'} · ${run.source || 'run'}`} detail={elapsed(run.startedAt, now)} shell={run.shell} />)}
        {llm?.active > (llm?.runs?.length || 0) ? <LaneRow to="/cos/runs" icon={Cpu} label="Additional LLM runs" detail={formatCount(llm.active - (llm?.runs?.length || 0))} /> : null}
        {(ollama?.models || []).map((model) => <LaneRow key={`ollama-${model.id}`} to="/models/llms" icon={Cpu} label={`Ollama loaded · ${model.name || model.id}`} detail={[model.size == null ? 'size unknown' : formatBytes(model.size), model.sizeVram == null ? 'processor unknown' : model.sizeVram === 0 ? 'CPU' : model.size != null && model.sizeVram >= model.size ? 'GPU' : 'GPU/CPU'].join(' · ')} />)}
        {ollama?.trusted === false ? <p className="mt-1.5 text-xs text-gray-500">Ollama residency unavailable</p> : null}
        {imageTo3d.map((item) => <LaneRow key={`3d-${item.id}`} to="/3d" icon={Layers3} label={`Image-to-3D · ${item.name}`} />)}
        {/* Counts and lifecycle only — never what the mind is thinking ABOUT. */}
        {mind?.thinking || mind?.queued ? (
          <LaneRow
            to="/cos/mind"
            icon={Brain}
            label={mind.thinking ? 'Persistent Mind is thinking' : 'Persistent Mind has queued work'}
            detail={[mind.thinking ? elapsed(mind.thinkingSince, now) : null, mind.queued ? `${mind.queued} queued` : null].filter(Boolean).join(' · ')}
          />
        ) : null}
        {(data.agents?.sessions || []).map((agent) => <LaneRow key={`agent-${agent.agentId}`} to={`/cos/agents/${encodeURIComponent(agent.agentId)}`} icon={Bot} label={`Agent ${String(agent.agentId).slice(0, 8)}`} shell={agent.shell} />)}
        {activeAgents || data.agents?.queued ? (
          <LaneRow
            to="/cos/agents"
            icon={Bot}
            label="Chief of Staff agents"
            detail={`${activeAgents} active${data.agents.queued ? ` · ${data.agents.queued} queued` : ''}`}
          />
        ) : null}
        {appOperations.map((op) => <LaneRow key={`op-${op.appId}-${op.type}`} to="/apps" icon={Package} label={`${op.appName} · ${op.type}`} />)}
      {!idle && gpu?.status === 'available' && gpu.gpus?.length ? <div className="mt-3 text-[11px] text-gray-500">GPU {gpu.gpus[0]?.utilizationPercent == null ? 'utilization unknown' : `${Math.round(gpu.gpus[0]?.utilizationPercent)}% utilized`}</div> : null}
      </>}
    </div>
  );
}

function Metric({ icon: Icon, value, label }) {
  return <div className="rounded-md border border-port-border/70 bg-port-bg/40 px-1.5 py-1.5"><div className="flex items-center justify-center gap-1 text-xs font-semibold text-gray-200"><Icon size={12} className="text-gray-500" />{value}</div><div className="mt-0.5 text-[9px] uppercase tracking-wider text-gray-500">{label}</div></div>;
}

export default memo(ActiveProcessingWidget);
