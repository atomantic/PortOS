// Shows site-wide maintenance status and messages.

import { AlertTriangle } from './icons';
import { Link } from '../lib/router/index.js';
import { formatCount } from '../lib/formatters.js';
import { useMaintenance } from '../hooks/useMaintenance.js';
import { useRegisterGlobalAdvisory } from './GlobalAdvisoryBar.jsx';

export default function MaintenanceBanner() {
  const { status } = useMaintenance({ mode: 'banner' });
  const active = Boolean(status && (status.state !== 'normal' || status.agentDiskPressure));
  const diskWarning = status?.agentDiskPressure === 'low'
    ? 'Low disk space. New agents are paused until the maintenance journal volume has at least 1 GiB free.'
    : 'Disk space could not be checked. New agents are paused.';
  const label = !status || status.state === 'normal' ? null
    : status.state === 'ready' ? 'Maintenance ready — new work is held.'
    : status.state === 'draining' ? `Maintenance draining — ${formatCount(status.blockerCount)} recorded operation(s) awaiting completion verification.`
    : status.state === 'unavailable' ? 'Maintenance recovery needed — new work is held.'
    : 'Maintenance readiness unknown.';
  const isError = status?.state === 'unavailable';
  const coordinated = useRegisterGlobalAdvisory(
    'maintenance',
    active
      ? {
          severity: isError ? 'error' : 'warning',
          order: isError ? 20 : 25,
          tone: isError ? 'error' : 'warning',
          icon: AlertTriangle,
          role: 'status',
          content: (
            <div className="flex flex-col gap-0.5">
              {label && <div>{label} <Link className="underline" to="/settings/general">View maintenance</Link></div>}
              {status.agentDiskPressure && <div>{diskWarning}</div>}
            </div>
          ),
        }
      : null,
  );
  if (!active || coordinated) return null;
  return (
    <div role="status" className="px-4 py-2 text-sm bg-port-card border-b border-port-border">
      {label && <div>{label} <Link className="underline" to="/settings/general">View maintenance</Link></div>}
      {status.agentDiskPressure && <div>{diskWarning}</div>}
    </div>
  );
}
