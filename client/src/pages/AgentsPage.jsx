import ProgressBar from '../components/ui/ProgressBar.jsx';
import { useState, useCallback, useEffect, Fragment } from 'react';
import toast from '../components/ui/Toast';
import { RefreshCw, XCircle, Cpu, MemoryStick, Terminal } from '../components/icons';
import { getAgents, killAgent } from '../services/apiAgents.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import useMounted from '../hooks/useMounted';
import { formatCount, formatDateTime, formatPercent } from '../lib/formatters';
import { Link } from '../lib/router/index.js';
import { agentPath } from '../components/cos/crossLinks';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import useConfirmDelete from '../hooks/useConfirmDelete';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';
import { PROCESS_COPY, WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';

const AGENT_EVENTS = [];

function AgentKillButton({ agent, killing, confirmation, onKill }) {
  const label = `Kill ${agent.agentName} process ${agent.pid}`;

  if (confirmation.isConfirming(agent.pid)) {
    return (
      <ConfirmButtonPair
        prompt="Kill process?"
        ariaLabel={`${label}?`}
        confirmText="Kill"
        confirmAriaLabel={`Confirm kill ${agent.agentName} process ${agent.pid}`}
        onConfirm={() => confirmation.confirmDelete(() => onKill(agent.pid))}
        onCancel={confirmation.cancelDelete}
        className="max-sm:basis-full sm:justify-center"
      />
    );
  }

  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => confirmation.requestDelete(agent.pid)}
      disabled={killing}
      className="shrink-0 px-2 py-1 sm:px-3 sm:py-1.5 pointer-coarse:min-h-11 pointer-coarse:px-3 bg-port-error/20 text-port-error hover:bg-port-error/30 hover:text-port-error/80 disabled:opacity-50 rounded text-xs sm:text-sm font-medium inline-flex items-center gap-1 sm:gap-1.5 transition-colors"
    >
      <XCircle size={14} aria-hidden="true" className={killing ? 'animate-pulse' : ''} />
      Kill
    </button>
  );
}

function AgentExpandedDetails({ agent, compact = false }) {
  const labelClass = 'text-xs text-port-text-muted uppercase tracking-wide';
  const labelMargin = compact ? 'mb-0.5' : 'mb-1';
  const sectionLabelMargin = compact ? 'mb-1' : 'mb-2';
  const valueClass = compact ? 'text-port-text/85' : 'text-sm text-port-text/85';
  const codeBlockBg = compact ? 'bg-port-bg' : 'bg-port-card';
  const codePadding = compact ? 'p-2' : 'p-3';
  const codeTextClass = compact ? 'text-xs' : 'text-sm';
  const workspaceLabel = agent.workspacePath
    ? (agent.workspacePath.split('/').filter(Boolean).pop() || agent.workspacePath)
    : null;

  return (
    <>
      {/* Process Details Grid */}
      <div className={compact ? 'grid grid-cols-2 gap-3 text-xs' : 'grid grid-cols-2 md:grid-cols-4 gap-4'}>
        <div>
          <div className={`${labelClass} ${labelMargin}`}>Agent Type</div>
          <div className={`${compact ? '' : 'text-sm font-medium '}text-port-accent-2`}>
            {agent.agentName}
            {agent.source === 'cos' && (
              <span className="ml-1 text-xs text-port-accent-2/80">({WORKSPACES.chiefOfStaff.label})</span>
            )}
          </div>
        </div>
        <div>
          <div className={`${labelClass} ${labelMargin}`}>{PROCESS_COPY.parentProcess}</div>
          <div className={`${valueClass} font-mono`}>{agent.ppid}</div>
        </div>
        <div>
          <div className={`${labelClass} ${labelMargin}`}>Started At</div>
          <div className={valueClass}>{formatDateTime(agent.startTime)}</div>
        </div>
        <div>
          <div className={`${labelClass} ${labelMargin}`}>Runtime (ms)</div>
          <div className={`${valueClass} font-mono`}>{formatCount(agent.runtime)}</div>
        </div>
        {agent.model && (
          <div>
            <div className={`${labelClass} ${labelMargin}`}>Model</div>
            <div className={`${compact ? '' : 'text-sm '}text-port-warning font-mono break-all`}>{agent.model}</div>
          </div>
        )}
        {/* A CoS-started process links to its run instead of repeating the run's IDs and prompt. */}
        {agent.agentId && (
          <div>
            <div className={`${labelClass} ${labelMargin}`}>{WORKSPACES.chiefOfStaff.label} run</div>
            <Link to={agentPath(agent.agentId)} className={`${compact ? 'text-xs' : 'text-sm'} text-port-accent underline`}>
              Open {WORKSPACES.chiefOfStaff.label} run
            </Link>
          </div>
        )}
        {!agent.agentId && agent.taskId && (
          <div>
            <div className={`${labelClass} ${labelMargin}`}>Task ID</div>
            <div className={`${valueClass} font-mono truncate`}>{agent.taskId}</div>
          </div>
        )}
        {workspaceLabel && (
          <div>
            <div className={`${labelClass} ${labelMargin}`}>Workspace</div>
            <div className={`${valueClass} font-mono truncate`} title={agent.workspacePath}>
              {workspaceLabel}
            </div>
          </div>
        )}
      </div>

      {/* Full Command */}
      <div>
        <div className={`${labelClass} ${sectionLabelMargin}`}>Full Command</div>
        <div className={`${codeBlockBg} border border-port-border rounded-lg ${codePadding} overflow-x-auto`}>
          <code className={`${codeTextClass} text-port-accent/90 font-mono whitespace-pre-wrap break-all`}>
            {agent.command}
          </code>
        </div>
      </div>

      {/* Task Prompt (for non-CoS-linked agents) */}
      {!agent.agentId && agent.prompt && (
        <div>
          <div className={`${labelClass} ${sectionLabelMargin}`}>Task Prompt</div>
          <div className={`${codeBlockBg} border border-port-border rounded-lg ${codePadding} overflow-x-auto max-h-48 overflow-y-auto`}>
            <p className={`${codeTextClass} text-port-text/85 whitespace-pre-wrap`}>
              {agent.prompt}
            </p>
          </div>
        </div>
      )}

      {/* Resource Usage Bar */}
      {!compact && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className={labelClass}>CPU Usage</span>
              <span className="text-port-success font-mono">{formatPercent(agent.cpu)}</span>
            </div>
            <ProgressBar
              percent={agent.cpu ?? 0}
              label="Agent CPU use"
              role="meter"
              valueText={formatPercent(agent.cpu)}
              tone="success"
              track="border"
              size="md"
            />
          </div>
          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className={labelClass}>Memory Usage</span>
              <span className="text-port-accent font-mono">{formatPercent(agent.memory)}</span>
            </div>
            <ProgressBar
              percent={agent.memory ?? 0}
              label="Agent memory use"
              role="meter"
              valueText={formatPercent(agent.memory)}
              track="border"
              size="md"
            />
          </div>
        </div>
      )}
    </>
  );
}

export function AgentsPage() {
  const [killing, setKilling] = useState({});
  const [expandedPid, setExpandedPid] = useState(null);
  const confirmation = useConfirmDelete();
  const { confirmingId, cancelDelete } = confirmation;
  const mounted = useMounted();

  const loadAgents = useCallback(() => getAgents({ silent: true }), []);
  const { data, loading, error, refetch, updateData } = useSocketResource(loadAgents, {
    namespace: 'agent-processes', events: AGENT_EVENTS,
  });
  const agents = data ?? [];
  const initialLoadFailed = data === null && error;

  useEffect(() => {
    const onSnapshot = frame => {
      if (Array.isArray(frame?.agents)) updateData(frame.agents);
    };
    const stopProcessesChanged = subscribeSocketEvent('agent-processes:changed', onSnapshot);
    return () => stopProcessesChanged();
  }, [updateData]);

  useEffect(() => {
    if (data && confirmingId !== null && !data.some(agent => agent.pid === confirmingId)) {
      cancelDelete();
    }
  }, [data, confirmingId, cancelDelete]);

  const handleKill = async (pid) => {
    setKilling(prev => ({ ...prev, [pid]: true }));
    let result = null;
    let failure = null;
    try {
      result = await killAgent(pid, { silent: true });
    } catch (err) {
      failure = err;
    }
    if (!mounted.current) return;
    if (result?.success) {
      toast.success('Agent process stopped');
      updateData(previous => (previous ?? []).filter(agent => agent.pid !== pid));
    } else {
      toast.error(failure?.message || result?.error || 'Failed to stop agent process');
    }
    setKilling(prev => ({ ...prev, [pid]: false }));
  };

  const toggleExpand = (pid) => {
    setExpandedPid(prev => prev === pid ? null : pid);
  };

  const totalCpu = agents.reduce((sum, a) => sum + (a.cpu || 0), 0);
  const totalMemory = agents.reduce((sum, a) => sum + (a.memory || 0), 0);

  if (loading) {
    return <PageSkeleton label="Scanning for AI agents" cards={3} sidebar={false} />;
  }

  return (
    <div className="space-y-4 lg:space-y-6">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {agents.length > 0 && <RenderPracticeOffer />}
        <button
          type="button"
          onClick={refetch}
          className="flex items-center justify-center gap-2 px-3 py-1.5 sm:px-4 sm:py-2 bg-port-card border border-port-border hover:border-port-text-muted text-port-text text-sm rounded-lg transition-colors"
        >
          <RefreshCw size={14} className="sm:w-4 sm:h-4" />
          Refresh
        </button>
      </div>

      {initialLoadFailed ? (
        <ListLoadError what="AI agents" error={error} onRetry={refetch} />
      ) : <>
      {error && <ListLoadError what="AI agents" error={error} onRetry={refetch} />}

      {/* Summary Cards */}
      <div className="grid grid-cols-3 gap-2 sm:gap-4">
        <div className="bg-port-card border border-port-border rounded-lg sm:rounded-xl p-2 sm:p-5 flex items-center justify-between">
          <div>
            <div className="text-port-text-muted text-[10px] sm:text-sm mb-0.5 sm:mb-1">Processes</div>
            <div className="text-lg sm:text-3xl font-bold text-port-text font-mono">{agents.length}</div>
          </div>
          <Terminal size={20} className="sm:w-8 sm:h-8 text-port-accent-2" />
        </div>
        <div className="bg-port-card border border-port-border rounded-lg sm:rounded-xl p-2 sm:p-5 flex items-center justify-between">
          <div>
            <div className="text-port-text-muted text-[10px] sm:text-sm mb-0.5 sm:mb-1">CPU</div>
            <div className="text-lg sm:text-3xl font-bold text-port-text font-mono">{formatPercent(totalCpu)}</div>
          </div>
          <Cpu size={20} className="sm:w-8 sm:h-8 text-port-accent" />
        </div>
        <div className="bg-port-card border border-port-border rounded-lg sm:rounded-xl p-2 sm:p-5 flex items-center justify-between">
          <div>
            <div className="text-port-text-muted text-[10px] sm:text-sm mb-0.5 sm:mb-1">Memory</div>
            <div className="text-lg sm:text-3xl font-bold text-port-text font-mono">{formatPercent(totalMemory)}</div>
          </div>
          <MemoryStick size={20} className="sm:w-8 sm:h-8 text-port-success" />
        </div>
      </div>

      {/* Running Processes */}
      <div className="bg-port-card border border-port-border rounded-lg sm:rounded-xl">
        <div className="px-3 sm:px-6 py-3 sm:py-4 border-b border-port-border">
          <h2 className="text-base sm:text-lg font-semibold text-port-text">Running Processes</h2>
        </div>

        {/* Mobile Card View */}
        <div className="sm:hidden divide-y divide-port-border" data-testid="mobile-agents-list">
          {agents.map(agent => (
            <div key={agent.pid} className="p-3">
              {/* Top row: Identity + metadata on left, Kill button on right */}
              <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
                <div className="min-w-0 flex-1 overflow-hidden space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                    <span className="font-mono text-port-text text-sm break-words min-w-0">{agent.agentName.toLowerCase()}</span>
                    {agent.source === 'cos' && (
                      <span className="px-1.5 py-0.5 text-[10px] bg-port-accent-2/20 text-port-accent-2 rounded shrink-0">{WORKSPACES.chiefOfStaff.label}</span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    <span className="text-port-text-muted">#{agent.pid}</span>
                    {agent.runtimeFormatted && (
                      <span className="font-mono text-port-accent whitespace-nowrap">{agent.runtimeFormatted}</span>
                    )}
                  </div>
                </div>
                <AgentKillButton agent={agent} killing={killing[agent.pid]} confirmation={confirmation} onKill={handleKill} />
              </div>
              {/* Stats row: CPU & Memory */}
              <div className="flex items-center gap-4 text-xs">
                <div className="flex items-center gap-1">
                  <span className="text-port-text-muted">CPU</span>
                  <span className="font-mono text-port-success">{formatPercent(agent.cpu)}</span>
                </div>
                <div className="flex items-center gap-1">
                  <span className="text-port-text-muted">Mem</span>
                  <span className="font-mono text-port-accent">{formatPercent(agent.memory)}</span>
                </div>
              </div>
              <button
                type="button"
                aria-expanded={expandedPid === agent.pid}
                onClick={() => toggleExpand(agent.pid)}
                className="mt-2 pointer-coarse:min-h-11 inline-flex items-center text-xs text-port-text-muted hover:text-port-text gap-1"
              >
                <span className={`inline-block transition-transform ${expandedPid === agent.pid ? 'rotate-90' : ''}`} aria-hidden="true">▶</span>
                {expandedPid === agent.pid ? 'Hide details' : 'Show details'}
              </button>
              {expandedPid === agent.pid && (
                <div className="mt-3 pt-3 border-t border-port-border space-y-3">
                  <AgentExpandedDetails agent={agent} compact />
                </div>
              )}
            </div>
          ))}
          {agents.length === 0 && (
            <div className="px-3 py-8 text-center text-port-text-muted text-sm">
              No AI agents currently running
            </div>
          )}
        </div>

        {/* Desktop Table View */}
        <div className="hidden sm:block overflow-x-auto">
        <table className="w-full min-w-[600px]" aria-label="Running AI agents">
          <thead>
            <tr className="border-b border-port-border">
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted w-8">
                <span className="sr-only">Details</span>
              </th>
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted">{PROCESS_COPY.processId}</th>
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted">Runtime</th>
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted">CPU %</th>
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted">Memory %</th>
              <th scope="col" className="px-4 py-4 text-left text-sm font-semibold text-port-text-muted">Command</th>
              <th scope="col" className="px-4 py-4 text-center text-sm font-semibold text-port-text-muted">Actions</th>
            </tr>
          </thead>
          <tbody>
            {agents.map(agent => (
              <Fragment key={agent.pid}>
                <tr className="border-b border-port-border/50 hover:bg-port-border/20">
                  <td className="px-1 py-4 sm:px-4">
                    <button
                      onClick={() => toggleExpand(agent.pid)}
                      aria-expanded={expandedPid === agent.pid}
                      aria-label={`${expandedPid === agent.pid ? 'Collapse' : 'Expand'} details for agent ${agent.pid}`}
                      className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 text-port-text-muted hover:text-port-text transition-transform"
                    >
                      <span className={`inline-block transition-transform ${expandedPid === agent.pid ? 'rotate-90' : ''}`} aria-hidden="true">▶</span>
                    </button>
                  </td>
                  <td className="px-4 py-4 font-mono text-port-text">{agent.pid}</td>
                  <td className="px-4 py-4 font-mono text-port-accent">{agent.runtimeFormatted}</td>
                  <td className="px-4 py-4 font-mono text-port-success">{formatPercent(agent.cpu)}</td>
                  <td className="px-4 py-4 font-mono text-port-accent">{formatPercent(agent.memory)}</td>
                  <td className="px-4 py-4 font-mono text-port-text/85">
                    {agent.agentName.toLowerCase()}
                    {agent.source === 'cos' && (
                      <span className="ml-2 px-1.5 py-0.5 text-[10px] bg-port-accent-2/20 text-port-accent-2 rounded">{WORKSPACES.chiefOfStaff.label}</span>
                    )}
                  </td>
                  <td className="px-4 py-4 text-center">
                    <AgentKillButton agent={agent} killing={killing[agent.pid]} confirmation={confirmation} onKill={handleKill} />
                  </td>
                </tr>
                {expandedPid === agent.pid && (
                  <tr>
                    <td colSpan={7} className="p-0">
                      <div className="bg-port-bg border-t border-port-border">
                        <div className="px-3 sm:px-6 py-4 space-y-4">
                          <AgentExpandedDetails agent={agent} />
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {agents.length === 0 && (
              <tr>
                <td colSpan={7} className="px-6 py-12 text-center text-port-text-muted">
                  No AI agents currently running
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
      </div>
      </>}
    </div>
  );
}

export default AgentsPage;
