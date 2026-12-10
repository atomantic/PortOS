import { useMemo } from 'react';
import { ExternalLink } from '../icons';
import { Link, useNavigate, useParams } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listHtmlPageRuns, resumeHtmlPageRun } from '../../services/apiHtmlPages.js';
import HtmlPageGallery from '../htmlPages/HtmlPageGallery';
import HtmlPagePlayer from '../htmlPages/HtmlPagePlayer';
import toast from '../ui/Toast';

const RUN_EVENTS = ['html-page-run:changed'];
const NO_COMPARISON = [];
const FILMS_PATH = '/code-animation/gallery/films';
const filmPath = (runId, index) => `${FILMS_PATH}/${encodeURIComponent(runId)}/${index + 1}`;

/**
 * Benchmark films: story-challenge runs, which HTML Pages runs and stores, shown in the Code Animation gallery
 * so a benchmark queued from Run lands beside the animations. Each film opens in the standard player at its own
 * link (/code-animation/gallery/films/<run>/<page>). Compare opens the run in HTML Pages.
 */
export default function BenchmarkFilmGallery() {
  const navigate = useNavigate();
  const { runId: playerRunId, page: playerPage } = useParams();
  const playerIndex = Number.parseInt(playerPage, 10) - 1;
  const { data: runs, updateData } = useSocketResource(
    ({ signal }) => listHtmlPageRuns({ silent: true, signal }),
    { events: RUN_EVENTS, requestTimeoutMs: 30_000 },
  );
  const films = useMemo(() => (runs || []).filter((run) => run.storyChallenge), [runs]);

  const retry = async (id) => {
    const queued = await resumeHtmlPageRun(id, { silent: true }).catch((err) => { toast.error(err?.message || 'Could not retry that run'); return null; });
    if (!queued) return;
    updateData((prev) => (prev || []).map((run) => (run.id === id ? queued : run)));
    toast.success(queued.status === 'complete' ? 'Restored from the saved run log' : 'Retrying the pages that failed');
  };

  return (
    <>
      {films.some((run) => run.pages?.length) && (
        <section className="space-y-3" aria-labelledby="ca-benchmark-films">
          <div className="flex items-center justify-between gap-2">
            <h2 id="ca-benchmark-films" className="text-sm font-semibold text-white">Benchmark films</h2>
            <Link to="/html-pages/runs" className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline">
              All runs <ExternalLink size={12} aria-hidden="true" />
            </Link>
          </div>
          <HtmlPageGallery
            runs={films}
            compareIds={NO_COMPARISON}
            compareFull={false}
            onCompare={(id) => navigate(`/html-pages/runs?compare=${encodeURIComponent(id)}`)}
            pagePath={filmPath}
            onRetry={retry}
          />
        </section>
      )}
      {playerRunId && playerIndex >= 0 && (
        <HtmlPagePlayer runId={playerRunId} index={playerIndex} link={filmPath(playerRunId, playerIndex)} onClose={() => navigate('/code-animation/gallery')} />
      )}
    </>
  );
}
