// Start / Stop / Restart buttons for a managed app, with the non-PM2 gate and the
// "Status unavailable" state, in the density each surface needs. Pair with
// useAppLifecycleActions, which owns the pending state and the PortOS stop confirm.

import { Play, RefreshCw, RotateCcw, Square } from '../icons';
import InfoTooltip from '../ui/InfoTooltip';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { PORTOS_APP_ID } from '../../services/apiCore.js';
import { PORTOS_STOP_WARNING, isNonPm2App } from './constants';
import { PROCESS_COPY } from '../../../../server/lib/ui/copyGlossary.js';

// Complete literal class strings: Tailwind only sees classes it can read in source.
const DENSITIES = {
  row: {
    group: 'inline-flex rounded-lg overflow-hidden border border-port-border',
    button: 'px-3 py-1.5 min-h-[44px] transition-colors disabled:opacity-50 flex items-center gap-1 focus:outline-hidden focus:ring-2',
    joined: 'border-l border-port-border',
    tones: {
      start: 'bg-port-success/20 text-port-success enabled:hover:bg-port-success/30 focus:ring-port-success',
      stop: 'bg-port-error/20 text-port-error enabled:hover:bg-port-error/30 focus:ring-port-error',
      restart: 'bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30 focus:ring-port-warning',
      refresh: 'bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30 focus:ring-port-warning',
    },
    icons: true,
    busy: { start: 'Starting...', stop: 'Stopping...', restart: 'Restarting...' },
    order: ['stop', 'restart'],
  },
  header: {
    group: 'inline-flex rounded-lg overflow-hidden border border-port-border pointer-coarse:overflow-visible pointer-coarse:border-0 pointer-coarse:gap-2',
    button: 'px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:rounded-lg pointer-coarse:border pointer-coarse:border-port-border transition-colors disabled:opacity-50 flex items-center gap-1',
    joined: 'border-l border-port-border',
    tones: {
      start: 'bg-port-success/20 text-port-success enabled:hover:bg-port-success/30',
      stop: 'bg-port-error/20 text-port-error enabled:hover:bg-port-error/30',
      restart: 'bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30',
      refresh: 'bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30',
    },
    icons: true,
    busy: { start: 'Starting...', stop: 'Stopping...', restart: 'Restarting...' },
    order: ['stop', 'restart'],
  },
  tile: {
    // The tile's buttons sit in its own wrapping action row beside Open/Launch.
    group: 'contents',
    button: 'px-2.5 py-1 text-xs rounded text-white transition-colors disabled:opacity-50',
    joined: '',
    tones: {
      start: 'bg-port-success hover:bg-port-success/80',
      stop: 'bg-port-error hover:bg-port-error/80',
      restart: 'bg-port-warning hover:bg-port-warning/80',
      refresh: 'bg-port-warning hover:bg-port-warning/80',
    },
    icons: false,
    busy: { start: '...', stop: '...', restart: '...' },
    order: ['restart', 'stop'],
  },
};

const ACTIONS = {
  start: { label: 'Start', Icon: Play },
  stop: { label: 'Stop', Icon: Square },
  restart: { label: 'Restart', Icon: RotateCcw },
};

/**
 * `lifecycle` is the object returned by useAppLifecycleActions. `onRefresh`
 * re-reads the app when its PM2 status could not be read.
 */
export default function AppLifecycleControls({
  app,
  lifecycle,
  density = 'row',
  onRefresh,
  statusPending = false,
  showPendingIndicator = true,
}) {
  if (isNonPm2App(app)) return null;
  const d = DENSITIES[density];
  const pending = lifecycle.pendingFor(app.id);
  const isPortOS = app.id === PORTOS_APP_ID;
  const handlers = {
    start: () => lifecycle.start(app),
    stop: () => lifecycle.requestStop(app),
    restart: () => lifecycle.restart(app),
  };

  const renderButton = (action, { joined = false } = {}) => {
    const { label, Icon } = ACTIONS[action];
    const busy = pending === action;
    return (
      <button
        key={action}
        ref={action === 'stop' && isPortOS ? lifecycle.stopTriggerRef : undefined}
        onClick={handlers[action]}
        disabled={Boolean(pending)}
        className={`${d.button} ${d.tones[action]} ${joined ? d.joined : ''}`}
        aria-label={`${label} ${app.name}`}
        aria-busy={busy}
      >
        {d.icons && <Icon size={14} aria-hidden="true" className={action === 'restart' && busy ? 'animate-spin' : ''} />}
        {d.icons ? <span className="text-xs">{busy ? d.busy[action] : label}</span> : (busy ? d.busy[action] : label)}
      </button>
    );
  };

  let buttons;
  let tooltip = null;
  if (statusPending || app.overallStatus === 'pending') {
    if (!showPendingIndicator) return null;
    buttons = (
      <button
        type="button"
        disabled
        aria-busy="true"
        className={`${d.button} bg-port-border/50 text-port-text-muted`}
        aria-label={`Checking ${app.name} status`}
      >
        {d.icons && <RefreshCw size={14} aria-hidden="true" className="animate-spin" />}
        {d.icons ? <span className="text-xs">Checking…</span> : '…'}
      </button>
    );
  } else if (app.overallStatus === 'online') {
    buttons = d.order.map((action, i) => renderButton(action, { joined: i > 0 }));
  } else if (app.degraded) {
    // PM2 read failed, so status is genuinely unknown: don't offer a misleading
    // Start. Let the user re-check rather than act on bad information.
    buttons = (
      <button
        type="button"
        onClick={onRefresh}
        disabled={Boolean(pending)}
        className={`${d.button} ${d.tones.refresh}`}
        aria-label={`${app.name} status unavailable — refresh`}
      >
        {d.icons && <RefreshCw size={14} aria-hidden="true" />}
        {d.icons ? <span className="text-xs">Retry status</span> : 'Retry status'}
      </button>
    );
    tooltip = (
      <InfoTooltip label={`Why ${app.name} status is unavailable`} placement="below" align="end">
        {PROCESS_COPY.statusUnavailableTooltip}
      </InfoTooltip>
    );
  } else {
    buttons = renderButton('start');
  }

  if (tooltip) {
    return (
      <div className={density === 'tile' ? 'contents' : 'inline-flex items-center gap-1'}>
        <div className={d.group}>{buttons}</div>
        {tooltip}
      </div>
    );
  }
  return <div className={d.group}>{buttons}</div>;
}

/** The inline "Stop PortOS?" confirmation; renders nothing for any other app or state. */
export function AppStopConfirm({ app, lifecycle, className }) {
  if (app.id !== PORTOS_APP_ID || isNonPm2App(app) || app.overallStatus !== 'online') return null;
  if (lifecycle.confirmingStopId !== app.id) return null;
  return (
    <InlineConfirmRow
      className={className}
      autoFocus
      tone="warning"
      question={PORTOS_STOP_WARNING}
      confirmText="Stop PortOS"
      confirmDisabled={Boolean(lifecycle.pendingFor(app.id))}
      returnFocusRef={lifecycle.stopTriggerRef}
      onConfirm={() => lifecycle.confirmStop(app)}
      onCancel={lifecycle.cancelStop}
    />
  );
}
