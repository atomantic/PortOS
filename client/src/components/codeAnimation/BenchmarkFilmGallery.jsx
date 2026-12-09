import { useMemo } from 'react';
import { ExternalLink } from '../icons';
import { Link, useNavigate } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { listHtmlPageRuns } from '../../services/apiHtmlPages.js';
import HtmlPageGallery from '../htmlPages/HtmlPageGallery';

const RUN_EVENTS = ['html-page-run:changed'];
const NO_COMPARISON = [];

/**
 * Benchmark films: story-challenge runs, which HTML Pages runs and stores, shown in the Code Animation gallery
 * so a benchmark queued from Run lands beside the animations. Compare opens the run in HTML Pages.
 */
export default function BenchmarkFilmGallery() {
  const navigate = useNavigate();
  const { data: runs } = useSocketResource(
    ({ signal }) => listHtmlPageRuns({ silent: true, signal }),
    { events: RUN_EVENTS, requestTimeoutMs: 30_000 },
  );
  const films = useMemo(() => (runs || []).filter((run) => run.storyChallenge), [runs]);
  if (!films.some((run) => run.pages?.length)) return null;
  return (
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
      />
    </section>
  );
}
