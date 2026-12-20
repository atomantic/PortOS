// What is being made across Music Video, Film and Creative Director, and what
// is waiting on the user. Reads the three suites' existing list endpoints; each
// source loads and fails on its own so one outage never blanks the others.

import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { AlertTriangle, Check, Clapperboard, Loader2, Palette } from '../../icons';
import MediaImage from '../../MediaImage';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { listMusicVideoProjectSummaries } from '../../../services/apiMusicVideoProjects.js';
import { listWritersRoomWorks } from '../../../services/apiWritersRoom.js';
import { listCreativeDirectorProjects } from '../../../services/apiCreativeDirector.js';
import { imageSrcForJob, videoPosterForJob } from '../../../lib/creativeDirectorPreview.js';
import {
  CREATIVE_SUITES, buildCreativeRows, creativeFilmGlance, creativeProjectPath, creativeProjectStatusLabel,
} from '../../../lib/creativeProjectPhase.js';
import { timeAgo } from '../../../lib/formatters';
import { safeReadStorage, safeWriteStorage } from '../../../lib/safeStorage';

// Per-browser marker, like While You Were Away: "Mark seen" advances it, and
// rows updated after it carry a dot.
const LAST_SEEN_KEY = 'portos.creativeInProgress.lastSeen';
const MAX_ROWS = 10;
const MV_LIMIT = 8;

const MV_EVENTS = ['music-video:project:changed'];
const CD_EVENTS = ['creative-director:project:changed'];
const FILM_EVENTS = ['writers-room:work-changed'];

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

function rowIdentity(suite, project) {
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

function Row({ row, lastSeen }) {
  const { suite, project, phase } = row;
  const { name, poster, detail } = rowIdentity(suite, project);
  const status = creativeProjectStatusLabel(suite, project);
  const updated = Date.parse(project.updatedAt);
  const changed = lastSeen != null && Number.isFinite(updated) && updated > lastSeen;
  const waiting = phase === 'waiting-on-you';
  return (
    <li>
      <Link
        to={creativeProjectPath(suite, project)}
        className="flex items-center gap-3 p-2 rounded-lg border border-port-border bg-port-bg/40 hover:border-port-accent/40 transition-colors"
      >
        <div className="w-14 aspect-video shrink-0 rounded overflow-hidden bg-port-bg border border-port-border flex items-center justify-center text-gray-600">
          {poster
            ? <MediaImage src={poster} thumbnail={suite === 'film'} alt="" className="w-full h-full object-cover" />
            : <Clapperboard size={16} aria-hidden="true" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            {changed && <span role="img" aria-label="Changed since you last marked seen" className="w-2 h-2 rounded-full bg-port-accent shrink-0" />}
            <span className="text-sm text-gray-200 truncate">{name || 'Untitled'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-gray-500">
            <span>{CREATIVE_SUITES[suite]}</span>
            {status && <span className="text-gray-400">· {status}</span>}
            <span className="hidden @sm:inline">· {timeAgo(project.updatedAt, '')}</span>
          </div>
          {detail && <div className="text-xs text-gray-400 truncate">{detail}</div>}
        </div>
        {waiting && <span className="shrink-0 text-xs px-2 py-0.5 rounded-full bg-port-warning/15 text-port-warning">Waiting on you</span>}
      </Link>
    </li>
  );
}

export default function CreativeInProgressWidget() {
  const [lastSeen, setLastSeen] = useState(readLastSeen);
  const sources = [
    { suite: 'music-video', ...useSocketResource(fetchMusicVideo, { events: MV_EVENTS }) },
    { suite: 'film', ...useSocketResource(fetchFilm, { events: FILM_EVENTS, coalesceMs: 2000 }) },
    { suite: 'creative-director', ...useSocketResource(fetchCreativeDirector, { events: CD_EVENTS }) },
  ];

  const failed = sources.filter((s) => !s.data && s.error);
  const pending = sources.some((s) => !s.data && !s.error);
  const rows = buildCreativeRows(Object.fromEntries(sources.filter((s) => s.data).map((s) => [s.suite, s.data.items])));
  // Rows the suites hold beyond the page each one returned.
  const unfetched = sources.reduce((sum, s) => sum + (s.data ? Math.max(0, s.data.total - s.data.items.length) : 0), 0);
  const shown = rows.slice(0, MAX_ROWS);
  const hasDot = lastSeen != null && shown.some(({ project }) => Date.parse(project.updatedAt) > lastSeen);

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
          <span className="min-w-0 flex-1">Could not load {CREATIVE_SUITES[suite]} projects.</span>
          <button type="button" onClick={refetch} className="px-2.5 py-1.5 min-h-[36px] text-xs bg-port-bg border border-port-border rounded-lg text-gray-300 hover:border-port-accent/50">Retry</button>
        </div>
      ))}

      {shown.length > 0 && (
        <ul className="space-y-2">
          {shown.map((row) => <Row key={`${row.suite}:${row.project.id}`} row={row} lastSeen={lastSeen} />)}
        </ul>
      )}
      {rows.length + unfetched > shown.length && <p className="mt-2 text-xs text-gray-500">+{rows.length + unfetched - shown.length} more in the suites</p>}

      {shown.length === 0 && pending && (
        <div className="flex items-center justify-center min-h-[80px]"><Loader2 className="w-5 h-5 text-gray-500 animate-spin" /></div>
      )}
      {shown.length === 0 && !pending && failed.length === 0 && (
        <p className="text-sm text-gray-500">Nothing in progress. Start one from Music Video, Film or Creative Director.</p>
      )}
    </div>
  );
}
