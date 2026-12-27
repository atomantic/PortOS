// "Continue": the creative project last worked on as one large picture, and the next eight as tiles.
// Each source loads and fails on its own so one outage never blanks the others; threads are one more read,
// refreshed on `brain:threads:changed`. A strip below them shows up to four ideas nobody has judged yet.

import { useEffect, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { AlertTriangle, ArrowRight, Pin } from '../../icons';
import MediaImage from '../../MediaImage';
import VideoArtifactThumbnail from '../../musicVideo/VideoArtifactThumbnail.jsx';
import { takeSrc } from '../../storyboards/storyboardArt.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import useOpenThreadIndex from '../../../hooks/useOpenThreadIndex';
import { listMusicVideoProjectSummaries } from '../../../services/apiMusicVideoProjects.js';
import { listWritersRoomWorks } from '../../../services/apiWritersRoom.js';
import { listCreativeDirectorProjects } from '../../../services/apiCreativeDirector.js';
import { listRecentPipelineIssues } from '../../../services/apiPipelineSeries.js';
import { listCodeAnimationProjects } from '../../../services/apiCodeAnimation.js';
import { listStorySessionsPage } from '../../../services/apiStoryBuilder.js';
import { listStoryboards } from '../../../services/apiStoryboards.js';
import { listMoodBoards } from '../../../services/apiMoodBoard.js';
import { listDawSessions } from '../../../services/apiDaw.js';
import { listSketches } from '../../../services/apiCreativeSketches.js';
import { ideaPicture } from '../../ideas/ideaRows';
import { imageSrcForJob, videoPosterForJob } from '../../../lib/creativeDirectorPreview.js';
import { moodBoardItemSrc, moodBoardPosterSrc } from '../../../lib/moodBoardItemSrc.js';
import {
  CREATIVE_SOURCE_LISTS, CREATIVE_SUITES, buildCreativeRows, creativeFilmGlance, creativeNextStepText,
  creativeProjectStatusLabel, creativeResumePath, missesVisit, pickContinueRow, pickFirstRows, readCreativeVisits,
} from '../../../lib/creativeProjectPhase.js';
import { timeAgo } from '../../../lib/formatters';
import './creativeInProgress.css';

const TILE_COUNT = 8;
const TILES_PER_KIND = 3;
// The large project, the tiles and one more, so a list cut off here always leads to "Show all".
const SOURCE_LIMIT = TILE_COUNT + 2;
const FULL_LIMIT = 100;
// Show what has arrived after this long, so one slow source does not hold the picture back.
const SETTLE_MS = 2500;

const MV_EVENTS = ['music-video:project:changed'];
const CD_EVENTS = ['creative-director:project:changed'];
const FILM_EVENTS = ['writers-room:work-changed'];
// Issue writes announce on their series' channel.
const ISSUE_EVENTS = ['pipeline-series:changed'];
const CODE_ANIMATION_EVENTS = ['code-animation:changed'];
const STORY_EVENTS = ['story-builder:changed'];
const STORYBOARD_EVENTS = ['storyboard:changed'];
const MOOD_BOARD_EVENTS = ['mood-board:changed'];
const DAW_EVENTS = ['daw:changed'];
const IDEA_EVENTS = ['creative-sketch:changed'];
const IDEA_COUNT = 4;

const itemsOf = (page) => (Array.isArray(page) ? page : page.items);

/** Reads the newest projects of a kind. One opened lately can be older than those, and then the full list is read. */
const newest = (suite, list) => async (limit, visits) => {
  const items = itemsOf(await list(limit));
  if (limit === FULL_LIMIT || items.length < limit || !missesVisit(suite, items, visits)) return items;
  return itemsOf(await list(FULL_LIMIT));
};

const fetchMusicVideo = newest('music-video', (limit) => listMusicVideoProjectSummaries({ limit, statusFilter: 'in-progress', sort: 'updated' }, { silent: true }));
const fetchFilm = async () => itemsOf(await listWritersRoomWorks({ kind: 'screenplay', status: 'active', sort: 'recent', limit: FULL_LIMIT }, { silent: true }));
const fetchCreativeDirector = newest('creative-director', (limit) => listCreativeDirectorProjects({ limit, statusFilter: 'in-progress', sort: 'updated', silent: true }));
const fetchPipelineIssues = newest('pipeline-issue', (limit) => listRecentPipelineIssues({ limit, status: 'draft,running,needs-review' }, { silent: true }));
const fetchCodeAnimation = newest('code-animation', (limit) => listCodeAnimationProjects({ limit, kind: 'film', sort: 'updated' }));
const fetchStories = newest('story-builder', (limit) => listStorySessionsPage({ limit, status: 'in-progress' }, { silent: true }));
const fetchStoryboards = newest('storyboard', (limit) => listStoryboards({ silent: true }, { limit, offset: 0 }));
const fetchMoodBoards = newest('mood-board', (limit) => listMoodBoards({ limit, silent: true }));
// Pictures come first: a strip of thumbnails says more than a strip of titles.
const fetchIdeas = async () => {
  const ideas = itemsOf(await listSketches({ unrated: true, limit: 12 }, { silent: true }));
  return [...ideas.filter(ideaPicture), ...ideas.filter((idea) => !ideaPicture(idea))].slice(0, IDEA_COUNT);
};
const fetchDawSessions = async () => itemsOf(await listDawSessions({ silent: true }));

const pictureOf = (src) => (src ? { src } : null);

/** A project's picture as `{ src, video? }`; `video` is the file to take a frame from when `src` cannot load. */
function projectPicture(suite, project) {
  if (suite === 'music-video') {
    const { preview } = project;
    // An imported draft has no saved poster: the artifact route cuts one from the video.
    if (preview?.source === 'animatic') return { src: `${preview.src}&size=thumb`, video: preview.src };
    return pictureOf(project.poster);
  }
  if (suite === 'film') return pictureOf(creativeFilmGlance(project)?.poster);
  if (suite === 'creative-director') {
    const { kind, jobId } = project.renderPreview || {};
    return pictureOf(kind === 'video' ? videoPosterForJob(jobId) : kind === 'image' ? imageSrcForJob(jobId) : null);
  }
  if (suite === 'storyboard') return pictureOf(takeSrc(project.cover));
  if (suite === 'mood-board') return pictureOf(moodBoardPosterSrc(project) || (project.previewItems || []).map(moodBoardItemSrc).find(Boolean));
  return null;
}

function projectName(suite, project) {
  const name = project.name || project.title || 'Untitled';
  return suite === 'pipeline-issue' ? `#${project.number} ${name}` : name;
}

const nextStep = (thread) => (thread ? `Next: ${creativeNextStepText(thread)}` : null);
const joined = (parts) => parts.filter(Boolean).join(' · ');

function Picture({ picture, large = false, className, onReady, onMissing }) {
  const [posterFailed, setPosterFailed] = useState(false);
  if (posterFailed) return <VideoArtifactThumbnail src={picture.video} className={className} onLoadedData={onReady} onError={onMissing} />;
  return (
    <MediaImage
      src={picture.src}
      cover={large}
      thumbnail={!large}
      alt=""
      className={className}
      loading={large ? undefined : 'lazy'}
      onLoad={onReady}
      onError={picture.video ? () => setPosterFailed(true) : onMissing}
    />
  );
}

/** `loading | ready | missing`. The picture stays mounted while missing, so one that arrives from a peer still appears. */
function usePictureState(picture) {
  const [seen, setSeen] = useState(null);
  const src = picture?.src;
  const state = !src ? 'missing' : seen?.src === src ? seen.state : 'loading';
  return { state, onReady: () => setSeen({ src, state: 'ready' }), onMissing: () => setSeen({ src, state: 'missing' }) };
}

function WaitingPill() {
  return (
    <span className="port-media-overlay-strong inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-port-warning" />Waiting on you
    </span>
  );
}

function Hero({ row, name, picture, to }) {
  const { suite, project, thread, waiting } = row;
  const { state, onReady, onMissing } = usePictureState(picture);
  const status = (suite === 'film' && creativeFilmGlance(project)?.detail) || creativeProjectStatusLabel(suite, project);
  const edited = timeAgo(project.updatedAt, '');
  return (
    <section aria-label={name} data-picture={state} className="continue-hero always-dark">
      {picture && <Picture key={`glow ${picture.src}`} picture={picture} className="continue-hero-glow" />}
      {picture && <Picture key={picture.src} picture={picture} large className="continue-hero-picture" onReady={onReady} onMissing={onMissing} />}
      <div className="continue-hero-copy">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-gray-200">
          {joined([CREATIVE_SUITES[suite], project.seriesName])}
          {waiting && <WaitingPill />}
        </p>
        <h3 title={name} className="continue-hero-name text-white">{name}</h3>
        <p className="line-clamp-1 text-sm text-gray-200">{nextStep(thread) || joined([status, edited && `${status ? 'edited' : 'Edited'} ${edited}`])}</p>
        <Link to={to} className="port-btn port-btn-primary mt-2 min-h-11 px-5 after:absolute after:inset-0">
          Continue<span className="sr-only"> {name}</span> <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}

function Tile({ row, name, picture, to }) {
  const { suite, project, thread, waiting } = row;
  const { state, onReady, onMissing } = usePictureState(picture);
  const line = nextStep(thread) || joined([CREATIVE_SUITES[suite], project.seriesName, timeAgo(project.updatedAt, '')]);
  const pin = thread?.pinned === true && <Pin size={12} aria-hidden="true" className="mr-1.5 inline text-port-text-muted" />;
  return (
    <li className="min-w-0">
      <Link to={to} data-picture={state} className="continue-tile group" aria-label={[name, line, waiting && 'Waiting on you', pin && 'Pinned'].filter(Boolean).join(', ')}>
        <span className="continue-tile-art">
          {picture && <Picture key={picture.src} picture={picture} className="continue-tile-picture" onReady={onReady} onMissing={onMissing} />}
          {state === 'missing' && <span title={name} className="continue-tile-plain">{pin}{name}</span>}
          {waiting && <span className="absolute bottom-2 left-2"><WaitingPill /></span>}
        </span>
        {state !== 'missing' && <span title={name} className="block truncate text-sm font-medium text-port-text">{pin}{name}</span>}
        <span className="block truncate text-xs text-port-text-muted">{line}</span>
      </Link>
    </li>
  );
}

/** The newest ideas nobody has judged yet; nothing at all when there are none. */
function NewIdeas({ ideas }) {
  return (
    <section aria-labelledby="new-ideas-heading" className="px-4 pb-4 pt-1">
      <h3 id="new-ideas-heading" className="mb-2 text-sm font-medium text-port-text">
        <Link to="/creative-commission" className="port-hit-target-24 inline-flex items-center gap-1.5 hover:underline">New ideas <ArrowRight size={14} aria-hidden="true" /></Link>
      </h3>
      <ul className="continue-ideas">
        {ideas.map((idea) => <NewIdea key={idea.id} idea={idea} />)}
      </ul>
    </section>
  );
}

function NewIdea({ idea }) {
  const picture = ideaPicture(idea);
  const { state, onReady, onMissing } = usePictureState(picture);
  return (
    <li className="min-w-0">
      <Link to={`/creative-commission?sketch=${encodeURIComponent(idea.id)}`} data-picture={state} aria-label={idea.title} title={idea.title} className="continue-tile group">
        <span className="continue-tile-art">
          {picture && <Picture picture={picture} className="continue-tile-picture" onReady={onReady} onMissing={onMissing} />}
          {state === 'missing' && <span className="continue-tile-plain">{idea.title}</span>}
        </span>
      </Link>
    </li>
  );
}

function LoadingCard() {
  return (
    <div role="status">
      <span className="sr-only">Loading…</span>
      <div className="continue-hero" />
      <div className="continue-grid animate-pulse p-4">
        {Array.from({ length: TILE_COUNT }, (_, index) => (
          <div key={index} className="continue-tile">
            <span className="continue-tile-art" />
            <span className="my-1 block h-3 w-2/3 rounded bg-port-border/60" />
            <span className="my-0.5 block h-3 w-1/3 rounded bg-port-border/40" />
          </div>
        ))}
      </div>
      {/* Room for "Show all", so the cards below stay put when the tiles arrive. */}
      <div className="h-8" />
    </div>
  );
}

const EMPTY_LINKS = [['/film', 'Film'], ['/music-video', 'Music Video'], ['/mood-boards', 'Mood Boards'], ['/music/daw', 'Music']];

export default function CreativeInProgressWidget() {
  const [showAll, setShowAll] = useState(false);
  const [settled, setSettled] = useState(false);
  // Read once per visit to the page, so the large project does not change under the pointer.
  const [visits] = useState(readCreativeVisits);
  const limit = useRef(SOURCE_LIMIT);
  const sources = [
    { suite: 'music-video', ...useSocketResource(() => fetchMusicVideo(limit.current, visits), { events: MV_EVENTS }) },
    { suite: 'film', ...useSocketResource(fetchFilm, { events: FILM_EVENTS, coalesceMs: 2000 }) },
    { suite: 'creative-director', ...useSocketResource(() => fetchCreativeDirector(limit.current, visits), { events: CD_EVENTS }) },
    { suite: 'pipeline-issue', ...useSocketResource(() => fetchPipelineIssues(limit.current, visits), { events: ISSUE_EVENTS, coalesceMs: 2000 }) },
    { suite: 'code-animation', ...useSocketResource(() => fetchCodeAnimation(limit.current, visits), { namespace: 'code-animation', events: CODE_ANIMATION_EVENTS, coalesceMs: 2000 }) },
    { suite: 'story-builder', ...useSocketResource(() => fetchStories(limit.current, visits), { events: STORY_EVENTS, coalesceMs: 2000 }) },
    { suite: 'storyboard', ...useSocketResource(() => fetchStoryboards(limit.current, visits), { events: STORYBOARD_EVENTS }) },
    { suite: 'mood-board', ...useSocketResource(() => fetchMoodBoards(limit.current, visits), { events: MOOD_BOARD_EVENTS, coalesceMs: 2000 }) },
    { suite: 'daw', ...useSocketResource(fetchDawSessions, { events: DAW_EVENTS, coalesceMs: 2000 }) },
  ];
  const { threads, index: threadIndex } = useOpenThreadIndex();
  const ideas = useSocketResource(fetchIdeas, { events: IDEA_EVENTS, coalesceMs: 2000 });
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);

  const reads = [...sources.map((source) => ({ ...source, list: CREATIVE_SOURCE_LISTS[source.suite] })), { ...threads, list: 'next steps' }];
  const failed = [...reads, { ...ideas, list: 'new ideas' }].filter((read) => !read.data && read.error);
  const pending = reads.some((read) => !read.data && !read.error);
  const rows = buildCreativeRows(Object.fromEntries(sources.map(({ suite, data }) => [suite, data])), threadIndex);
  const hero = pickContinueRow(rows, visits);
  const others = rows.filter((row) => row !== hero);
  const tiles = showAll ? others : pickFirstRows(others, TILE_COUNT, TILES_PER_KIND);
  const loading = pending && !(settled && hero);
  const card = (row) => ({
    row,
    name: projectName(row.suite, row.project),
    picture: projectPicture(row.suite, row.project),
    to: creativeResumePath(row.suite, row.project, visits),
  });
  const keyOf = ({ suite, project }) => `${suite}:${project.id}`;
  const toggleAll = () => {
    setShowAll((value) => !value);
    if (limit.current === FULL_LIMIT) return;
    limit.current = FULL_LIMIT;
    sources.filter(({ data }) => data?.length === SOURCE_LIMIT).forEach(({ refetch }) => refetch());
  };

  return (
    <div className="@container h-full min-w-0 overflow-hidden rounded-xl border border-port-border bg-port-card">
      <h2 className={hero || loading ? 'sr-only' : 'px-4 pt-4 text-sm font-semibold text-port-text'}>Continue</h2>
      {loading && <LoadingCard />}
      {!loading && hero && <Hero key={keyOf(hero)} {...card(hero)} />}
      {!loading && tiles.length > 0 && (
        <ul aria-label="More projects" className="continue-grid p-4">
          {tiles.map((row) => <Tile key={keyOf(row)} {...card(row)} />)}
        </ul>
      )}
      {!loading && others.length > TILE_COUNT && (
        <button type="button" aria-expanded={showAll} onClick={toggleAll} className="port-hit-target-24 mb-3 ml-4 block text-sm text-port-accent hover:underline">
          {showAll ? 'Show fewer' : 'Show all'}
        </button>
      )}
      {!loading && ideas.data?.length > 0 && <NewIdeas ideas={ideas.data} />}
      {!loading && !hero && failed.length === 0 && (
        <p className="p-4 pt-2 text-sm text-port-text-muted">
          Nothing in progress. Start in {EMPTY_LINKS.map(([to, label], index) => (
            <span key={to}>{index > 0 && (index === EMPTY_LINKS.length - 1 ? ' or ' : ', ')}<Link to={to} className="text-port-accent hover:underline">{label}</Link></span>
          ))}.
        </p>
      )}
      {failed.length > 0 && (
        <div role="alert" className="flex items-center gap-2 border-t border-port-border px-4 py-2 text-sm text-port-text-muted">
          <AlertTriangle size={14} className="shrink-0 text-port-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1">Could not load {failed.map((read) => read.list).join(', ')}.</span>
          <button type="button" onClick={() => failed.forEach((read) => read.refetch())} className="port-btn">Retry</button>
        </div>
      )}
    </div>
  );
}
