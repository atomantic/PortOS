import { Trophy } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import { getCosTodayActivity } from '../../../services/apiAgents.js';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { formatCount, formatDurationMs } from '../../../lib/formatters';
import DashboardPanel, { PanelEmpty } from './DashboardPanel';

// A spawn changes the running count; a completion adds an accomplishment; a
// status change flips the Paused/Active/Stopped tile.
const TODAY_EVENTS = ['cos:agent:spawned', 'cos:agent:completed', 'cos:status'];
// The latest few; the card keeps its natural height.
const SHOWN_LIMIT = 6;

const runStatus = (today) => (today.isPaused ? 'Paused' : today.isRunning ? 'Active' : 'Stopped');

/**
 * Today's work: completed/succeeded/failed counts, time worked and the day's
 * accomplishments. Reads `GET /api/cos/activity/today` and re-reads when an
 * agent spawns or completes. A failed read is an error, never "nothing today".
 */
export default function TodayPanel() {
  const { data: today, loading, error, refetch } = useSocketResource(
    ({ signal }) => getCosTodayActivity({ signal, silent: true }),
    { namespace: 'cos', events: TODAY_EVENTS },
  );
  const stats = today?.stats;
  const running = stats?.running || 0;
  const accomplishments = Array.isArray(today?.accomplishments) ? today.accomplishments : [];
  const meta = stats
    ? `${formatCount(stats.completed)} done · ${running > 0 ? `${formatCount(running)} running` : 'idle'}`
    : undefined;

  return (
    <DashboardPanel
      id="today"
      code="T6"
      title="Today"
      icon={Trophy}
      meta={meta}
      to="/cos/runs"
      toLabel="All runs"
      state={error && !today ? 'error' : running > 0 ? 'active' : 'idle'}
    >
      {error && <ListLoadError what="today's activity" onRetry={refetch} className="m-2" />}
      {loading && !today && <PanelEmpty>Loading today…</PanelEmpty>}
      {stats && (
        <>
          <dl className="grid grid-cols-2 gap-px border-b border-port-border/50 bg-port-border/30 text-xs">
            {[
              ['Completed', formatCount(stats.completed), `${formatCount(stats.succeeded)} success / ${formatCount(stats.failed)} failed`],
              ['Success rate', stats.completed > 0 ? `${stats.successRate}%` : '—', 'today'],
              ['Time worked', today.time?.combined ?? '—', running > 0 ? `${formatCount(running)} active` : 'idle'],
              ['Status', runStatus(today), running > 0 ? `${formatCount(running)} running` : 'idle'],
            ].map(([label, value, sub]) => (
              <div key={label} className="bg-port-card px-3 py-2">
                <dt className="text-port-text-muted">{label}</dt>
                <dd className="text-base font-semibold text-port-text tabular-nums">{value}</dd>
                <dd className="text-port-text-muted">{sub}</dd>
              </div>
            ))}
          </dl>
          {accomplishments.length > 0 ? (
            <ul aria-label="Accomplishments" className="divide-y divide-port-border/50">
              {accomplishments.slice(0, SHOWN_LIMIT).map((item, idx) => (
                <li key={`${item.taskType}-${idx}`} className="flex items-start justify-between gap-2 px-3 py-1.5 text-xs">
                  <div className="min-w-0">
                    <span className="block truncate text-port-text">{item.description}</span>
                    <span className="text-port-text-muted">{item.taskType}</span>
                  </div>
                  <span className="shrink-0 tabular-nums text-port-text-muted">{Number.isFinite(item.duration) && item.duration >= 0 ? formatDurationMs(item.duration) : '—'}</span>
                </li>
              ))}
            </ul>
          ) : (
            <PanelEmpty>{stats.completed === 0 ? 'No tasks completed today yet.' : 'No accomplishments yet today.'}</PanelEmpty>
          )}
        </>
      )}
    </DashboardPanel>
  );
}
