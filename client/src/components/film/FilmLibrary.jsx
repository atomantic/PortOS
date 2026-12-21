import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from '../../lib/router/index.js';
import { ArrowRight, ArrowUpRight, BookOpen, ChevronRight, Clapperboard, Clock3, Film, PencilLine } from '../icons';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import SearchField from '../ui/SearchField';
import { FilmWatchLink } from './FilmReleaseLink.jsx';
import MediaImage from '../MediaImage.jsx';
import { KIND_LABELS, STATUS_LABELS } from '../writers-room/labels.js';
import useWritingLibrary from '../../hooks/useWritingLibrary';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import useUrlParams from '../../hooks/useUrlParams';
import { useSocketResource } from '../../hooks/useSocketResource';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import { filmDefaultTake, filmScript, filmShotStatus } from '../../lib/filmScript.js';
import { formatDateShort, formatDurationSec, plural, formatCount } from '../../lib/formatters';
import { safeReadJsonStorage } from '../../lib/safeStorage.js';
import { FILM_COVERAGE_SEGMENTS, filmLibrarySummary } from '../../lib/filmLibrarySummary.js';
import { threadForProject } from '../../lib/creativeProjectPhase.js';
import useOpenThreadIndex from '../../hooks/useOpenThreadIndex';
import ThreadNextStepLine from '../threads/ThreadNextStepLine';

const events = ['writers-room:work-changed'];

// Library filters live in the URL so opening a film and pressing Back restores them. A missing
// parameter means the default: screenplays, still in progress, most recently updated.
const STATUS_FILTERS = {
  'in-progress': { label: 'In progress', status: 'active' },
  completed: { label: 'Completed', status: 'complete' },
  archived: { label: 'Archived', status: 'archived' },
  all: { label: 'All statuses', status: undefined },
};
const ALL_KINDS = 'all';
// Router state a film link carries so the film's "All drafts" link returns to this library view.
const libraryState = search => ({ filmLibrary: search });
const filmPath = work => `/film/${encodeURIComponent(work.id)}`;

// Only the featured project needs a body. The rest of the library stays on
// paged summaries, even when a screenplay has hundreds of shots.
function FeaturedFilm({ work, resume, search }) {
  const { data, error, refetch } = useSocketResource(
    ({ signal }) => getWritersRoomWork(work.id, { signal, silent: true }), { events, resourceKey: work.id, matchesEvent: payload => payload?.workId === work.id },
  );
  const plan = useMemo(() => typeof data?.activeDraftBody === 'string' ? filmScript(data.activeDraftBody) : null, [data]);
  const [cover, setCover] = useState('');
  const [failed, setFailed] = useState([]);
  const ready = plan?.scenes.length && !plan.issues.length;
  const shots = ready ? plan.scenes : [];
  const statuses = shots.map(filmShotStatus);
  const withPicture = statuses.filter(status => status !== 'none').length;
  const stillsApproved = statuses.filter(status => status === 'still-approved').length;
  const clipsApproved = statuses.filter(status => status === 'clip-approved').length;
  const linked = shots.filter(item => item.takes.length);
  const resumeShot = resume?.draft && resume.draft === data?.activeDraftVersionId && shots.find(item => item.sceneId === resume.shot);
  const posters = linked.flatMap(item => {
    const still = filmDefaultTake({ takes: item.takes.filter(take => !failed.includes(take.src)) }, { kind: 'still' });
    return still ? [{ ...still, id: item.sceneId }] : [];
  });
  const poster = posters.find(item => item.id === cover) || posters.find(item => item.id === resumeShot?.sceneId) || posters[0];
  // The director's chosen poster leads until a strip tile is picked or its file fails to load; the shot link and strip stay on shot stills.
  const chosen = data ? data.posterFile : work.posterFile;
  const chosenSrc = !cover && chosen ? `/data/images/${encodeURIComponent(chosen)}` : null;
  const coverSrc = chosenSrc && !failed.includes(chosenSrc) ? chosenSrc : poster?.src;
  const path = filmPath(work);
  const suffix = resumeShot ? '/' + encodeURIComponent(resumeShot.sceneId) : '';
  const script = path + '/script' + suffix;
  const version = data?.drafts?.find(item => item.id === data.activeDraftVersionId);
  return <section className="film-feature" aria-label="Featured film">
    {coverSrc && <MediaImage cover className="film-cover" key={coverSrc} alt="" src={coverSrc} onError={() => setFailed(prev => [...prev, coverSrc])} />}
    <div className="film-feature-copy">
      <div className="film-eyebrow flex flex-wrap items-center gap-2"><Clapperboard size={16} />{resumeShot ? 'Continue working' : 'Recently updated'}
        {version && <span className="film-edition">{version.label}</span>}
      </div>
      <h2>{work.title}</h2>
      {ready ? <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm tabular-nums">
        <span className="inline-flex items-center gap-1.5"><Clock3 size={15} />{formatDurationSec(plan.duration)}</span>
        <span>{plural(plan.sections.length, 'scene')}</span>
        <span>{plural(shots.length, 'shot')}</span>
      </div> : <p className="text-sm">{plan?.issues.length ? 'Check the timing notes in the script' : plural(work.wordCount, 'word')}</p>}
      {ready && <div className="film-coverage">
        <div className="flex h-1 gap-px overflow-hidden rounded" aria-hidden="true">
          {shots.map((item, index) => <span key={item.sceneId} style={{ flex: item.endSec - item.startSec }} className={statuses[index] !== 'none' ? 'has-picture' : ''} />)}
        </div>
        <span>{plural(withPicture, 'shot')} with picture · {plural(stillsApproved, 'still')} approved · {plural(clipsApproved, 'clip')} approved</span>
      </div>}
      {error && <button type="button" className="film-btn" onClick={() => refetch()}>Retry preview</button>}
      <div className="mt-2 flex flex-wrap gap-2">
        {ready ? <>
          <Link className="film-btn primary" state={libraryState(search)} to={suffix ? path + '/shot' + suffix : path}>{resumeShot ? `Resume shot ${resumeShot.sceneId}` : 'Open editor'} <ArrowRight size={16} /></Link>
          <Link className="film-btn glass" state={libraryState(search)} to={script}><PencilLine size={15} /> Edit script</Link>
        </> : <Link className="film-btn primary" state={libraryState(search)} to={script}><PencilLine size={16} /> Open screenplay</Link>}
        <FilmWatchLink url={data?.releaseUrl ?? work.releaseUrl} className="film-btn glass" />
      </div>
    </div>
    {poster && <div className="film-contact flex min-w-0 flex-col items-end gap-2">
      <Link className="film-frame-link" state={libraryState(search)} to={path + '/shot/' + encodeURIComponent(poster.id)}>Shot {poster.id} <ArrowUpRight size={14} /></Link>
      {posters.length > 1 && <div className="flex max-w-full gap-2 overflow-auto p-1" role="group" aria-label="Preview stills">
        {posters.slice(0, 6).map(item => <button key={item.id} type="button" aria-pressed={poster.id === item.id}
          aria-label={`Preview shot ${item.id}`} onClick={() => setCover(item.id)}>
          <MediaImage thumbnail alt="" src={item.src} loading="lazy" onError={() => setFailed(prev => [...prev, item.src])} />
        </button>)}
      </div>}
    </div>}
  </section>;
}

function ProjectRow({ work, search, thread }) {
  const path = filmPath(work);
  const Icon = work.kind === 'screenplay' ? Film : BookOpen;
  const film = filmLibrarySummary(work.film);
  return <li className="film-project">
    <Link className="film-project-name" state={libraryState(search)} to={path}>
      <span className="film-project-icon">{film?.poster
        ? <MediaImage thumbnail alt="" src={film.poster} loading="lazy" className="h-full w-full rounded-[inherit] object-cover" />
        : <Icon size={20} />}</span>
      <span className="min-w-0"><strong className="block break-words font-semibold">{work.title}</strong>
        <span className="text-xs text-port-text-muted">{KIND_LABELS[work.kind]} · {plural(work.wordCount, 'word')}
          {film && <> · <span className="tabular-nums">{formatDurationSec(film.runtimeSec)}</span></>}</span>
        {work.scriptMatch && <span className="mt-0.5 block break-words text-xs italic text-port-text-muted" data-testid="film-row-script-match">{work.scriptMatch}</span>}
        {film && <span className="mt-1 block max-w-xs">
          <span className="flex h-1 gap-px overflow-hidden rounded bg-port-border" aria-hidden="true" data-testid="film-row-coverage">
            {FILM_COVERAGE_SEGMENTS.map(({ id }) => film.byStatus[id] > 0 && <span key={id} data-status={id} style={{ flex: film.byStatus[id] }}
              className={id === 'none' ? '' : id.endsWith('approved') ? 'bg-port-success' : 'bg-port-accent'} />)}
          </span>
          <span className="text-xs text-port-text-muted">{film.text}</span>
        </span>}
        {thread && <ThreadNextStepLine thread={thread} link={false} className="mt-1" />}
      </span>
    </Link>
    <span className="flex min-w-0 flex-col items-start gap-1">
      <span className="film-status" data-status={work.status}>{STATUS_LABELS[work.status] || 'Unspecified'}</span>
      <FilmWatchLink url={work.releaseUrl} />
    </span>
    <span className="film-versions">{plural(work.draftCount, 'version')}</span>
    <span className="film-date">{formatDateShort(work.updatedAt)}</span>
    <Link className="film-btn" aria-label={`Edit script for ${work.title}`} state={libraryState(search)} to={path + '/script'}><PencilLine size={15} /> Script</Link>
    <Link className="film-row-open" state={libraryState(search)} to={path} aria-label={`Open editor for ${work.title}`}><ChevronRight size={17} /></Link>
  </li>;
}

export default function FilmLibrary() {
  const [params, updateParams] = useUrlParams();
  const { search } = useLocation();
  const q = params.get('q') || '';
  const requestedKind = params.get('kind');
  const kind = requestedKind === ALL_KINDS ? '' : Object.hasOwn(KIND_LABELS, requestedKind) ? requestedKind : 'screenplay';
  const sort = params.get('sort') === 'title' ? 'title' : 'recent';
  const statusKey = Object.hasOwn(STATUS_FILTERS, params.get('status')) ? params.get('status') : 'in-progress';
  const [term, setTerm] = useState(q);
  const [schedule, cancel] = useCancelableDebounce();
  const [last] = useState(() => safeReadJsonStorage('film.lastShot'));
  const library = useWritingLibrary({ kind: kind || undefined, q: q || undefined, sort, status: STATUS_FILTERS[statusKey].status });
  const { index: threadIndex } = useOpenThreadIndex();
  // Back/forward or "Browse all writing" change the URL query without typing.
  useEffect(() => { setTerm(prev => (prev.trim() === q ? prev : q)); }, [q]);
  const changeTerm = value => { setTerm(value); schedule(() => updateParams({ q: value.trim() }, { replace: true }), 220); };
  const empty = library.loaded && !library.items.length && !library.error;
  const initial = !term && !q && kind === 'screenplay' && sort === 'recent' && statusKey === 'in-progress';
  const feature = initial && (library.items.find(item => item.id === last?.work) || library.items[0]);
  return <div className="film-library mx-auto max-w-7xl">
    {feature && <FeaturedFilm key={feature.id} work={feature} resume={last?.work === feature.id ? last : null} search={search} />}
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto flex items-center gap-2 text-lg font-semibold">Projects {library.total != null && <span className="film-count">{formatCount(library.total)}</span>}</h2>
      <div className="min-w-40 flex-1 sm:w-64 sm:flex-none">
        <SearchField label="Search projects" placeholder="Search titles and scripts" value={term} onChange={value => {
          if (value) changeTerm(value);
          else { cancel(); setTerm(''); updateParams({ q: null }, { replace: true }); }
        }} />
      </div>
      <select className="film-field" aria-label="Project type" value={kind || ALL_KINDS} onChange={e => updateParams({ kind: e.target.value === 'screenplay' ? null : e.target.value })}>
        <option value="screenplay">Screenplays</option><option value={ALL_KINDS}>All writing</option>
        {Object.entries(KIND_LABELS).filter(([key]) => key !== 'screenplay').map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <select className="film-field" aria-label="Project status" value={statusKey} onChange={e => updateParams({ status: e.target.value === 'in-progress' ? null : e.target.value })}>
        {Object.entries(STATUS_FILTERS).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
      </select>
      <select className="film-field" aria-label="Sort projects" value={sort} onChange={e => updateParams({ sort: e.target.value === 'recent' ? null : e.target.value })}>
        <option value="recent">Last updated</option><option value="title">Title A–Z</option>
      </select>
    </div>
    {library.items.length > 0 && <ul className="film-panel overflow-hidden" aria-label="Film projects">
      <li className="film-project film-columns film-eyebrow" aria-hidden="true"><span>Title</span><span>Status</span><span>Drafts</span><span>Updated</span></li>
      {library.items.map(work => <ProjectRow key={work.id} work={work} search={search} thread={threadForProject(threadIndex, 'film', work)} />)}
    </ul>}
    {empty && <div className="film-panel py-10 text-center">
      <Clapperboard className="mx-auto mb-3 text-port-text-muted" size={32} />
      <h3 className="font-medium">{initial ? 'Start a screenplay or adapt existing writing' : 'No matching projects'}</h3>
      <button type="button" className="film-btn mt-4" onClick={() => { cancel(); setTerm(''); updateParams({ q: null, kind: ALL_KINDS, status: 'all' }); }}>Browse all writing</button>
    </div>}
    {(library.hasMore || library.loading || library.error) && <InfiniteScrollFooter hasMore={library.hasMore} loading={library.loading} error={library.error}
      onLoadMore={library.error?.code === 'CURSOR_EXPIRED' ? library.reload : library.loadMore} />}
  </div>;
}
