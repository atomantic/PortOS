import { Link, useSearchParams } from '../../lib/router/index.js';
import { FILM_FILING_PARAMS, filmShotOf, filmShotPath } from '../../lib/filmFiling.js';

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
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg/60 px-2 py-1 text-xs text-port-text-muted">
      <span className="min-w-0 break-words">Rendering for Film shot <span className="font-mono text-port-text">{shot.shotId}</span>; it is added to the shot as a take.</span>
      <Link to={filmShotPath(shot)} className="text-port-accent hover:underline">Open shot</Link>
      <button type="button" className="port-btn port-btn-secondary rounded min-h-[44px] px-2 pointer-fine:sm:min-h-0" disabled={disabled} onClick={detach}>Don't add</button>
    </div>
  );
}
