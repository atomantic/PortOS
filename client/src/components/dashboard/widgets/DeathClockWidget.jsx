// Shows the configured death-clock countdown on the dashboard.

import { useSocketResource } from '../../../hooks/useSocketResource';
import { Link } from '../../../lib/router/index.js';
import { Heart } from '../../icons';
import { WORKSPACES } from '../../../../../server/lib/ui/copyGlossary.js';
import { getDeathClock } from '../../../services/apiMeatspace.js';
import DeathClockCountdown from '../../DeathClockCountdown';
import WidgetUnavailable from '../WidgetUnavailable.jsx';

const EVENTS = ['meatspace:death-clock:changed'];

export default function DeathClockWidget() {
  const { data: deathData, error, refetch } = useSocketResource(
    ({ signal }) => getDeathClock({ silent: true, signal }), { events: EVENTS }
  );

  if (error && !deathData) return (
    <div className="bg-port-card border border-port-border rounded-xl p-4">
      <h2 className="mb-2 text-sm font-semibold text-white">{WORKSPACES.health.widgetTitle}</h2>
      <WidgetUnavailable onRetry={refetch} />
    </div>
  );
  if (deathData?.error || !deathData?.deathDate) return null;

  return (
    <Link
      to="/meatspace/overview"
      className="bg-port-card border border-port-border rounded-xl p-4 h-full block hover:border-gray-600 transition-colors"
    >
      <div className="flex items-center gap-2 mb-3">
        <Heart size={16} className="text-port-error" />
        <h2 className="text-sm font-semibold text-white">{WORKSPACES.health.widgetTitle}</h2>
      </div>
      <DeathClockCountdown deathDate={deathData.deathDate} size="sm" />
      <div className="mt-2 flex justify-between text-xs">
        <span className="text-gray-600">LE: {deathData.lifeExpectancy?.total}y</span>
        <span className="text-gray-600">{deathData.percentComplete}% complete</span>
      </div>
    </Link>
  );
}
