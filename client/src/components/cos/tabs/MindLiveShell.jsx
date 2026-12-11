/**
 * Live terminal for a Persistent Mind call running on an interactive TUI
 * provider: attaches to the run's shell session, streams its output and sends
 * keystrokes back, so the operator can watch and steer the provider in place.
 */
import { useEffect, useRef, useState } from 'react';
import { useSocket } from '../../../hooks/useSocket';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { Link } from '../../../lib/router/index.js';
import { fitTerminal } from '../../../lib/terminalFit';
import { ExternalLink, SquareTerminal } from '../../icons';
import { createShellTerminal } from '../../shell/createShellTerminal';

export default function MindLiveShell({ sessionId }) {
  const socket = useSocket();
  const containerRef = useRef(null);
  const [status, setStatus] = useState('connecting');

  useEffect(() => {
    if (!socket || !sessionId || !containerRef.current) return undefined;
    const term = createShellTerminal(containerRef.current, { fontSize: 12 });
    const ours = (payload) => payload?.sessionId === sessionId;
    const resize = () => {
      fitTerminal(term);
      socket.emit('shell:resize', { sessionId, cols: term.cols, rows: term.rows });
    };
    const attach = () => {
      setStatus('connecting');
      socket.emit('shell:attach', { sessionId });
    };
    const stops = [
      subscribeSocketEvent('shell:attached', (payload) => {
        if (!ours(payload)) return;
        term.reset();
        if (payload.bufferedOutput) term.write(payload.bufferedOutput);
        setStatus('live');
        resize();
      }, socket),
      subscribeSocketEvent('shell:output', (payload) => {
        if (ours(payload)) term.write(payload.data);
      }, socket),
      subscribeSocketEvent('shell:exit', (payload) => {
        if (ours(payload)) setStatus('ended');
      }, socket),
      subscribeSocketEvent('shell:detached', (payload) => {
        if (ours(payload)) setStatus('elsewhere');
      }, socket),
      subscribeSocketEvent('shell:error', (payload) => {
        if (ours(payload)) setStatus('ended');
      }, socket),
      // A reconnect gets a new socket id, which the server no longer binds.
      subscribeSocketEvent('connect', attach, socket),
    ];
    const input = term.onData((data) => socket.emit('shell:input', { sessionId, data }));
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => resize()) : null;
    observer?.observe(containerRef.current);
    attach();
    return () => {
      observer?.disconnect();
      input.dispose();
      for (const stop of stops) stop();
      if (socket.connected) socket.emit('shell:release-views');
      term.dispose();
    };
  }, [socket, sessionId]);

  const note = status === 'elsewhere' ? 'Open in another view'
    : status === 'ended' ? 'Terminal closed'
      : status === 'connecting' ? 'Connecting…' : 'Live';
  return (
    <section aria-label="Live provider terminal" className="shrink-0 border-t border-port-border bg-port-bg/60 px-3 py-2 sm:px-4">
      <div className="mb-1.5 flex items-center gap-2 text-[11px] text-port-text-muted">
        <SquareTerminal size={13} aria-hidden="true" />
        <span className="font-medium text-port-text">Provider terminal</span>
        <span role="status">{note}</span>
        <Link to={`/shell/${encodeURIComponent(sessionId)}`} className="ml-auto inline-flex items-center gap-1 text-port-accent hover:underline">
          <ExternalLink size={11} aria-hidden="true" /> Full screen
        </Link>
      </div>
      <div ref={containerRef} className="h-56 overflow-hidden rounded border border-port-border sm:h-72" />
    </section>
  );
}
