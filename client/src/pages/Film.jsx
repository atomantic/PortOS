import { Suspense, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import { Clapperboard } from '../components/icons';
import { lazyWithReload } from '../lib/lazyWithReload.js';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import InfiniteScrollFooter from '../components/ui/InfiniteScrollFooter';
import LoadFailedState from '../components/ui/LoadFailedState';
import FilmBoard from '../components/film/FilmBoard';
import { KIND_LABELS } from '../components/writers-room/labels.js';
import useWritingLibrary from '../hooks/useWritingLibrary';
import useMounted from '../hooks/useMounted';
import useAsyncAction from '../hooks/useAsyncAction';
import { useSocketResource } from '../hooks/useSocketResource';
import { createWritersRoomWork, getWritersRoomWork } from '../services/apiWritersRoom';
import { filmScript } from '../lib/filmScript.js';
import { formatDateTime, plural } from '../lib/formatters';

const CatalogCastPanel = lazyWithReload(() => import('../components/CatalogCastPanel'));
const editPath = id => `/writers-room/works/${encodeURIComponent(id)}`;
const link = 'inline-flex min-h-[44px] items-center text-sm text-port-accent hover:underline';
const events = [];

function FilmLibrary() {
  const navigate = useNavigate();
  const mounted = useMounted();
  const [title, setTitle] = useState('');
  const [create, creating] = useAsyncAction(async () => {
    const work = await createWritersRoomWork({ title: title.trim(), kind: 'screenplay' }, { silent: true });
    if (mounted.current) navigate(editPath(work.id));
  });
  const library = useWritingLibrary();
  return <div className="mx-auto max-w-4xl space-y-4">
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault();
      if (!creating && title.trim()) create();
    }}>
      <div className="min-w-0 flex-1 basis-56">
        <label className="text-sm" htmlFor="film-title">New screenplay in Writers Room</label>
        <input id="film-title" className="mt-1 block min-h-[44px] w-full rounded border border-port-border bg-port-bg px-3" placeholder="Working title"
          maxLength={300} value={title} onChange={event => setTitle(event.target.value)} />
      </div>
      <button type="submit" className="min-h-[44px] rounded border border-port-accent px-4 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-50"
        disabled={creating || !title.trim()}>Write screenplay</button>
    </form>
    <h2 className="font-semibold">Open a saved draft</h2>
    <p className="text-sm text-port-text-muted">Start with scene headings and action. Add shot lengths in Writers Room to time the read-through.</p>
    <ul className="divide-y divide-port-border">
      {library.items.map(work => <li key={work.id}>
        <Link to={`/film/${encodeURIComponent(work.id)}`} className="flex flex-wrap items-center justify-between gap-2 py-3 hover:text-port-accent">
          <span className="min-w-0 break-words font-medium">{work.title}</span>
          <span className="text-xs text-port-text-muted">{KIND_LABELS[work.kind]} · {plural(work.wordCount, 'word')} · {formatDateTime(work.updatedAt)}</span>
        </Link>
      </li>)}
    </ul>
    <InfiniteScrollFooter hasMore={library.hasMore} loading={library.loading} error={library.error} onLoadMore={library.error?.code === 'CURSOR_EXPIRED' ? library.reload : library.loadMore}
      endLabel={library.items.length ? 'All drafts loaded' : 'No drafts yet. Start a screenplay above.'} />
  </div>;
}

function FilmWork({ workId, shotId }) {
  const navigate = useNavigate();
  const [showCast, setShowCast] = useState(false);
  const { data, error, refetch } = useSocketResource(
    ({ signal }) => getWritersRoomWork(workId, { signal, silent: true }), { events, resourceKey: workId },
  );
  const plan = useMemo(() => typeof data?.activeDraftBody === 'string' ? filmScript(data.activeDraftBody) : null, [data?.activeDraftBody]);
  if (error || (data && !plan)) return <LoadFailedState title="Could not open this draft" hint={error?.message || 'Draft text unavailable.'} onRetry={refetch} />;
  if (!data) return <p role="status">Opening screenplay…</p>;
  const revision = data.drafts?.find(item => item.id === data.activeDraftVersionId);
  const base = `/film/${encodeURIComponent(workId)}`;
  return <div className="space-y-3">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="min-w-0 break-words text-xl font-semibold">{data.title}</h2>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-port-text-muted">{revision?.label} · {formatDateTime(data.updatedAt)}</span>
        <button type="button" className="min-h-[44px] rounded border border-port-border px-3 text-sm hover:border-port-accent"
          aria-expanded={showCast} onClick={() => setShowCast(value => !value)}>Cast</button>
      </div>
    </div>
    {showCast && <Suspense fallback={<p role="status">Opening cast…</p>}>
      <CatalogCastPanel refKind="work" refId={workId} refLabel={data.title} />
    </Suspense>}
    {plan.issues.length ? <p role="alert">{plan.issues[0]} Edit the script in Writers Room.</p>
      : !plan.scenes.length ? <p>Add your screenplay in <Link className={link} to={editPath(workId)}>Writers Room</Link> to start the read-through.</p>
        : shotId && !plan.scenes.some(scene => scene.sceneId === shotId) ? <p>Shot unavailable in this draft. <Link className={link} to={base}>Open from the start</Link></p>
          : <FilmBoard key={`${data.activeDraftVersionId}:${revision?.contentHash}`} plan={plan} shotId={shotId}
              onSelect={id => navigate(`${base}/shot/${encodeURIComponent(id)}`, { replace: true })}
              onGenerate={(kind, mediaPrompt) => navigate(`/media/${kind}`, { state: { mediaPrompt } })} />}
    <details className="text-sm text-port-text-muted">
      <summary className="cursor-pointer py-2">Timing a screenplay</summary>
      <p>In Writers Room, start scenes with INT. or EXT. Place <code>[[SHOT A1 10s | Wide on the doorway]]</code> above the action. Give each shot a unique ID. Add <code>[[SOUND Floorboards creak]]</code> for sound direction. Put a speaker in capitals on a line above their words and add (V.O.) for narration. Leave a blank line between blocks.</p>
      <p>To keep gallery takes across visits, add a line like <code>[[TAKE doorway.mp4 | First pass]]</code> beneath the shot note for each gallery filename. The first plays by default.</p>
    </details>
  </div>;
}

export default function Film() {
  const { workId, shotId } = useParams();
  return <PageLayout header={<PageHeader icon={Clapperboard} title="Film" subtitle="Screenplay & shot review"
    actions={<>{workId && <Link to="/film" className={link}>All drafts</Link>}
      <Link to={workId ? editPath(workId) : '/writers-room'} className={link}>{workId ? 'Edit in Writers Room' : 'Writers Room'}</Link></>} />}>
    {workId ? <FilmWork key={workId} workId={workId} shotId={shotId} /> : <FilmLibrary />}
  </PageLayout>;
}
