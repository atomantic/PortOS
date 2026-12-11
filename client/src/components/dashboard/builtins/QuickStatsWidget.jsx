import AppsLoadError from './AppsLoadError';
import StatCard from '../../ui/StatCard';

export default function QuickStatsWidget({ dashboardState }) {
  const { appStats, appsError, refetchApps } = dashboardState;
  if (appsError) return <AppsLoadError title="Quick Stats" message={appsError} onRetry={refetchApps} />;
  return (
    <div className="@container bg-port-card border border-port-border rounded-xl p-4 h-full">
      <h2 className="text-sm font-semibold text-white mb-3">Quick Stats</h2>
      <div className="grid grid-cols-2 @lg:grid-cols-4 gap-2">
        <StatCard label="Total Apps" value={appStats.total} icon="📦" className="bg-port-bg" />
        <StatCard label="Online" value={appStats.online} icon="🟢" className="bg-port-bg" />
        <StatCard label="Stopped" value={appStats.stopped} icon="🟡" className="bg-port-bg" />
        <StatCard label="Offline" value={appStats.notStarted} icon="⚪" className="bg-port-bg" />
        {appStats.error > 0 && (
          <StatCard label="Errored" value={appStats.error} icon="🔴" className="bg-port-bg" />
        )}
        {/* Only when a PM2 read failed — status unavailable, not confidently offline. */}
        {appStats.unknown > 0 && (
          <StatCard label="Status N/A" value={appStats.unknown} icon="⚠️" className="bg-port-bg" />
        )}
      </div>
    </div>
  );
}
