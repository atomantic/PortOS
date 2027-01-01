import { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { Terminal, RefreshCw } from '../icons';
import { agentPath } from '../cos/crossLinks.js';
import { getFeatureAgentOutput } from '../../services/apiAgents.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import useStickToBottom from '../../hooks/useStickToBottom';
import { entryKey } from '../../lib/entryKey';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';

const MAX_LIVE_LINES = 500;
const NO_LINES = [];

// The snapshot is the transcript tail the server reads from output.txt, which
// drops blank lines; live lines keep them. Find the longest suffix of the
// snapshot that equals a prefix of the live lines (comparing non-blank lines
// only) and append the live lines after that overlap.
function mergeSnapshotWithLive(snapshot, live) {
  const liveNonBlank = [];
  live.forEach((text, index) => { if (text.trim()) liveNonBlank.push(index); });
  for (let k = Math.min(snapshot.length, liveNonBlank.length); k > 0; k -= 1) {
    const overlaps = liveNonBlank.slice(0, k).every((liveIndex, j) => live[liveIndex] === snapshot[snapshot.length - k + j]);
    if (overlaps) return [...snapshot, ...live.slice(liveNonBlank[k - 1] + 1)];
  }
  return [...snapshot, ...live];
}

export default function OutputTab({ agent }) {
  const [lines, setLines] = useState(NO_LINES);
  const [agentId, setAgentId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const outputRef = useRef(null);
  // Monotonic request counter: only the most recently issued fetch may write
  // state. An effect-local `cancelled` flag can't cover this, because the
  // refresh button fires outside the effect — and comparing agent ids alone
  // wouldn't either, since two fetches for the *same* agent (a run starting,
  // or a second refresh click) can still resolve out of order and repaint an
  // older run's output.
  const requestSeqRef = useRef(0);
  // Live lines received since the newest request started, or null when none
  // is in flight. A snapshot can already contain some of them, so the response
  // merges the two rather than replacing the lines.
  const liveSinceRequestRef = useRef(null);

  // `runId` is the live run being shown (null when idle). A snapshot for any
  // other run is dropped, so it cannot replace the current run's lines.
  const loadOutput = useCallback((id, runId) => {
    const seq = ++requestSeqRef.current;
    liveSinceRequestRef.current = [];
    setLoading(true);
    setError(null);
    getFeatureAgentOutput(id, { silent: true }).then(data => {
      if (seq !== requestSeqRef.current) return;
      setLoading(false);
      const live = liveSinceRequestRef.current ?? NO_LINES;
      liveSinceRequestRef.current = null;
      if (!data?.agentId || (runId && data.agentId !== runId)) return;
      setAgentId(data.agentId);
      // An empty snapshot means the transcript isn't flushed yet. Live lines already on screen stay.
      if (!data.output) return;
      const snapshot = data.output.replace(/\n$/, '').split('\n');
      setLines(mergeSnapshotWithLive(snapshot, live).slice(-MAX_LIVE_LINES).map(text => ({ text })));
    }).catch(err => {
      if (seq !== requestSeqRef.current) return;
      liveSinceRequestRef.current = null;
      setLoading(false);
      setError(err instanceof Error ? err : new Error(typeof err === 'string' && err ? err : (err?.message || 'Failed to load output')));
    });
  }, []);

  // Drop the previous agent's output the moment the selection changes —
  // otherwise it lingers until the new fetch lands and reads as though the
  // newly selected agent had already produced it.
  useEffect(() => {
    setLines(NO_LINES);
    setAgentId(null);
    setError(null);
    setLoading(true);
  }, [agent.id]);

  // A new run starts with an empty transcript. A queued task id can be
  // replaced by the live agent id, so this clears on each new truthy id. The
  // handler only accepts lines for the current id, so no line of the running
  // one is lost. Completion (`currentAgentId` -> null) keeps the finished run visible.
  useEffect(() => {
    if (agent.currentAgentId) setLines(NO_LINES);
  }, [agent.currentAgentId]);

  useEffect(() => {
    loadOutput(agent.id, agent.currentAgentId);

    const handler = (data) => {
      if (data.agentId === agent.currentAgentId && typeof data.line === 'string') {
        liveSinceRequestRef.current?.push(data.line);
        setLines(prev => [...prev, { text: data.line }].slice(-MAX_LIVE_LINES));
      }
    };
    const stopAgentOutput = subscribeSocketEvent('cos:agent:output', handler);

    return () => {
      requestSeqRef.current += 1;
      stopAgentOutput();
    };
  }, [agent.id, agent.currentAgentId, loadOutput]);

  const shown = Boolean(agent.currentAgentId) || lines.length > 0;
  useStickToBottom(outputRef, { enabled: shown && agent.id, revision: lines });

  if (!shown) {
    if (loading) {
      return (
        <div className="flex items-center justify-center h-32">
          <BrailleSpinner text="Loading output" />
        </div>
      );
    }

    if (error) {
      return (
        <ListLoadError
          what="output"
          error={error}
          retrying={loading}
          onRetry={() => loadOutput(agent.id, agent.currentAgentId)}
        />
      );
    }

    return (
      <div className="text-center py-16">
        <Terminal size={48} className="mx-auto text-port-text-subtle mb-4" />
        <h2 className="text-lg font-medium text-port-text-muted mb-2">No Active Run</h2>
        <p className="text-sm text-port-text-subtle">Output will appear here when the agent is running.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-sm text-port-text-muted">
          {agent.currentAgentId ? (
            <span className="text-port-success">Running: <Link to={agentPath(agent.currentAgentId)} className="underline">{agent.currentAgentId}</Link></span>
          ) : (
            <span>Last run output{agentId ? <> (<Link to={agentPath(agentId)} className="underline">{agentId}</Link>)</> : ''}</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => loadOutput(agent.id, agent.currentAgentId)}
          disabled={loading}
          aria-busy={loading}
          aria-label="Refresh output"
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text hover:bg-port-border/50 rounded transition-colors disabled:opacity-50"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
        </button>
      </div>
      {error && (
        <ListLoadError
          what="output"
          verb="refresh"
          error={error}
          retrying={loading}
          onRetry={() => loadOutput(agent.id, agent.currentAgentId)}
        />
      )}
      <div ref={outputRef} data-scroll-restore="off" className="bg-port-bg border border-port-border rounded-lg p-4 font-mono text-xs text-port-text max-h-[600px] overflow-auto whitespace-pre-wrap">
        {lines.length === 0 && 'No output yet...'}
        {/* The newline keeps the height of a blank line. */}
        {lines.map(line => <div key={entryKey(line)}>{`${line.text}\n`}</div>)}
      </div>
    </div>
  );
}
