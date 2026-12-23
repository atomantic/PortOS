// What is being made across Music Video, Film, Creative Director, Pipeline issues, Code Animation films and
// Story Builder stories, what is waiting on the user, and each project's next step from its open Brain thread.
// Each source loads and fails on its own so one outage never blanks the others; threads are one more read,
// refreshed on `brain:threads:changed`.

import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { AlertTriangle, Check, Clapperboard, Loader2, Palette, Pin } from '../../icons';
import MediaImage from '../../MediaImage';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { listMusicVideoProjectSummaries } from '../../../services/apiMusicVideoProjects.js';
import { listWritersRoomWorks } from '../../../services/apiWritersRoom.js';
import { listCreativeDirectorProjects } from '../../../services/apiCreativeDirector.js';
import { listRecentPipelineIssues } from '../../../services/apiPipelineSeries.js';
import { listCodeAnimationProjects } from '../../../services/apiCodeAnimation.js';
import { listStorySessionsPage } from '../../../services/apiStoryBuilder.js';
import { listStoryboards } from '../../../services/apiStoryboards.js';
import AddToThreadButton from '../../threads/AddToThreadButton';
import ThreadNextStepLine from '../../threads/ThreadNextStepLine';
import useOpenThreadIndex from '../../../hooks/useOpenThreadIndex';
import { imageSrcForJob, videoPosterForJob } from '../../../lib/creativeDirectorPreview.js';
import {
  CREATIVE_SOURCE_LISTS, CREATIVE_SUITES, CREATIVE_THREAD_KINDS, buildCreativeRows, creativeFilmGlance,
  creativeProjectPath, creativeProjectStatusLabel,
} from '../../../lib/creativeProjectPhase.js';
import { timeAgo } from '../../../lib/formatters';
import { safeReadStorage, safeWriteStorage } from '../../../lib/safeStorage';

// Per-browser marker, like While You Were Away: "Mark seen" advances it, and
// rows updated after it carry a dot.
const LAST_SEEN_KEY = 'portos.creativeInProgress.lastSeen';
const MAX_ROWS = 10;
const MV_LIMIT = 8;
const SOURCE_LIMIT = 8;

const MV_EVENTS = ['music-video:project:changed'];
const CD_EVENTS = ['creative-director:project:changed'];
const FILM_EVENTS = ['writers-room:work-changed'];
// Issue writes announce on their series' channel.
const ISSUE_EVENTS = ['pipeline-series:changed'];
const CODE_ANIMATION_EVENTS = ['code-animation:changed'];
// Story Builder announces no change events; it reads on mount and on reconnect or tab show.
const STORY_EVENTS = [];
const STORYBOARD_EVENTS = ['storyboard:changed'];

const readLastSeen = () => {
  const raw = safeReadStorage(LAST_SEEN_KEY);
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? time : null;
};

// Each source resolves to `{ items, total }`: `total` is the server's count of
// the filtered set, so "+N more" counts rows beyond the page too. An envelope
// without a numeric total counts only the rows it carried.
const asPage = (page) => {
  const items = Array.isArray(page) ? page : page.items;
  return { items, total: Number.isFinite(page?.total) ? page.total : items.length };
};

const fetchMusicVideo = async () => asPage(await listMusicVideoProjectSummaries({ limit: MV_LIMIT, statusFilter: 'in-progress', sort: 'updated' }, { silent: true }));
const fetchFilm = async () => asPage(await listWritersRoomWorks({ kind: 'screenplay', status: 'active', sort: 'recent', limit: 50 }, { silent: true }));
const fetchCreativeDirector = async () => asPage(await listCreativeDirectorProjects({ view: 'summary', silent: true }));
const fetchPipelineIssues = async () => asPage(await listRecentPipelineIssues({ limit: SOURCE_LIMIT, status: 'draft,running,needs-review' }, { silent: true }));
const fetchCodeAnimation = async () => asPage(await listCodeAnimationProjects({ limit: SOURCE_LIMIT, kind: 'film', sort: 'updated' }));
const fetchStories = async () => asPage(await listStorySessionsPage({ limit: SOURCE_LIMIT, status: 'in-progress' }, { silent: true }));
const fetchStoryboards = async () => asPage(await listStoryboards({ silent: true }, { limit: SOURCE_LIMIT, offset: 0 }));

function rowIdentity(suite, project) {
  if (suite === 'code-animation' || suite === 'story-builder') return { name: project.title, poster: null };
  if (suite === 'pipeline-issue') return { name: `#${project.number} ${project.title}`, poster: null };
  if (suite === 'film') {
    const glance = creativeFilmGlance(project);
    return { name: project.title, poster: glance?.poster ?? null, detail: glance?.detail ?? null };
  }
  if (suite === 'creative-director') {
    const preview = project.renderPreview;
    const poster = preview?.kind === 'video' ? videoPosterForJob(preview.jobId)
      : preview?.kind === 'image' ? imageSrcForJob(preview.jobId) : null;
    return { name: project.name, poster };
  }
  return { name: project.name, poster: project.poster || null };
}

// The row's next step: its thread's next line (with the due date when it has one), or, once threads have
// loaded and none names this record, the control that starts one. While threads are unread or failed the row
// shows neither, so "no thread" is never claimed without having read them.
function NextStep({ row, name, threadsReady, onAttached }) {
  const { suite, project, thread } = row;
  if (thread) return <ThreadNextStepLine thread={thread} />;
  if (!threadsReady) return null;
  return (
    <AddToThreadButton
      kind={CREATIVE_THREAD_KINDS[suite]}
      id={project.id}
      label={name || 'Untitled'}
      buttonText="Add next step"
      size="sm"
      onAttached={onAttached}
    />
  );
}

function Row({ row, lastSeen, threadsReady, onThreadAttached }) {
  const { suite, project, waiting } = row;
  const { name, poster, detail } = rowIdentity(suite, project);
  const status = creativeProjectStatusLabel(suite, project);
  const updated = Date.parse(project.updatedAt);
  const changed = lastSeen != null && Number.isFinite(updated) && updated > lastSeen;
  return (
    <li className="rounded-lg border border-port-border bg-port-bg/40 hover:border-port-accent/40 transition-colors">
      <Link to={creativeProjectPath(suite, project)} className="flex items-center gap-3 p-2">
        <div className="w-14 aspect-video shrink-0 rounded overflow-hidden bg-port-bg border border-port-border flex items-center justify-center text-gray-600">
          {poster
            ? <MediaImage src={poster} thumbnail={suite === 'film'} alt="" className="w-full h-full object-cover" />
            : <Clapperboard size={16} aria-hidden="true" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            {changed && <span role="img" aria-label="Changed since you last marked seen" className="w-2 h-2 rounded-full bg-port-accent shrink-0" />}
            {row.thread?.pinned === true && <span role="img" aria-label="Pinned" title="Pinned thread" className="text-port-accent shrink-0"><Pin size={12} aria-hidden="true" /></span>}
            <span className="text-sm text-gray-200 truncate">{name || 'Untitled'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-gray-500">
            <span>{CREATIVE_SUITES[suite]}</span>
            {project.seriesName && <span>· {project.seriesName}</span>}
            {status && <span className="text-gray-400">· {status}</span>}
            <span className="hidden @sm:inline">· {timeAgo(project.updatedAt, '')}</span>
          </div>
          {detail && <div className="text-xs text-gray-400 truncate">{detail}</div>}
        </div>
        {waiting && <span className="shrink-0 text-xs px-2 py-0.5 rounded-full bg-port-warning/15 text-port-warning">Waiting on you</span>}
      </Link>
      <div className="px-2 pb-2 pl-[4.25rem]">
        <NextStep row={row} name={name} threadsReady={threadsReady} onAttached={onThreadAttached} />
      </div>
    </li>
  );
}

export default function CreativeInProgressWidget() {
  const [lastSeen, setLastSeen] = useState(readLastSeen);
  const [showAll, setShowAll] = useState(false);
  const sources = [
    { suite: 'music-video', ...useSocketResource(fetchMusicVideo, { events: MV_EVENTS }) },
    { suite: 'film', ...useSocketResource(fetchFilm, { events: FILM_EVENTS, coalesceMs: 2000 }) },
    { suite: 'creative-director', ...useSocketResource(fetchCreativeDirector, { events: CD_EVENTS }) },
    { suite: 'pipeline-issue', ...useSocketResource(fetchPipelineIssues, { events: ISSUE_EVENTS, coalesceMs: 2000 }) },
    { suite: 'code-animation', ...useSocketResource(fetchCodeAnimation, { namespace: 'code-animation', events: CODE_ANIMATION_EVENTS, coalesceMs: 2000 }) },
    { suite: 'story-builder', ...useSocketResource(fetchStories, { events: STORY_EVENTS }) },
    { suite: 'storyboard', ...useSocketResource(fetchStoryboards, { events: STORYBOARD_EVENTS }) },
  ];
  const { threads, index: threadIndex } = useOpenThreadIndex();

  const failed = sources.filter((s) => !s.data && s.error);
  const pending = sources.some((s) => !s.data && !s.error);
  const rows = buildCreativeRows(Object.fromEntries(sources.filter((s) => s.data).map((s) => [s.suite, s.data.items])), threadIndex);
  // Rows the suites hold beyond the page each one returned.
  const unfetched = sources.reduce((sum, s) => sum + (s.data ? Math.max(0, s.data.total - s.data.items.length) : 0), 0);
  const shown = showAll ? rows : rows.slice(0, MAX_ROWS);
  const hiddenCount = rows.length + unfetched - shown.length;
  const hasDot = lastSeen != null && shown.some(({ project }) => Date.parse(project.updatedAt) > lastSeen);
  const threadsFailed = !threads.data && Boolean(threads.error);

  const markSeen = () => {
    const now = Date.now();
    safeWriteStorage(LAST_SEEN_KEY, new Date(now).toISOString());
    setLastSeen(now);
  };

  return (
    <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4 h-full">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Palette size={16} className="text-gray-500 shrink-0" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-white">Creative in progress</h2>
        </div>
        {hasDot && (
          <button
            type="button"
            onClick={markSeen}
            className="inline-flex items-center gap-1 px-2.5 min-h-[36px] text-xs bg-port-bg border border-port-border rounded-lg text-gray-300 hover:border-port-accent/50"
          >
            <Check size={12} aria-hidden="true" /> Mark seen
          </button>
        )}
      </div>

      {failed.map(({ suite, refetch }) => (
        <div key={suite} role="alert" className="mb-2 flex items-center gap-2 text-sm text-port-error">
          <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">Could not load {CREATIVE_SOURCE_LISTS[suite]}.</span>
          <button type="button" onClick={refetch} className="px-2.5 py-1.5 min-h-[36px] text-xs bg-port-bg border border-port-border rounded-lg text-gray-300 hover:border-port-accent/50">Retry</button>
        </div>
      ))}
      {threadsFailed && (
        <div role="alert" className="mb-2 flex items-center gap-2 text-sm text-port-warning">
          <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">Could not load next steps.</span>
          <button type="button" onClick={threads.refetch} className="px-2.5 py-1.5 min-h-[36px] text-xs bg-port-bg border border-port-border rounded-lg text-gray-300 hover:border-port-accent/50">Retry</button>
        </div>
      )}

      {shown.length > 0 && (
        <ul className="space-y-2">
          {shown.map((row) => (
            <Row
              key={`${row.suite}:${row.project.id}`}
              row={row}
              lastSeen={lastSeen}
              threadsReady={threadIndex !== null}
              onThreadAttached={threads.refetch}
            />
          ))}
        </ul>
      )}
      {(rows.length > MAX_ROWS || unfetched > 0) && (
        <button type="button" aria-expanded={showAll} onClick={() => setShowAll((value) => !value)} className="mt-2 text-xs text-port-accent hover:underline">
          {showAll ? 'Show fewer' : `Show all${hiddenCount > 0 ? ` (+${hiddenCount} more)` : ''}`}
        </button>
      )}

      {shown.length === 0 && pending && (
        <div role="status" className="flex items-center justify-center min-h-[80px]">
          <Loader2 aria-hidden="true" className="w-5 h-5 text-gray-500 animate-spin" />
          <span className="sr-only">Loading…</span>
        </div>
      )}
      {shown.length === 0 && !pending && failed.length === 0 && (
        <p className="text-sm text-gray-500">Nothing in progress. Start one from Music Video, Film, Creative Director, the Pipeline, Code Animation or Story Builder.</p>
      )}
    </div>
  );
}
