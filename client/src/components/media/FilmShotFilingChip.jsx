import { useSearchParams } from '../../lib/router/index.js';
import { FILM_FILING_PARAMS, filmShotOf, filmShotPath } from '../../lib/filmFiling.js';
import ShotFilingChipShell from './ShotFilingChipShell';

/**
 * "Rendering for Film shot <id>" on the Image Gen and Video Gen forms while the URL
 * names a Film shot: the finished render is added to that shot as a take. **Don't
 * add** drops the link, so the next render stays in the gallery only.
 */
export default function FilmShotFilingChip({ disabled = false }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const shot = filmShotOf(searchParams);
  if (!shot) return null;
  const detach = () => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    for (const param of Object.values(FILM_FILING_PARAMS)) next.delete(param);
    return next;
  }, { replace: true });
  return (
    <ShotFilingChipShell openTo={filmShotPath(shot)} clearLabel="Don't add" onClear={detach} disabled={disabled}>
      Rendering for Film shot <span className="font-mono text-port-text">{shot.shotId}</span>; it is added to the shot as a take.
    </ShotFilingChipShell>
  );
}
