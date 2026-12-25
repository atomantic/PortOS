import { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { Terminal, RefreshCw } from '../icons';
import { agentPath } from '../cos/crossLinks.js';
import { getFeatureAgentOutput } from '../../services/apiAgents.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import useStickToBottom from '../../hooks/useStickToBottom';
import { entryKey } from '../../lib/entryKey';

const MAX_LIVE_LINES = 500;
const NO_LINES = [];
const toLines = output => (output ? output.replace(/\n$/, '').split('\n').map(text => ({ text })) : NO_LINES);

export default function OutputTab({ agent }) {
  const [lines, setLines] = useState(NO_LINES);
  const [agentId, setAgentId] = useState(null);
  const outputRef = useRef(null);
  // Monotonic request counter: only the most recently issued fetch may write
  // state. An effect-local `cancelled` flag can't cover this, because the
  // refresh button fires outside the effect — and comparing agent ids alone
  // wouldn't either, since two fetches for the *same* agent (a run starting,
  // or a second refresh click) can still resolve out of order and repaint an
  // older run's output.
  const requestSeqRef = useRef(0);

  const loadOutput = useCallback((id) => {
    const seq = ++requestSeqRef.current;
    getFeatureAgentOutput(id, { silent: true }).then(data => {
      if (seq !== requestSeqRef.current || !data) return;
      setLines(toLines(data.output));
      setAgentId(data.agentId);
    }).catch(() => {});
  }, []);

  // Drop the previous agent's output the moment the selection changes —
  // otherwise it lingers until the new fetch lands and reads as though the
  // newly selected agent had already produced it. Keyed on `agent.id` alone so
  // a run starting (`currentAgentId` change) doesn't wipe streamed output.
  useEffect(() => {
    setLines(NO_LINES);
    setAgentId(null);
  }, [agent.id]);

  useEffect(() => {
    loadOutput(agent.id);

    const handler = (data) => {
      if (data.agentId === agent.currentAgentId && data.line) {
        setLines(prev => [...prev, { text: data.line }].slice(-MAX_LIVE_LINES));
      }
    };
    const stopAgentOutput = subscribeSocketEvent('cos:agent:output', handler);

    return () => {
      stopAgentOutput();
    };
  }, [agent.id, agent.currentAgentId, loadOutput]);

  const shown = Boolean(agent.currentAgentId) || lines.length > 0;
  useStickToBottom(outputRef, { enabled: shown && agent.id, revision: lines });

  if (!shown) {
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
          onClick={() => loadOutput(agent.id)}
          aria-label="Refresh output"
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text hover:bg-port-border/50 rounded transition-colors"
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <div ref={outputRef} data-scroll-restore="off" className="bg-port-bg border border-port-border rounded-lg p-4 font-mono text-xs text-port-text max-h-[600px] overflow-auto whitespace-pre-wrap">
        {lines.length === 0 && 'No output yet...'}
        {/* The newline keeps the height of a blank line. */}
        {lines.map(line => <div key={entryKey(line)}>{`${line.text}\n`}</div>)}
      </div>
    </div>
  );
}
