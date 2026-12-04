import { useMemo } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Boxes } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { useProcessSnapshot } from '../../../hooks/useProcessSnapshot';
import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { formatBytes, formatDurationMs } from '../../../utils/formatters';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

const HEALTH = {
  ok: { dot: 'bg-port-success', label: 'Online', rank: 3 },
  partial: { dot: 'bg-port-warning', label: 'Degraded', rank: 1 },
  down: { dot: 'bg-port-error', label: 'Errored', rank: 0 },
  stopped: { dot: 'bg-port-text-muted', label: 'Stopped', rank: 2 },
  unknown: { dot: 'bg-port-warning', label: 'Status unknown', rank: 1 },
};

// An app is only healthy when every declared process is online and none is in
// a crash loop; `overallStatus` alone reads "online" when any one process is.
// A process PM2 is restarting is a failure, never an intentional stop. The app
// list's `unknown` (PM2 unreadable when the list was read) yields to a live read.
const isRestarting = (proc) => Boolean(proc.restartEvidence) || proc.status === 'waiting restart';

function appHealth(processes, overallStatus, { live = false } = {}) {
  if (overallStatus === 'unknown' && !live) return 'unknown';
  if (!processes.length) return overallStatus === 'online' ? 'ok' : 'stopped';
  if (processes.some(proc => proc.status === 'errored' || proc.restartEvidence?.kind === 'errored')) return 'down';
  const online = processes.filter(proc => proc.status === 'online');
  if (processes.some(isRestarting)) return online.length ? 'partial' : 'down';
  if (online.length === 0) return 'stopped';
  if (online.length < processes.length) return 'partial';
  return 'ok';
}

/**
 * Managed PM2 apps at a glance, worst first. Live CPU and memory come from the
 * default PM2 home's pushed snapshot; an app on its own PM2 home shows the
 * status it had when the app list was read.
 */
export default function AppsPanel({ apps, appsStatus, onReadApps }) {
  // PM2 reports uptime as a duration at read time, and the snapshot push skips
  // uptime-only changes, so rows keep a start time and age it on this tick.
  useTimeTick(60_000);
  const snapshot = useProcessSnapshot();
  const rows = useMemo(() => {
    // A read default-home snapshot is authoritative: a declared process it
    // lacks is gone, not whatever the app list cached when it was read.
    const live = Array.isArray(snapshot.data) ? new Map(snapshot.data.map(proc => [proc.name, proc])) : null;
    return apps
      .filter(app => !app.archived && app.overallStatus && app.overallStatus !== 'n/a')
      .map(app => {
        const names = app.pm2ProcessNames || [];
        const fromLive = Boolean(live) && !app.pm2Home;
        const processes = names.map(name => (fromLive ? live.get(name) : app.pm2Status?.[name]) || { name, status: 'not_found' });
        const health = appHealth(processes, app.overallStatus, { live: fromLive });
        const cpu = processes.reduce((sum, proc) => sum + (Number(proc.cpu) || 0), 0);
        const memory = processes.reduce((sum, proc) => sum + (Number(proc.memory) || 0), 0);
        const readAt = Date.now();
        const startedAt = processes.map(proc => proc.uptime).filter(Number.isFinite).map(uptime => readAt - uptime);
        const restarts = processes.reduce((sum, proc) => sum + (Number(proc.restarts) || 0), 0);
        return { app, health, cpu, memory, startedAt: startedAt.length ? Math.max(...startedAt) : null, restarts, running: processes.some(proc => proc.status === 'online') };
      })
      .sort((a, b) => HEALTH[a.health].rank - HEALTH[b.health].rank || a.app.name.localeCompare(b.app.name));
  }, [apps, snapshot.data]);
  // A stopped app is usually one the operator is not running today, not a
  // fault: it gets a count, and the rows stay for what is up or in trouble.
  const shown = rows.filter(row => row.health !== 'stopped');
  const stopped = rows.length - shown.length;
  const healthy = rows.filter(row => row.health === 'ok').length;
  // Anything shown that is not healthy is worth a look, an unreadable status included.
  const troubled = shown.some(row => row.health !== 'ok') || Boolean(snapshot.error);
  const meta = rows.length ? [`${healthy} up`, troubled && `${shown.length - healthy} need a look`, stopped && `${stopped} stopped`].filter(Boolean).join(' · ') : undefined;

  return (
    <DashboardPanel
      id="apps"
      code="S6"
      title="Managed apps"
      icon={Boxes}
      meta={meta}
      state={troubled ? 'warn' : rows.length ? 'online' : 'idle'}
      to="/apps"
      toLabel="Apps"
    >
      {appsStatus === 'error' && <ListLoadError what="apps" onRetry={onReadApps} className="m-2" />}
      {snapshot.error && appsStatus === 'ready' && (
        <ListLoadError what="live PM2 status" error={snapshot.error} onRetry={snapshot.refetch} className="m-2" />
      )}
      {appsStatus === 'loading' && <PanelEmpty>Loading apps…</PanelEmpty>}
      {appsStatus !== 'loading' && appsStatus !== 'error' && rows.length === 0 && <PanelEmpty>No PM2-managed apps.</PanelEmpty>}
      {shown.length > 0 && (
        <table className="w-full table-fixed text-xs">
          <thead className="sr-only">
            <tr><th>App</th><th>CPU</th><th>Memory</th><th>Uptime</th></tr>
          </thead>
          <tbody className="divide-y divide-port-border/50 font-mono">
            {shown.map(({ app, health, cpu, memory, startedAt, restarts, running }) => (
              <tr key={app.id} className="hover:bg-port-accent/5">
                <td className="py-1.5 pl-3 pr-2">
                  <Link to={`/apps/${app.id}`} className="flex min-w-0 items-center gap-2 text-port-text hover:text-port-accent">
                    <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${HEALTH[health].dot}`} />
                    <span className="truncate">{app.name}</span>
                    <span className="sr-only">{HEALTH[health].label}</span>
                  </Link>
                </td>
                <td className="w-11 py-1.5 text-right tabular-nums text-port-text-muted">{running ? `${Math.round(cpu)}%` : '—'}</td>
                <td className="w-[4.5rem] py-1.5 text-right tabular-nums text-port-text-muted">{running ? formatBytes(memory, 0) : '—'}</td>
                <td
                  className={`w-14 py-1.5 pl-2 pr-3 text-right tabular-nums ${restarts > 0 && health !== 'ok' ? 'text-port-warning' : 'text-port-text-muted'}`}
                  title={restarts ? `${restarts} restart${restarts === 1 ? '' : 's'}` : undefined}
                >
                  {startedAt != null ? formatDurationMs(Math.max(0, Date.now() - startedAt)).split(' ')[0] : HEALTH[health].label}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {stopped > 0 && (
        <p className="px-3 py-2 text-xs text-port-text-muted">
          {shown.length === 0 ? 'Every managed app is stopped. ' : ''}
          <Link to="/apps" className="text-port-accent hover:underline">{stopped} stopped app{stopped === 1 ? '' : 's'}</Link>
        </p>
      )}
    </DashboardPanel>
  );
}
