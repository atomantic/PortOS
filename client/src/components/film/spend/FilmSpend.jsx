import { useSocketResource } from '../../../hooks/useSocketResource';
import { getFilmSpend } from '../../../services/apiFilm';
import { projectSpend } from '../../../lib/musicVideoStages.js';
import { formatCount, formatUsd } from '../../../lib/formatters';
import ProjectSpendPanel from '../../musicVideo/ProjectSpendPanel.jsx';

const EVENTS = ['writers-room:work-changed'];
// A render records spend; a draft's takes decide which Runway Creative clips count toward it.
const PARTS = ['spend', 'body', 'soundtrack', 'all'];

/** Film Project popover › what this film's paid stills and clips cost (#24999); re-read when a render is recorded or its takes change. */
export default function FilmSpend({ workId }) {
  const { data } = useSocketResource(
    ({ signal }) => getFilmSpend(workId, { signal, silent: true }),
    { events: EVENTS, resourceKey: workId, matchesEvent: (payload) => payload?.workId === workId && PARTS.includes(payload.part) },
  );
  if (!data) return null;
  const spend = projectSpend({ renderSpend: data });
  return (
    <details className="text-xs">
      <summary className="port-studio-btn cursor-pointer">
        Spent {formatUsd(spend.spentUsd)}{spend.unpriced > 0 ? ` (${spend.unpriced} unpriced)` : ''}
        {spend.runwayCredits ? ` · ${formatCount(spend.runwayCredits.used, { fallback: '0' })} Runway credits` : ''}
      </summary>
      <div className="mt-2"><ProjectSpendPanel spend={spend} since={data.since} /></div>
    </details>
  );
}
