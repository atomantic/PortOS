import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import useConfirmDelete from '../hooks/useConfirmDelete';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { useState, useEffect, useRef, useCallback, useId } from 'react';
import { RefreshCw, Play, Square, Trash2, Plus, Clock, Zap, ChevronDown, ChevronRight, Pencil, Bot, AlertCircle, CheckCircle } from '../components/icons';
import {
  createLoop,
  updateLoop,
  stopLoop,
  resumeLoop,
  triggerLoop,
  deleteLoop,
  getLoops,
  getLoopProviders,
} from '../services/apiLoops.js';
import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import toast from '../components/ui/Toast';
import { FormField } from '../components/ui/FormField';
import { timeAgo } from '../components/feature-agents/constants';
import { formatCount, formatDurationMs } from '../lib/formatters';
import BrailleSpinner from '../components/BrailleSpinner';
import { useSocketResource } from '../hooks/useSocketResource';
import useStickToBottom from '../hooks/useStickToBottom';
import { entryKey } from '../lib/entryKey';
import EmptyState from '../components/EmptyState';
import ListLoadError from '../components/ui/ListLoadError';
import ProviderModelSelector from '../components/ProviderModelSelector';
import InlineStatus from '../components/ui/InlineStatus';
import useSwapFocus from '../hooks/useSwapFocus.js';

function formatLoopInterval(ms) {
  const formatted = formatDurationMs(ms);
  return formatted.replace(/\s+0\s*(?:ms|s|m|h|d)$/, '');
}

function formatCustomInterval(ms) {
  for (const [unit, multiplier] of [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1_000]]) {
    if (ms % multiplier === 0) return `${ms / multiplier}${unit}`;
  }
  return `${ms}ms`;
}

const INTERVAL_PRESETS = [
  { value: '30s', ms: 30_000 },
  { value: '1m', ms: 60_000 },
  { value: '5m', ms: 300_000 },
  { value: '10m', ms: 600_000 },
  { value: '30m', ms: 1_800_000 },
  { value: '1h', ms: 3_600_000 },
];

function StatusBadge({ loop }) {
  if (loop.isExecuting) return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-port-accent/20 text-port-accent">
      <BrailleSpinner /> Running
    </span>
  );
  if (loop.isRunning) return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-port-success/20 text-port-success">
      <Clock size={12} /> Active
    </span>
  );
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-gray-500/20 text-gray-400">
      <Square size={12} /> Stopped
    </span>
  );
}

function LoopForm({ loop, providers, onSave, onClose, onCreated, promptRef }) {
  const editing = Boolean(loop);
  const [initial] = useState(() => ({
    prompt: loop?.prompt ?? '',
    interval: loop ? INTERVAL_PRESETS.find(preset => preset.ms === loop.intervalMs)?.value ?? formatCustomInterval(loop.intervalMs) : '10m',
    name: loop?.name ?? '',
    cwd: loop?.cwd ?? '',
    providerId: loop?.providerId ?? '',
    timeout: loop?.timeout == null ? '' : String(loop.timeout / 60_000),
  }));
  const [prompt, setPrompt] = useState(initial.prompt);
  const [intervalPreset, setIntervalPreset] = useState(initial.interval);
  const [customInterval, setCustomInterval] = useState(() => (
    INTERVAL_PRESETS.some(preset => preset.value === initial.interval) ? '' : initial.interval
  ));
  const [name, setName] = useState(initial.name);
  const [providerId, setProviderId] = useState(initial.providerId);
  const [cwd, setCwd] = useState(initial.cwd);
  const [timeoutMinutes, setTimeoutMinutes] = useState(initial.timeout);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(editing);
  const customIntervalId = useId();
  const titleId = useId();
  const interval = customInterval || intervalPreset;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!prompt.trim() || saving) return;
    const draft = { prompt, interval, name, cwd, providerId, timeout: timeoutMinutes };
    const timeout = timeoutMinutes === '' ? null : Math.round(Number(timeoutMinutes) * 60_000);
    const values = { prompt, interval, name: name.trim(), cwd: cwd.trim() || null, providerId: providerId || null, timeout };
    setSaving(true);
    try {
      if (editing) {
        const patch = Object.fromEntries(Object.entries(values).filter(([key]) => draft[key] !== initial[key]));
        if (Object.keys(patch).length) await onSave(loop.id, patch);
        onClose();
      } else {
        await createLoop({
          ...values,
          name: values.name || undefined,
          cwd: values.cwd ?? undefined,
          providerId: values.providerId ?? undefined,
          timeout: values.timeout ?? undefined,
        });
        setPrompt('');
        setName('');
        setCwd('');
        setTimeoutMinutes('');
        setCustomInterval('');
        onCreated();
      }
    } catch {
      // The API wrapper already shows the error. Keep the form open for correction.
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} aria-labelledby={titleId} className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
      <div className="flex items-center gap-2 mb-2">
        {editing ? <Pencil size={16} className="text-port-accent" /> : <Plus size={16} className="text-port-accent" />}
        <h2 id={titleId} className="text-sm font-medium text-gray-200">{editing ? 'Edit Loop' : 'New Loop'}</h2>
      </div>

      <fieldset disabled={saving} className="min-w-0 space-y-3">
        <textarea
          ref={promptRef}
          aria-label="Loop prompt"
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          placeholder="What should this loop do? e.g., check if the deployment finished and report status"
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-gray-200 placeholder-gray-500 resize-y min-h-[60px]"
          rows={2}
        />

        <div className="flex flex-wrap gap-3 items-end">
          <div>
            <label htmlFor={customIntervalId} className="block text-xs text-gray-400 mb-1">Interval</label>
            <div className="flex flex-wrap gap-1">
              {INTERVAL_PRESETS.map(p => (
                <button
                  key={p.value}
                  type="button"
                  aria-pressed={interval === p.value}
                  onClick={() => { setIntervalPreset(p.value); setCustomInterval(''); }}
                  className={`px-2 py-1 text-xs rounded border ${
                    interval === p.value
                      ? 'border-port-accent bg-port-accent/20 text-port-accent'
                      : 'border-port-border text-gray-400 hover:border-gray-500'
                  }`}
                >
                  {p.value}
                </button>
              ))}
              <input
                id={customIntervalId}
                type="text"
                value={customInterval}
                onChange={e => setCustomInterval(e.target.value)}
                placeholder="custom"
                className="w-24 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600"
              />
            </div>
            <p className="mt-1 text-xs text-gray-500">e.g. 45s, 15m, 2h, 1d</p>
          </div>

          <div className="flex-1 min-w-[150px]">
            <ProviderModelSelector
              label="AI Provider"
              providers={providers}
              selectedProviderId={providerId}
              emptyProviderOption="Active provider (default)"
              onProviderChange={setProviderId}
            />
          </div>

          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            className="px-2 py-1 border border-port-border rounded text-xs text-gray-400 hover:text-gray-300 flex items-center gap-1"
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Advanced
          </button>
        </div>

        {expanded && (
          <div className="flex flex-wrap gap-3">
            <FormField className="flex-1 min-w-[200px]" label="Name (optional)" labelClassName="block text-xs text-gray-400 mb-1">
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="Loop name for display"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600"
              />
            </FormField>
            <FormField className="flex-1 min-w-[200px]" label="Working Directory (optional)" labelClassName="block text-xs text-gray-400 mb-1">
              <input
                type="text"
                value={cwd}
                onChange={e => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600"
              />
            </FormField>
            <FormField label="Timeout (minutes)" hint="Up to 60 minutes. Leave blank for the 5-minute default." labelClassName="block text-xs text-gray-400 mb-1">
              <input
                type="number"
                step="any"
                max={Math.max(60, Number(initial.timeout))}
                value={timeoutMinutes}
                onChange={e => setTimeoutMinutes(e.target.value)}
                placeholder="5"
                className="w-24 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600"
              />
            </FormField>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={!prompt.trim() || saving}
            className="port-btn port-btn-primary flex gap-2"
          >
            {saving ? <BrailleSpinner /> : !editing && <Play size={14} />}
            {editing ? 'Save' : 'Start Loop'}
          </button>
          {editing && (
            <button type="button" onClick={onClose} className="px-4 py-1.5 border border-port-border rounded text-sm text-gray-300 hover:bg-port-border">
              Cancel
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function LoopCard({ loop, providers, onSave, onAction, pending, expandedId, onToggle }) {
  const [editing, setEditing] = useState(false);
  const runRef = useSwapFocus(loop.isRunning);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const outputRef = useRef(null);
  const [liveOutput, setLiveOutput] = useState([]);
  const expanded = expandedId === loop.id;
  const actionDisabled = pending || editing;

  useEffect(() => {
    const appendOutput = (entry) => {
      setLiveOutput(prev => {
        const next = [...prev, entry];
        return next.length > 200 ? next.slice(-200) : next;
      });
    };

    const handleOutput = (data) => {
      if (data.id !== loop.id) return;
      appendOutput({ line: data.line, timestamp: data.timestamp });
    };
    const handleComplete = (data) => {
      if (data.id !== loop.id) return;
      appendOutput({ line: `--- Iteration ${data.iteration} complete (exit ${data.exitCode}) ---`, timestamp: data.timestamp, system: true });
    };
    const handleStart = (data) => {
      if (data.id !== loop.id) return;
      appendOutput({ line: `--- Iteration ${data.iteration} starting ---`, timestamp: data.timestamp, system: true });
    };
    const handleError = (data) => {
      if (data.id !== loop.id) return;
      appendOutput({ line: `--- Error: ${data.error} ---`, timestamp: data.timestamp, system: true, error: true });
    };

    const stopLoopOutput = subscribeSocketEvent('loop:output', handleOutput);
    const stopIterationComplete = subscribeSocketEvent('loop:iteration:complete', handleComplete);
    const stopIterationStart = subscribeSocketEvent('loop:iteration:start', handleStart);
    const stopIterationError = subscribeSocketEvent('loop:iteration:error', handleError);
    return () => {
      stopLoopOutput();
      stopIterationComplete();
      stopIterationStart();
      stopIterationError();
    };
  }, [loop.id]);

  useStickToBottom(outputRef, { enabled: expanded, revision: liveOutput });

  return (
    <div className="bg-port-card border border-port-border rounded-lg overflow-hidden">
      <div className="relative isolate flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-port-bg/50">
        <button
          type="button"
          className="absolute inset-0 z-0 h-full w-full rounded focus-visible:-outline-offset-2!"
          onClick={() => onToggle(loop.id)}
          aria-expanded={expanded}
          aria-label={loop.name}
        />
        <div className="flex-1 min-w-0 @container/card">
          <div className="min-w-0">
            <span className="block text-sm font-medium text-gray-200 line-clamp-2 break-words" style={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }} title={loop.name}>{loop.name}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1">
            <StatusBadge loop={loop} />
            <span className="text-xs text-gray-500">every {formatLoopInterval(loop.intervalMs)}</span>
          </div>
          <div className="flex items-center gap-3 mt-0.5 text-xs text-gray-500">
            <span>#{loop.currentIteration || 0} iterations</span>
            <span>last: {loop.lastRun ? timeAgo(new Date(loop.lastRun).toISOString()) : 'never'}</span>
            {loop.providerId && <span className="flex items-center gap-1"><Bot size={10} /> {loop.providerId}</span>}
          </div>
        </div>

        <div className="relative z-10 flex flex-wrap items-center gap-2 pointer-events-none [&_button]:pointer-events-auto @min-[12rem]/card:ml-auto @max-[12rem]/card:w-full @max-[12rem]/card:justify-start">
          <button type="button" disabled={actionDisabled} onClick={() => setEditing(true)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-border text-gray-400 hover:text-port-accent disabled:opacity-50 disabled:cursor-not-allowed" title="Edit" aria-label="Edit">
            <Pencil size={14} />
          </button>
          {loop.isRunning ? (
            <>
              <button type="button" disabled={actionDisabled || loop.isExecuting} onClick={() => onAction('trigger', loop.id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-border text-gray-400 hover:text-port-accent disabled:opacity-50 disabled:cursor-not-allowed" title={loop.isExecuting ? 'An iteration is running' : 'Run now'} aria-label="Run now">
                <Zap size={14} />
              </button>
              <button ref={runRef} type="button" disabled={actionDisabled} onClick={() => onAction('stop', loop.id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-border text-gray-400 hover:text-port-warning disabled:opacity-50 disabled:cursor-not-allowed" title="Stop" aria-label="Stop">
                <Square size={14} />
              </button>
            </>
          ) : (
            <button ref={runRef} type="button" disabled={actionDisabled} onClick={() => onAction('resume', loop.id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-border text-gray-400 hover:text-port-success disabled:opacity-50 disabled:cursor-not-allowed" title="Resume" aria-label="Resume">
              <Play size={14} />
            </button>
          )}
          {isConfirming(loop.id) ? (
            <ConfirmButtonPair
              prompt="Delete loop?"
              onConfirm={() => confirmDelete(() => onAction('delete', loop.id))}
              busy={actionDisabled}
              onCancel={cancelDelete}
              className="flex-wrap"
            />
          ) : (
            <button type="button" disabled={actionDisabled} onClick={() => requestDelete(loop.id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-border text-gray-400 hover:text-port-error disabled:opacity-50 disabled:cursor-not-allowed" title="Delete" aria-label="Delete">
              <Trash2 size={14} />
            </button>
          )}
          {expanded ? <ChevronDown size={14} className="text-gray-500" /> : <ChevronRight size={14} className="text-gray-500" />}
        </div>
      </div>

      {editing && <LoopForm loop={loop} providers={providers} onSave={onSave} onClose={() => setEditing(false)} />}

      {expanded && (
        <div className="border-t border-port-border">
          <div className="px-4 py-2 bg-port-bg/30">
            <div className="text-xs text-gray-500 mb-1">Prompt</div>
            <pre className="text-xs text-gray-300 whitespace-pre-wrap break-words font-mono">{loop.prompt}</pre>
          </div>

          {loop.history?.length > 0 && (
            <div className="px-4 py-2 border-t border-port-border/50">
              <div className="text-xs text-gray-500 mb-1">Recent Iterations</div>
              <div className="space-y-1 max-h-32 overflow-y-auto">
                {loop.history.slice(-5).reverse().map((h, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs">
                    {h.success ? <CheckCircle size={10} className="text-port-success" /> : <AlertCircle size={10} className="text-port-error" />}
                    <span className="text-gray-400">#{h.iteration}</span>
                    <span className="text-gray-500">{h.duration ? `${(h.duration / 1000).toFixed(1)}s` : ''}</span>
                    <span className="text-gray-500">{h.provider}</span>
                    <span className="text-gray-600 truncate flex-1">{h.summary?.slice(0, 80)}</span>
                    <span className="text-gray-600">{timeAgo(new Date(h.timestamp).toISOString())}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="border-t border-port-border/50">
            <div className="px-4 py-1 text-xs text-gray-500 flex items-center gap-2">
              Live Output
              {loop.isExecuting && <BrailleSpinner />}
              {liveOutput.length > 0 && (
                <button onClick={() => setLiveOutput([])} className="ml-auto text-gray-600 hover:text-gray-400 text-xs">clear</button>
              )}
            </div>
            <div
              ref={outputRef}
              data-scroll-restore="off"
              className="px-4 py-2 max-h-64 overflow-y-auto bg-port-bg/50 font-mono text-xs leading-relaxed"
            >
              {liveOutput.length === 0 ? (
                <div className="text-gray-600 italic">Waiting for output...</div>
              ) : (
                liveOutput.map(entry => (
                  <div
                    key={entryKey(entry)}
                    className={
                      entry.system
                        ? entry.error ? 'text-port-error' : 'text-gray-500 italic'
                        : 'text-gray-300'
                    }
                  >
                    {entry.line}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const ACTION_MAP = {
  stop: { fn: stopLoop, msg: 'Loop stopped' },
  resume: { fn: resumeLoop, msg: 'Loop resumed' },
  trigger: { fn: triggerLoop, msg: 'Iteration triggered' },
  delete: { fn: deleteLoop, msg: 'Loop deleted' },
};

const LOOP_EVENTS = [
  'loop:created', 'loop:stopped', 'loop:resumed', 'loop:deleted', 'loop:updated',
  'loop:iteration:start', 'loop:iteration:complete', 'loop:iteration:error',
];

function LoopsContent() {
  // The create form is always on screen above the list, so the empty state's
  // call to action focuses its prompt field rather than opening anything.
  const promptRef = useRef(null);
  const [providers, setProviders] = useState([]);
  const [expandedId, setExpandedId] = useState(null);
  const [pendingLoopIds, setPendingLoopIds] = useState(() => new Set());
  const loadLoops = useCallback(() => getLoops({ silent: true }), []);
  const { data, loading, error, refetch: fetchLoops, updateData } = useSocketResource(loadLoops, {
    namespace: 'loops', events: LOOP_EVENTS,
  });
  const loops = data ?? [];

  useEffect(() => {
    let active = true;
    getLoopProviders({ silent: true }).then(data => {
      if (active) setProviders(data.providers || []);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const handleAction = async (action, id) => {
    const entry = ACTION_MAP[action];
    if (!entry || pendingLoopIds.has(id)) return;
    setPendingLoopIds(prev => new Set(prev).add(id));
    try {
      await entry.fn(id);
    } catch {
      return;
    } finally {
      setPendingLoopIds(prev => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
    toast.success(entry.msg);
  };

  const saveLoop = async (id, patch) => {
    const updated = await updateLoop(id, patch);
    updateData(previous => previous.map(loop => loop.id === id ? updated : loop), { reconcilePending: true });
    toast.success('Loop updated');
  };

  const runningCount = loops.filter(l => l.isRunning).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs text-gray-500 mt-0.5">
            Recurring AI tasks — like Claude Code's /loop, for any AI provider
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-gray-400">
          {runningCount > 0 && <span className="text-port-success">{formatCount(runningCount)} active</span>}
          <span>{formatCount(loops.length)} total</span>
          <button onClick={fetchLoops} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded hover:bg-port-border" title="Refresh" aria-label="Refresh">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {data !== null && <LoopForm providers={providers} onCreated={fetchLoops} promptRef={promptRef} />}

      {loading ? (
        <InlineStatus as="div" iconSize={20} className="flex items-center justify-center py-12 text-gray-500">Loading loops...</InlineStatus>
      ) : error && data === null ? (
        <ListLoadError what="loops" error={error} onRetry={fetchLoops} />
      ) : (
        <>
          {error && <ListLoadError what="loops" error={error} onRetry={fetchLoops} />}
          {loops.length === 0 ? (
            <EmptyState
              icon={RefreshCw}
              title="No loops yet"
              message="A loop re-runs one prompt on a schedule with any AI provider. Describe the first one in the form above."
              actionLabel="Describe your first loop"
              onAction={() => promptRef.current?.focus()}
            />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4 items-start">
              {loops.map(loop => (
                <LoopCard
                  key={loop.id}
                  loop={loop}
                  providers={providers}
                  onSave={saveLoop}
                  onAction={handleAction}
                  pending={pendingLoopIds.has(loop.id)}
                  expandedId={expandedId}
                  onToggle={id => setExpandedId(prev => prev === id ? null : id)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function Loops() {
  return (
    <PageLayout header={<PageHeader icon={RefreshCw} title="Loops" />}>
      <LoopsContent />
    </PageLayout>
  );
}
