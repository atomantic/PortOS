import { Target } from '../icons';
import { Link } from '../../lib/router/index.js';
import { GOAL_FEATURE_AREAS, goalEvidenceText } from '../../lib/goalFeatureMap';
import { GOAL_AREA_ICONS } from './goalConstants';

const LINK = 'inline-flex items-center gap-1 px-2 py-0.5 pointer-coarse:min-h-11 pointer-coarse:px-3 rounded-full bg-port-accent/15 text-port-accent hover:bg-port-accent/25 transition-colors';

/**
 * What PortOS recorded for a goal since its last check-in (`evidence` in the goals tree), each count linked to its
 * page. A goal with nothing new shows nothing. `showNewest` adds a link to each area's newest record; `children` ends
 * a row that has something to report.
 */
export default function GoalEvidence({ evidence, showNewest = false, className = '', children }) {
  if (!evidence) return null;
  const counted = evidence.areas.filter(({ count }) => count !== null);
  const uncounted = evidence.areas.filter(({ count }) => count === null);

  return (
    <div className={`flex flex-wrap items-center gap-1.5 text-xs text-port-text-muted ${className}`}>
      {counted.length > 0 && <span>{evidence.sinceCheckIn ? 'Since your last check-in:' : 'Since you set this goal:'}</span>}
      {counted.map((row) => {
        const { icon, to } = GOAL_FEATURE_AREAS[row.area];
        const Icon = GOAL_AREA_ICONS[icon] || Target;
        return (
          <span key={row.area} className="inline-flex max-w-full items-center gap-1.5">
            <Link to={to} className={`shrink-0 ${LINK}`}>
              <Icon size={11} aria-hidden="true" />
              {goalEvidenceText(row)}
            </Link>
            {showNewest && row.newest && (
              <Link to={row.newest.to} title={row.newest.title} aria-label={`Newest: ${row.newest.title}`} className="min-w-0 truncate hover:text-port-text hover:underline">
                {row.newest.title}
              </Link>
            )}
          </span>
        );
      })}
      {uncounted.length > 0 && <span>Could not count {uncounted.map(({ area }) => GOAL_FEATURE_AREAS[area].label).join(', ')}.</span>}
      {counted.length > 0 && children}
    </div>
  );
}
