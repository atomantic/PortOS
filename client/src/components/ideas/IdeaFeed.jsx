/**
 * The Ideas feed: everything PortOS made for the user as one wall, newest day first, to look at, rate, keep and put away.
 * `source` fixes the feed to one source (the Brain's Workbench). `?sketch=<id>` opens one idea; `?source`, `?kind` and `?show` narrow the wall.
 */
import { useId, useRef, useState } from 'react';
import useUrlParams from '../../hooks/useUrlParams';
import { shouldIgnoreGlobalKey } from '../../lib/a11yKeyboard.js';
import { Filter } from '../icons';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import ListLoadError from '../ui/ListLoadError';
import { SkeletonBlock } from '../ui/Skeleton';
import IdeaWall from './IdeaWall';
import OpenIdea from './OpenIdea';
import { KINDS, SOURCES, ideaDays, isJudged } from './ideaRows';
import useIdeas from './useIdeas';
import './ideas.css';

const PLURALS = {
  image: 'Images', clip: 'Clips', synth: 'Tunes', text: 'Texts',
  story: 'Story treatments', visual: 'Visual study briefs', research: 'Research briefs', plan: 'Build plans',
};
const SHOW = { kept: 'Kept', parked: 'Parked' };

function Choice({ label, all, options, value, onChange }) {
  const id = useId();
  return (
    <>
      <label htmlFor={id} className="sr-only">{label}</label>
      <select id={id} value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}
        className="min-h-11 min-w-0 grow basis-36 rounded-lg border border-port-border bg-port-card px-2 text-sm text-port-text sm:grow-0 sm:basis-auto">
        <option value="">{all}</option>
        {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
    </>
  );
}

/** The ideas of one day that nothing was made of. The day's wall stays for what there is to see. */
function Unfinished({ sketches, open, onOpen }) {
  return (
    <details open={open} className="mt-2 text-sm">
      <summary className="w-fit cursor-pointer py-3 text-port-text-muted hover:text-port-text">
        {sketches.length === 1 ? '1 idea did not finish' : `${sketches.length} ideas did not finish`}
      </summary>
      <ul role="list">
        {sketches.map(({ id, title, failure_reason: reason }) => (
          <li key={id}>
            <button type="button" onClick={() => onOpen(id)} className="min-h-11 w-full py-1.5 text-left hover:underline">
              <span className="text-port-text">{title}</span>
              {reason && <span className="block text-port-text-muted">{reason}</span>}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

export default function IdeaFeed({ source: fixedSource = null, autoLoad = false, empty }) {
  const [params, updateParams] = useUrlParams();
  const chosen = (name, options) => (Object.hasOwn(options, params.get(name)) ? params.get(name) : null);
  const source = fixedSource ?? chosen('source', SOURCES);
  const kind = chosen('kind', KINDS);
  const show = chosen('show', SHOW);
  const filtered = !!((!fixedSource && source) || kind || show);
  const [filtersOpen, setFiltersOpen] = useState(filtered);
  // `draft` is the name a Workbench link used before the feed.
  const openId = params.get('sketch') ?? params.get('draft');
  // Opening adds a step to the history, so Back closes the idea. Going from one to the next does not.
  const setOpenId = (id) => updateParams({ sketch: id, draft: null }, { replace: !id || !!openId });

  const statuses = show ?? (fixedSource ? 'queued,running,ready,failed,kept' : 'ready,failed,kept');
  const { items, loaded, loading, error, hasMore, loadMore, actions, open, openError } = useIdeas({ source, kind, statuses, openId, setOpenId });

  const [judged] = useState(() => new Map());
  for (const sketch of items) if (!judged.has(sketch.id)) judged.set(sketch.id, isJudged(sketch));
  const days = ideaDays(items, judged);
  const order = days.flatMap(({ sketches, unfinished }) => [...sketches, ...unfinished].map(({ id }) => id));
  const at = order.indexOf(openId);
  const nav = {
    hasPrevious: at > 0,
    hasNext: at >= 0 && at < order.length - 1,
    onPrevious: () => setOpenId(order[at - 1]),
    onNext: () => setOpenId(order[at + 1]),
  };

  // Cards are memoized, so what they call keeps one identity.
  const latest = useRef(null);
  latest.current = setOpenId;
  const [openCard] = useState(() => (id) => latest.current(id));

  const onKeyDown = (event) => {
    const act = { l: 'good', d: 'bad', k: 'keep' }[event.key.toLowerCase()];
    if (!act || event.defaultPrevented || shouldIgnoreGlobalKey(event, { enabledInDialog: true })) return;
    const id = event.target.closest?.('[data-sketch]')?.dataset.sketch ?? openId;
    const sketch = id === openId ? open : items.find((row) => row.id === id);
    if (!sketch || !['ready', 'kept'].includes(sketch.status)) return;
    event.preventDefault();
    if (act === 'keep') { if (sketch.source !== 'commission') actions.toggleKeep(sketch); }
    else actions.react(sketch, { rating: sketch.rating === act ? null : act });
  };

  return (
    <section aria-labelledby="ideas-heading" className="relative">
      <h2 id="ideas-heading" className="sr-only">Ideas</h2>
      <button type="button" aria-expanded={filtersOpen} aria-label="Filter ideas" title="Filter ideas" onClick={() => setFiltersOpen(!filtersOpen)}
        className={`absolute -top-2 right-0 z-10 inline-flex h-11 w-11 items-center justify-center rounded-full hover:text-port-text ${filtered ? 'text-port-accent' : 'text-port-text-muted'}`}>
        <Filter className="h-4 w-4" aria-hidden="true" />
      </button>
      {filtersOpen && (
        <div className="mb-3 flex flex-wrap gap-2 pr-12">
          <Choice label="Show" all="New and kept" options={SHOW} value={show} onChange={(value) => updateParams({ show: value })} />
          {!fixedSource && <Choice label="Source" all="Every source" options={SOURCES} value={source} onChange={(value) => updateParams({ source: value })} />}
          <Choice label="Kind" all="Every kind" options={PLURALS} value={kind} onChange={(value) => updateParams({ kind: value })} />
        </div>
      )}

      <div role="presentation" onKeyDown={onKeyDown} className="space-y-8">
        {days.map(({ day, label, sketches, unfinished }, index) => (
          <div key={day}>
            <h3 className="mb-2 pr-12 text-lg font-semibold text-port-text">{label}</h3>
            <IdeaWall sketches={sketches} first={index === 0} onOpen={openCard} onReact={actions.react} />
            {unfinished.length > 0 && <Unfinished sketches={unfinished} open={!sketches.length} onOpen={openCard} />}
          </div>
        ))}
        {openId && <OpenIdea sketch={open} error={openError} nav={nav} onKeyDown={onKeyDown} onClose={() => setOpenId(null)} onOpen={setOpenId}
          onReact={actions.react} onToggleKeep={actions.toggleKeep} onRestore={actions.restore}
          onDelete={(sketch) => actions.remove(sketch, order[at + 1] ?? order[at - 1])} onPark={(sketch) => actions.park(sketch, order[at + 1] ?? order[at - 1])} onRetry={actions.retry} onRevise={actions.revise} />}
      </div>

      {!loaded && !error && (
        <div role="status">
          <span className="sr-only">Loading ideas</span>
          <SkeletonBlock className="mb-3 h-6 w-24" />
          <SkeletonBlock className="h-dvh w-full" roundedClass="rounded-lg" />
        </div>
      )}
      {!loaded && error && <ListLoadError what="your ideas" error={error} onRetry={loadMore} />}
      {loaded && items.length === 0 && (filtered ? <p className="py-10 text-center text-port-text-muted">Nothing here with this filter.</p> : (
        <div className="space-y-2">
          {empty}
          <p className="text-center">
            <button type="button" className="port-btn port-btn-secondary" onClick={() => {
              setFiltersOpen(true);
              updateParams({ show: 'parked' });
            }}>View parked ideas</button>
          </p>
        </div>
      ))}
      {loaded && items.length > 0 && (hasMore || error) && (
        <InfiniteScrollFooter hasMore={hasMore} loading={loading} error={error} onLoadMore={loadMore} autoLoad={autoLoad} label="Show earlier ideas" />
      )}
    </section>
  );
}
