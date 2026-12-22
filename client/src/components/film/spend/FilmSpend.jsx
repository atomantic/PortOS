import { useSocketResource } from '../../../hooks/useSocketResource';
import { getFilmSpend } from '../../../services/apiFilm';
import { projectSpend } from '../../../lib/musicVideoStages.js';
import { formatCount, formatUsd } from '../../../lib/formatters';
import ProjectSpendPanel from '../../musicVideo/ProjectSpendPanel.jsx';

const EVENTS = ['writers-room:work-changed'];

/** Film Project popover › what this film's paid stills and clips cost (#24999); re-read when the server records a render. */
export default function FilmSpend({ workId }) {
  const { data, refetch } = useSocketResource(
    ({ signal }) => getFilmSpend(workId, { signal, silent: true }),
    { events: EVENTS, resourceKey: workId, matchesEvent: (payload) => payload?.workId === workId && payload.part === 'spend' },
  );
  if (!data) return null;
  const spend = projectSpend({ renderSpend: data });
  return (
    // A clip added to a shot changes which Runway credits count without a render event, so opening re-reads.
    <details className="text-xs" onToggle={(event) => { if (event.currentTarget.open) refetch(); }}>
      <summary className="port-studio-btn cursor-pointer">
        Spent {formatUsd(spend.spentUsd)}{spend.unpriced > 0 ? ` (${spend.unpriced} unpriced)` : ''}
        {spend.runwayCredits ? ` · ${formatCount(spend.runwayCredits.used, { fallback: '0' })} Runway credits` : ''}
      </summary>
      <div className="mt-2"><ProjectSpendPanel spend={spend} since={data.since} /></div>
    </details>
  );
}
