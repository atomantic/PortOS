import { Pause, Play, Square } from '../icons';
import { AGENT_STATES } from './constants';
import { formatClockTime } from '../../lib/formatters';
import { chipColors } from '../../lib/chipContrast';
import { useThemeContext } from '../ThemeContext';
import { daemonStatusLabel } from './StatusIndicator';
import { useCosEventLogs } from './cosLiveStore';

const TERM_TEXT = 'text-[var(--port-terminal-text)]';
const TERM_TEXT_DIM = 'text-[var(--port-terminal-text)]/75';
const TERM_TEXT_MUTED = 'text-[var(--port-terminal-text)]/55';
const TERM_TEXT_FAINT = 'text-[var(--port-terminal-text)]/40';

const LEVEL_COLORS = {
  info: 'text-port-accent',
  warn: 'text-port-warning',
  error: 'text-port-error',
  success: 'text-port-success',
  debug: TERM_TEXT_MUTED,
};

const LEVEL_PREFIXES = {
  info: 'ℹ️',
  warn: '⚠️',
  error: '❌',
  success: '✅',
  debug: '🔍',
};

function TerminalEventLogList({ eventLogs: eventLogsProp }) {
  const eventLogs = useCosEventLogs(eventLogsProp);
  return (
    <div className="hidden cos-wide:flex flex-1 min-w-0 mb-4 flex-col min-h-0">
      <div className={`${TERM_TEXT_MUTED} text-xs mb-1`}>// event_log</div>
      <div className="flex-1 min-w-0 bg-[var(--port-terminal-text)]/5 rounded p-2 overflow-y-auto scrollbar-hide">
        {(!eventLogs || eventLogs.length === 0) ? (
          <div className={`${TERM_TEXT_FAINT} text-xs`}>waiting for events...</div>
        ) : (
          eventLogs.slice(-20).reverse().map((log, i) => (
            <div key={i} className={`text-xs break-all ${LEVEL_COLORS[log.level] || TERM_TEXT_DIM} leading-relaxed`}>
              <span className={TERM_TEXT_FAINT}>{formatClockTime(log.timestamp, { hour12: false })}</span>
              {' '}
              <span className={LEVEL_COLORS[log.level]}>{LEVEL_PREFIXES[log.level] || '[LOG]'}</span>
              {' '}
              <span className={TERM_TEXT_DIM}>{log.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default function TerminalCoSPanel({ state, speaking, statusMessage, eventLogs, running, paused = false, onStart, onStop, onPause, onResume, pendingAction, stats }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const { theme } = useThemeContext();
  const isPaused = Boolean(running && paused);
  const pausedLabel = daemonStatusLabel(running, paused).toLowerCase();
  // `AGENT_STATES` is an intentional 7-way category palette tuned for near-black
  // surfaces, and this panel's is theme-following (`--port-terminal-bg`) — so
  // `thinking`'s amber renders at ~2.1:1 on a day theme. Grade it: hue stays
  // (that's what distinguishes the states), lightness moves until it clears AA.
  // Every theme's terminal surface is at least as favorable as the reference
  // surface `chipContrast` grades against, so the guarantee carries over.
  const asciiColor = chipColors(stateConfig.color, theme?.mode)?.color || stateConfig.color;

  // Terminal-style ASCII art for the character - alien design
  const terminalAscii = {
    sleeping: [
      '   ◊   ◊   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█z█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◇   ◇   ',
    ],
    thinking: [
      '   ?   ?   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█?█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◇   ◇   ',
    ],
    coding: [
      '   ⟨   ⟩   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█=█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◈   ◈   ',
    ],
    investigating: [
      '   ◎   ◎   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█◉█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◇   ◇   ',
    ],
    reviewing: [
      '   ✓   ✓   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█✓█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◈   ◈   ',
    ],
    planning: [
      '   ▪   ▪   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█▪█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◇   ◇   ',
    ],
    ideating: [
      '   ✧   ✧   ',
      '  ▐▛███▜▌  ',
      '  ▝▜█•█▛▘  ',
      '   /|  |\\  ',
      '    |  |   ',
      '   ◈   ◈   ',
    ]
  };

  const ascii = terminalAscii[state] || terminalAscii.sleeping;

  // Muted/secondary terminal text is a blend of the theme's --port-terminal-text
  // into --port-terminal-bg (via opacity) rather than a fixed gray, so it stays
  // legible whether the active theme's terminal surface is dark or light. Each
  // tier is written as a full literal class string (not built via concatenation)
  // so Tailwind's source scanner can find and generate it.
  const termText = TERM_TEXT;
  const termTextDim = TERM_TEXT_DIM;
  const termTextMuted = TERM_TEXT_MUTED;
  const termTextFaint = TERM_TEXT_FAINT;

  return (
    // Background + foreground are re-themed together onto the dedicated
    // --port-terminal-bg/--port-terminal-text tokens (tuned per-theme in
    // portosThemes.js) so the panel stays readable in light day themes
    // instead of rendering light-on-light. See #1909.
    <div className={`relative flex flex-col p-3 cos-wide:p-4 font-mono text-sm bg-[var(--port-terminal-bg)] ${termText} border-b cos-wide:border-b-0 cos-wide:border-r border-port-border shrink-0 cos-wide:h-full overflow-hidden cos-wide:overflow-y-auto scrollbar-hide max-h-[50vh] cos-wide:max-h-none`}>
      {/* Scanline effect */}
      <div
        className="absolute inset-0 pointer-events-none opacity-[0.02]"
        style={{
          background: 'repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(255,255,255,0.03) 2px, rgba(255,255,255,0.03) 4px)'
        }}
      />

      {/* Terminal header */}
      <div className="flex items-center gap-3 mb-2 cos-wide:mb-4 pb-2 border-b border-port-border">
        <div className="flex gap-1.5">
          <span className="w-2.5 h-2.5 cos-wide:w-3 cos-wide:h-3 rounded-full bg-port-error/80"></span>
          <span className="w-2.5 h-2.5 cos-wide:w-3 cos-wide:h-3 rounded-full bg-port-warning/80"></span>
          <span className="w-2.5 h-2.5 cos-wide:w-3 cos-wide:h-3 rounded-full bg-port-success/80"></span>
        </div>
        <span className={`${termTextMuted} text-xs`}>cos-terminal</span>
        {/* Mobile-only status indicator */}
        <div className="flex items-center gap-2 ml-auto cos-wide:hidden">
          <span className={`w-2 h-2 rounded-full ${isPaused ? 'bg-port-warning' : running ? 'bg-port-success animate-pulse' : 'bg-[var(--port-terminal-text)]/30'}`}></span>
          <span className={`text-xs ${isPaused ? 'text-port-warning' : running ? 'text-port-success' : termTextMuted}`}>
            {isPaused ? pausedLabel.toUpperCase() : running ? 'ACTIVE' : 'IDLE'}
          </span>
        </div>
      </div>

      {/* ASCII Art + Info + Controls in row on mobile */}
      <div className="flex items-center cos-wide:items-start gap-3 cos-wide:gap-4 mb-1 cos-wide:mb-4">
        {/* ASCII Art - smaller on mobile */}
        <div className="shrink-0 scale-75 cos-wide:scale-100 origin-top-left -mr-3 cos-wide:mr-0">
          {ascii.map((line, i) => (
            <div
              key={i}
              className={`whitespace-pre leading-tight text-xs cos-wide:text-sm ${speaking && [0, 1].includes(i) ? 'animate-pulse' : ''}`}
              style={{ color: asciiColor }}
            >
              {line}
            </div>
          ))}
        </div>
        <div className="flex flex-col text-xs pt-0 cos-wide:pt-1 flex-1 min-w-0">
          <span className={`${termText} font-bold text-xs cos-wide:text-sm`}>Chief of Staff v1.0</span>
          <span className={`${termTextDim} truncate`}>PortOS · {stateConfig.label}</span>
          <span className={`${termTextMuted} hidden cos-wide:block`}>~/portos/cos</span>
        </div>
        {/* Mobile control buttons */}
        <div className="flex flex-col sm:flex-row cos-wide:hidden gap-2 shrink-0">
          {running ? (
            <>
              {isPaused ? (
                <button
                  onClick={onResume}
                  disabled={Boolean(pendingAction)}
                  className="flex items-center gap-1 px-2 py-1 bg-port-success/20 hover:bg-port-success/30 text-port-success rounded border border-port-success/40 text-xs transition-colors pointer-coarse:min-h-11 disabled:opacity-50"
                  aria-label="Resume Chief of Staff"
                >
                  <Play size={10} aria-hidden="true" />
                  resume
                </button>
              ) : (
                <button
                  onClick={onPause}
                  disabled={Boolean(pendingAction)}
                  className="flex items-center gap-1 px-2 py-1 bg-port-warning/20 hover:bg-port-warning/30 text-port-warning rounded border border-port-warning/40 text-xs transition-colors pointer-coarse:min-h-11 disabled:opacity-50"
                  aria-label="Pause Chief of Staff"
                >
                  <Pause size={10} aria-hidden="true" />
                  pause
                </button>
              )}
              <button
                onClick={onStop}
                disabled={Boolean(pendingAction)}
                className="flex items-center gap-1 px-2 py-1 bg-port-error/20 hover:bg-port-error/30 text-port-error rounded border border-port-error/40 text-xs transition-colors pointer-coarse:min-h-11 disabled:opacity-50"
                aria-label="Stop Chief of Staff"
              >
                <Square size={10} aria-hidden="true" />
                stop
              </button>
            </>
          ) : (
            <button
              onClick={onStart}
              disabled={Boolean(pendingAction)}
              className="flex items-center gap-1 px-2 py-1 bg-port-success/20 hover:bg-port-success/30 text-port-success rounded border border-port-success/40 text-xs transition-colors pointer-coarse:min-h-11 disabled:opacity-50"
              aria-label="Start Chief of Staff"
            >
              <Play size={10} aria-hidden="true" />
              start
            </button>
          )}
        </div>
      </div>

      {/* Status line - desktop only */}
      <div className="hidden cos-wide:flex items-center gap-2 mb-3 text-xs">
        <span className={`w-2 h-2 rounded-full ${isPaused ? 'bg-port-warning' : running ? 'bg-port-success animate-pulse' : 'bg-[var(--port-terminal-text)]/30'}`}></span>
        <span className={isPaused ? 'text-port-warning' : running ? 'text-port-success' : termTextMuted}>
          {isPaused ? pausedLabel.toUpperCase() : running ? 'ACTIVE' : 'IDLE'}
        </span>
        <span className={termTextFaint}>│</span>
        <span className={termTextDim}>{stateConfig.icon}</span>
      </div>

      {/* Message bubble as terminal output - compact two-line layout */}
      <div className="mb-1 cos-wide:mb-2 px-2 py-1 bg-[var(--port-terminal-text)]/10 rounded border-l-2 border-port-accent/50 text-xs">
        <div className="flex items-center gap-1">
          <span className="text-port-accent">$</span>
          <span className={`${termTextDim} truncate`}>{statusMessage}</span>
        </div>
      </div>

      {/* Stats as terminal output - desktop only */}
      {stats && (
        <div className="hidden cos-wide:block mb-4 text-xs space-y-1">
          <div className={termTextMuted}>┌─ stats ──────────────────┐</div>
          <div className={`${termTextDim} pl-2`}>│ tasks_completed: <span className="text-port-success">{stats.tasksCompleted || 0}</span></div>
          <div className={`${termTextDim} pl-2`}>│ agents_spawned:  <span className="text-port-accent">{stats.agentsSpawned || 0}</span></div>
          <div className={`${termTextDim} pl-2`}>│ errors:          <span className="text-port-error">{stats.errors || 0}</span></div>
          <div className={termTextMuted}>└──────────────────────────┘</div>
        </div>
      )}

      {/* Event logs as terminal output - desktop only */}
      <TerminalEventLogList eventLogs={eventLogs} />

      {/* Control buttons as terminal commands - desktop only */}
      <div className="hidden cos-wide:block mt-auto pt-3 border-t border-port-border">
        <div className="flex gap-2">
          {running ? (
            <>
              {isPaused ? (
                <button
                  onClick={onResume}
                  disabled={Boolean(pendingAction)}
                  className="flex items-center gap-2 px-3 py-1.5 bg-port-success/20 hover:bg-port-success/30 text-port-success rounded border border-port-success/40 text-xs transition-colors disabled:opacity-50"
                  aria-label="Resume Chief of Staff"
                >
                  <Play size={12} aria-hidden="true" />
                  ./resume
                </button>
              ) : (
                <button
                  onClick={onPause}
                  disabled={Boolean(pendingAction)}
                  className="flex items-center gap-2 px-3 py-1.5 bg-port-warning/20 hover:bg-port-warning/30 text-port-warning rounded border border-port-warning/40 text-xs transition-colors disabled:opacity-50"
                  aria-label="Pause Chief of Staff"
                >
                  <Pause size={12} aria-hidden="true" />
                  ./pause
                </button>
              )}
              <button
                onClick={onStop}
                disabled={Boolean(pendingAction)}
                className="flex items-center gap-2 px-3 py-1.5 bg-port-error/20 hover:bg-port-error/30 text-port-error rounded border border-port-error/40 text-xs transition-colors disabled:opacity-50"
                aria-label="Stop Chief of Staff"
              >
                <Square size={12} aria-hidden="true" />
                ./stop
              </button>
            </>
          ) : (
            <button
              onClick={onStart}
              disabled={Boolean(pendingAction)}
              className="flex items-center gap-2 px-3 py-1.5 bg-port-success/20 hover:bg-port-success/30 text-port-success rounded border border-port-success/40 text-xs transition-colors disabled:opacity-50"
              aria-label="Start Chief of Staff"
            >
              <Play size={12} aria-hidden="true" />
              ./start
            </button>
          )}
          <div className={`flex items-center gap-2 px-3 py-1.5 rounded text-xs ${
            isPaused ? 'text-port-warning bg-port-warning/20' : running ? 'text-port-success bg-port-success/20' : `${termTextMuted} bg-[var(--port-terminal-text)]/10`
          }`}>
            <span className={`w-1.5 h-1.5 rounded-full ${isPaused ? 'bg-port-warning' : running ? 'bg-port-success' : 'bg-[var(--port-terminal-text)]/30'}`}></span>
            {pausedLabel}
          </div>
        </div>
      </div>
    </div>
  );
}
