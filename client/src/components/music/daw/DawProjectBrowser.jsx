/**
 * DawProjectBrowser — the unified project, track, demo, audio-file, and bundle
 * loader that lives inside the DAW (both as the header project switcher modal
 * and as the full-width project page at `/music` and `/music/daw`, where `embedded`
 * lists projects first, then tracks, newest first).
 *
 * Replaces the standalone SessionList, NewSession, DawProjectLoader, and
 * DawTrackPicker pages/bars so opening a project, browsing tracks by engine,
 * picking a take, importing/exporting bundles, or starting a coded song never
 * leaves the full-screen DAW workstation.
 */

import { useEffect, useMemo, useState } from 'react';
import { AudioWaveform, Code2, Download, FolderOpen, Loader2, Music, Package, Plus, Search, Sparkles, Trash2, Upload } from '../../icons';
import Modal from '../../ui/Modal';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import FilePickerButton from '../../ui/FilePickerButton';
import LoadFailedState from '../../ui/LoadFailedState';
import TabPills, { TabPanel } from '../../ui/TabPills';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { formatDurationSec, formatTimecode, libraryAudioName, timeAgo } from '../../../lib/formatters';
import {
  createDawSession, deleteDawSession, importDawBundle, openDawTrackProject,
} from '../../../services/apiDaw.js';
import { getTrack, listMusicLibrary, updateTrackRender } from '../../../services/apiTracks.js';
import TrackTakeJudgement from '../TrackTakeJudgement';
import toast from '../../ui/Toast';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import { LANGUAGE_LABELS, LIBRARY_DEMOS } from '../codePanelLanguages';
import { LANE_KIND_LABELS } from './dawArrangement.js';
import { newCodeLane, synthSourceBpm } from './dawLaneStarters.js';
import { isLibraryAudioName } from './dawWav.js';
import { useDawSessionList } from './useDawSessionList.js';
import { useAnnotationMap } from '../../../hooks/useMediaAnnotations';
import {
  CREATIVE_ANNOTATION_KINDS as RATED, dawProjectAnnotationKey, trackAnnotationKey,
} from '../../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../../media/CreativeRating';
import RatingFilterChips from '../../media/RatingFilterChips';

const ENGINE_FILTERS = [
  { id: '', label: 'All' },
  { id: 'synth', label: 'PortOS Synth' },
  { id: 'tonejs', label: 'Tone.js' },
  { id: 'supercollider', label: 'SuperCollider' },
  { id: 'strudel', label: 'Strudel' },
  { id: 'audio', label: 'Audio' },
];

const STARTER_KINDS = [
  { id: 'blank', label: 'Blank' },
  { id: 'synth', label: 'PortOS Synth' },
  { id: 'tonejs', label: 'Tone.js' },
  { id: 'supercollider', label: 'SuperCollider' },
  { id: 'strudel', label: 'Strudel' },
];

const BROWSER_TABS = [
  { id: 'projects', label: 'Projects & Tracks', icon: FolderOpen },
  { id: 'demos', label: 'Demos', icon: Sparkles },
  { id: 'files', label: 'Audio Files', icon: Music },
  { id: 'bundles', label: 'Bundles', icon: Package },
];

const BROWSER_RATING_KINDS = [RATED.dawProject, RATED.track];

/** Track ids whose song carries `rating`. Takes keep their own thumbs on the track. */
function trackIdsRated(annotations, rating) {
  const ids = new Set();
  for (const [key, entry] of Object.entries(annotations)) {
    if (entry.rating === rating && key.startsWith(`${RATED.track}:`)) ids.add(key.slice(RATED.track.length + 1));
  }
  return ids;
}

const kindLabel = (kind) => LANGUAGE_LABELS[kind] || LANE_KIND_LABELS[kind] || kind;

const matchesEngine = (filter, kinds) => {
  if (!filter) return true;
  if (filter === 'audio') return !kinds.some((k) => ['synth', 'tonejs', 'supercollider', 'strudel'].includes(k));
  return kinds.includes(filter);
};

function TrackTakesDrawer({ trackId, hasSession, busy, onOpenTake, onAddTake }) {
  const [state, setState] = useState({ status: 'loading', track: null, error: '' });
  useEffect(() => {
    let live = true;
    getTrack(trackId, { silent: true })
      .then((track) => live && setState({ status: 'ready', track, error: '' }))
      .catch((err) => live && setState({ status: 'error', track: null, error: err?.message || 'Could not load takes' }));
    return () => { live = false; };
  }, [trackId]);

  // Resolves true once stored, so the note box knows it may show the saved text.
  const annotate = async (render, changes) => {
    const res = await updateTrackRender(trackId, render.id, changes, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to save the take'); return null; });
    if (res?.track) setState((current) => ({ ...current, track: res.track }));
    return Boolean(res?.track);
  };

  if (state.status === 'loading') return <p role="status" className="px-3 py-1.5 text-[11px] text-port-text-muted">Loading takes…</p>;
  if (state.status === 'error') return <p role="alert" className="px-3 py-1.5 text-[11px] text-port-error">{state.error}</p>;
  const renders = (state.track?.renders ?? []).filter((take) => take.audioFilename || take.codeProvenance?.source).toReversed();
  if (!renders.length) return <p className="px-3 py-1.5 text-[11px] text-port-text-muted">No saved takes on this track.</p>;
  return (
    <ul className="space-y-1 border-t border-port-border/60 bg-port-bg/50 px-3 py-2">
      {renders.map((render) => {
        const lang = render.codeProvenance?.language;
        const label = LANGUAGE_LABELS[lang] || render.engine || render.source || 'audio';
        const isActive = render.audioFilename && render.audioFilename === state.track.audioFilename;
        const name = `${label}${render.durationSec ? ` · ${formatTimecode(render.durationSec)}` : ''}${isActive ? ' · active' : ''}`;
        return (
          <li key={render.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="min-w-0 truncate text-port-text">
              {name}
            </span>
            <TrackTakeJudgement render={render} onAnnotate={(changes) => annotate(render, changes)} />
            <span className="flex items-center gap-1">
              <button type="button" className="port-studio-btn text-[11px]" aria-label={`Open in DAW, ${name}`} disabled={busy} onClick={() => onOpenTake(trackId, render.id)}>
                Open in DAW
              </button>
              {hasSession && render.audioFilename && (
                <button type="button" className="port-studio-btn text-[11px]" aria-label={`Add lane, ${name}`} disabled={busy} onClick={() => onAddTake({ trackId, renderId: render.id })}>
                  <Plus className="h-3 w-3" /> Add lane
                </button>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * One project or track row. The name takes the first line at full width so a narrow window never
 * cuts it to a few letters; the meta text follows. When narrow (a phone viewport for embedded
 * cards, a container under 40rem for the modal list) the meta also takes a full line, so the
 * rating and the actions do not squeeze it into a column. Embedded cards always stack the name;
 * the modal list keeps one line from a 40rem container. `children` stay direct flex children so
 * CreativeRating's note box wraps to its own full line. The meta line opens the row for the mouse
 * too; the name stays the one tab stop.
 */
function BrowserRow({ embedded, name, meta, onOpen, disabled, children }) {
  const oneLine = !embedded;
  return (
    <div className={`${oneLine ? '@container ' : ''}flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2`}>
      <div className={`flex min-w-0 basis-full items-center ${oneLine ? '@[40rem]:flex-1 @[40rem]:basis-0' : ''}`}>{name}</div>
      <button type="button" tabIndex={-1} disabled={disabled} onClick={onOpen}
        className={`flex min-w-0 grow basis-full flex-wrap items-center gap-x-2 gap-y-0.5 text-left ${oneLine ? '@[40rem]:flex-none' : 'sm:basis-0'}`}>{meta}</button>
      {children}
    </div>
  );
}

function BrowserBody({
  currentSessionId = null,
  onOpenSession,
  onAddTakeToSession,
  onCloseProject = null,
  onClose,
  embedded = false,
}) {
  const list = useDawSessionList({ includeLibrary: true });
  const [tab, setTab] = useState('projects');
  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState('');
  const [ratingFilter, setRatingFilter] = useState(null);
  const ratings = useAnnotationMap({ kinds: BROWSER_RATING_KINDS });
  const [showNew, setShowNew] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newBpm, setNewBpm] = useState(120);
  const [newKind, setNewKind] = useState('synth');
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [expandedTrackId, setExpandedTrackId] = useState(null);
  const [filesState, setFilesState] = useState({ status: 'idle', files: [], error: '' });
  const [filesAttempt, setFilesAttempt] = useState(0);

  useEffect(() => {
    if (tab !== 'files') return undefined;
    let live = true;
    setFilesState({ status: 'loading', files: [], error: '' });
    listMusicLibrary({ silent: true })
      .then((res) => live && setFilesState({
        status: 'ready',
        files: (res?.tracks ?? []).filter((file) => isLibraryAudioName(file.filename)),
        error: '',
      }))
      .catch((err) => live && setFilesState({ status: 'error', files: [], error: err?.message || 'Could not load audio files' }));
    return () => { live = false; };
  }, [tab, filesAttempt]);

  const runAction = async (key, task) => {
    if (busyKey) return;
    setBusyKey(key);
    setError('');
    try {
      await task();
    } catch (err) {
      setError(err?.message || 'Action failed');
    } finally {
      setBusyKey('');
    }
  };

  const handleCreate = (event) => {
    event?.preventDefault();
    const bpm = Math.min(300, Math.max(30, Number(newBpm) || 120));
    const title = newTitle.trim() || (newKind === 'blank' ? 'Untitled project' : `${kindLabel(newKind)} sketch`);
    const lanes = newKind === 'blank' ? [] : [newCodeLane(newKind, bpm, title)];
    void runAction('create', async () => {
      const created = await createDawSession({ title, bpm, lanes }, { silent: true });
      setShowNew(false);
      setNewTitle('');
      onOpenSession(created.id, { focusPanel: newKind === 'blank' ? 'arrangement' : 'code' });
      onClose?.();
    });
  };

  const handleOpenTrack = (trackId, renderId) => runAction(`track:${trackId}`, async () => {
    const opened = await openDawTrackProject(trackId, { ...(renderId ? { renderId } : {}), silent: true });
    const hasCode = opened.lanes?.some((lane) => ['synth', 'tonejs', 'supercollider', 'strudel'].includes(lane.kind));
    onOpenSession(opened.id, { focusPanel: hasCode ? 'code' : 'arrangement', ...(opened.pendingTake ? { pendingTake: opened.pendingTake } : {}) });
    onClose?.();
  });

  const handleOpenDemo = (demo) => runAction(`demo:${demo.id}`, async () => {
    const bpm = synthSourceBpm(demo.song) || 120;
    const lane = { ...newCodeLane(demo.language, bpm, demo.title), synthSource: demo.song };
    const created = await createDawSession({ title: demo.title, bpm, lanes: [lane] }, { silent: true });
    onOpenSession(created.id, { focusPanel: 'code' });
    onClose?.();
  });

  const handleOpenAudioFile = (file) => runAction(`file:${file.filename}`, async () => {
    const { filename } = file;
    const created = await createDawSession({ title: libraryAudioName(file).slice(0, 200), bpm: 120, source: { libraryFilename: filename } }, { silent: true });
    onOpenSession(created.id, { focusPanel: 'arrangement' });
    onClose?.();
  });

  const handleImportBundle = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    void runAction('bundle', async () => {
      const imported = await importDawBundle(file, { silent: true });
      onOpenSession(imported.id, { focusPanel: 'arrangement' });
      onClose?.();
    });
  };

  const handleDeleteSession = async (id) => {
    setConfirmDeleteId(null);
    await deleteDawSession(id).then(() => {
      list.dropSession(id);
      list.reload(); // the deleted project's track returns to the server-computed Music library
      if (id === currentSessionId) {
        onCloseProject?.({ deleted: true });
        onClose?.();
      }
    }).catch(() => {});
  };

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchesQuery = (...fields) => {
    if (!words.length) return true;
    const haystack = fields.filter(Boolean).join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
  };

  // The project page lists newest edits first; the modal keeps the server order.
  const ordered = (items) => (embedded ? [...items].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')) : items);
  const ratedTrackIds = useMemo(() => (ratingFilter ? trackIdsRated(ratings.annotations, ratingFilter) : null), [ratings.annotations, ratingFilter]);
  const filteredSessions = useMemo(() => ordered(list.sessions.filter((session) => {
    const kinds = session.kinds ?? [];
    if (ratingFilter && ratings.annotations[dawProjectAnnotationKey(session.id)]?.rating !== ratingFilter) return false;
    return matchesEngine(engineFilter, kinds) && matchesQuery(session.title, ...kinds.map(kindLabel));
  })), [list.sessions, engineFilter, query, embedded, ratingFilter, ratings.annotations]);

  const filteredLibrary = useMemo(() => ordered(list.library.filter((item) => {
    const kinds = item.language ? [item.language] : ['audio'];
    if (ratedTrackIds && !ratedTrackIds.has(item.trackId)) return false;
    return matchesEngine(engineFilter, kinds) && matchesQuery(item.title, item.artist, item.language, kindLabel(item.language));
  })), [list.library, engineFilter, query, embedded, ratedTrackIds]);

  const listClass = embedded ? 'grid gap-2 sm:grid-cols-2 xl:grid-cols-3' : 'divide-y divide-port-border rounded-lg border border-port-border bg-port-card';
  const itemClass = embedded ? 'rounded-lg border border-port-border bg-port-card' : '';

  const filteredDemos = useMemo(() => LIBRARY_DEMOS.filter((demo) => (
    matchesQuery(demo.title, demo.language, kindLabel(demo.language))
  )), [query]);

  const filteredFiles = useMemo(() => filesState.files.filter((file) => (
    matchesQuery(libraryAudioName(file), file.label, file.filename, file.title, file.artist)
  )), [filesState.files, query]);

  const hasActiveFilter = Boolean(query.trim() || engineFilter || ratingFilter);
  const isLibraryEmpty = !list.sessions.length && !list.library.length;
  const showEmptyOnboarding = tab === 'projects' && list.status !== 'error' && isLibraryEmpty && !hasActiveFilter && !showNew;
  const clearFilters = () => {
    setQuery('');
    setEngineFilter('');
    setRatingFilter(null);
  };

  // On the page the browser sits under the page title; in its dialog, under the dialog's.
  const SectionHeading = embedded ? 'h2' : 'h3';

  return (
    <div className={embedded ? 'flex h-full flex-col gap-3 p-4' : 'flex max-h-[78vh] flex-col gap-3'}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-port-text-muted" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search DAW projects and tracks"
            placeholder="Search projects, tracks, artists, or engines…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={`${FIELD_CLASS} pl-8`}
          />
        </div>
        {!showEmptyOnboarding && (
          <button type="button" className={PRIMARY_BTN} aria-expanded={showNew} onClick={() => setShowNew((prev) => !prev)}>
            <Plus className="h-4 w-4" aria-hidden="true" /> New project
          </button>
        )}
      </div>

      {showNew && (
        <form onSubmit={handleCreate} aria-label="New DAW project" className="grid gap-2 rounded-lg border border-port-border bg-port-bg/60 p-3 sm:grid-cols-[1fr_5.5rem_auto_auto] sm:items-end">
          <div>
            <label htmlFor="daw-browser-new-title" className={LABEL_CLASS}>Title</label>
            <input id="daw-browser-new-title" className={FIELD_CLASS} maxLength={200} placeholder="Untitled project"
              value={newTitle} onChange={(event) => setNewTitle(event.target.value)} />
          </div>
          <div>
            <label htmlFor="daw-browser-new-bpm" className={LABEL_CLASS}>BPM</label>
            <input id="daw-browser-new-bpm" type="number" min={30} max={300} className={FIELD_CLASS}
              value={newBpm} onChange={(event) => setNewBpm(event.target.value)} />
          </div>
          <div>
            <label htmlFor="daw-browser-new-kind" className={LABEL_CLASS}>Start with</label>
            <select id="daw-browser-new-kind" className={FIELD_CLASS} value={newKind} onChange={(event) => setNewKind(event.target.value)}>
              {STARTER_KINDS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </div>
          <button type="submit" className={PRIMARY_BTN} disabled={!!busyKey}>
            {busyKey === 'create' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Create
          </button>
        </form>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabPills tabs={BROWSER_TABS} activeTab={tab} onChange={setTab} size="sm" ariaLabel="Project browser sections" controlsIdPrefix="daw-browser" />
        {tab === 'projects' && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by engine">
            {ENGINE_FILTERS.map((filter) => (
              <button
                key={filter.id || 'all'}
                type="button"
                aria-pressed={engineFilter === filter.id}
                onClick={() => setEngineFilter(filter.id)}
                className={`rounded border px-2 py-0.5 text-[11px] transition-colors ${
                  engineFilter === filter.id
                    ? 'border-port-accent bg-port-accent/15 text-port-text'
                    : 'border-port-border bg-port-bg text-port-text-muted hover:border-port-accent hover:text-port-text'
                }`}
              >
                {filter.label}
              </button>
            ))}
            <span className="flex items-center gap-1" role="group" aria-label="Filter by rating">
              <RatingFilterChips value={ratingFilter} onChange={setRatingFilter} />
            </span>
          </div>
        )}
      </div>

      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}

      <TabPanel prefix="daw-browser" tabId={tab} className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
        {tab === 'projects' && (
          list.status === 'error' ? (
            <LoadFailedState title="Could not load DAW projects" hint={list.error} onRetry={list.reload} />
          ) : list.status === 'loading' && !list.sessions.length && !list.library.length ? (
            <p role="status" className="flex items-center gap-2 text-xs text-port-text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading projects and tracks…
            </p>
          ) : (
            <>
              {filteredSessions.length > 0 && (
                <section aria-label="DAW projects" className="space-y-1.5">
                  <SectionHeading className="text-[11px] font-semibold uppercase tracking-wider text-port-text-muted">
                    DAW projects ({filteredSessions.length})
                  </SectionHeading>
                  <ul className={listClass}>
                    {filteredSessions.map((session) => {
                      const active = session.id === currentSessionId;
                      const open = () => {
                        onOpenSession(session.id);
                        onClose?.();
                      };
                      return (
                        <li key={session.id} className={`${itemClass} ${active ? 'bg-port-accent/10' : ''}`}>
                          <BrowserRow
                            embedded={embedded}
                            disabled={!!busyKey}
                            onOpen={open}
                            name={(
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                disabled={!!busyKey}
                                onClick={open}
                              >
                                <AudioWaveform className="h-3.5 w-3.5 shrink-0 text-port-accent" aria-hidden="true" />
                                <span className="min-w-0 truncate text-sm font-medium text-port-text" title={session.title}>{session.title}</span>
                                {active && <span className="shrink-0 rounded bg-port-accent/20 px-1.5 py-0.5 text-[10px] text-port-accent">Open</span>}
                              </button>
                            )}
                            meta={(
                              <>
                                <span className="text-[11px] text-port-text-muted">
                                  {session.bpm ?? 120} BPM · {(session.timeSignature ?? [4, 4]).join('/')} · {session.laneCount ?? 0} {(session.laneCount ?? 0) === 1 ? 'lane' : 'lanes'}{session.updatedAt ? ` · edited ${timeAgo(session.updatedAt)}` : ''}
                                </span>
                                {(session.kinds ?? []).map((kind) => (
                                  <span key={kind} className="rounded bg-port-border px-1.5 py-0.5 text-[10px] text-port-text">{kindLabel(kind)}</span>
                                ))}
                              </>
                            )}
                          >
                            <CreativeRating annotationKey={dawProjectAnnotationKey(session.id)} annotations={ratings.annotations}
                              onUpdate={ratings.updateAnnotation} label={session.title} />
                            <div className="flex shrink-0 items-center gap-1">
                              <a
                                className="port-studio-btn text-[11px] pointer-coarse:min-h-11"
                                href={`/api/daw/sessions/${encodeURIComponent(session.id)}/bundle-stream`}
                                download="portos-daw.zip"
                                title="Export project bundle (preview)"
                                aria-label={`Export ${session.title}`}
                              >
                                <Download className="h-3 w-3" /> Export
                              </a>
                              {confirmDeleteId === session.id ? (
                                <ConfirmButtonPair prompt="Delete?" confirmText="Delete" tone="error" ariaLabel={`Confirm delete ${session.title}`}
                                  onConfirm={(event) => { focusGroup(event.currentTarget.closest('[role="tabpanel"]')); handleDeleteSession(session.id); }} onCancel={() => setConfirmDeleteId(null)} />
                              ) : (
                                <button type="button" className="port-studio-btn pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label={`Delete ${session.title}`} onClick={() => setConfirmDeleteId(session.id)}>
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </BrowserRow>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {filteredLibrary.length > 0 && (
                <section aria-label="Library tracks" className="space-y-1.5">
                  <SectionHeading className="text-[11px] font-semibold uppercase tracking-wider text-port-text-muted">
                    Music library ({filteredLibrary.length})
                  </SectionHeading>
                  <ul className={listClass}>
                    {filteredLibrary.map((item) => {
                      const isOpening = busyKey === `track:${item.trackId}`;
                      const isExpanded = expandedTrackId === item.trackId;
                      return (
                        <li key={item.trackId} className={itemClass}>
                          <BrowserRow
                            embedded={embedded}
                            disabled={!!busyKey}
                            onOpen={() => handleOpenTrack(item.trackId)}
                            name={(
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                disabled={!!busyKey}
                                onClick={() => handleOpenTrack(item.trackId)}
                              >
                                {isOpening ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-port-accent" />
                                  : item.language ? <Code2 className="h-3.5 w-3.5 shrink-0 text-port-accent" aria-hidden="true" />
                                    : <Music className="h-3.5 w-3.5 shrink-0 text-port-text-muted" aria-hidden="true" />}
                                <span className="min-w-0 truncate text-sm font-medium text-port-text" title={item.title || 'Untitled'}>{item.title || 'Untitled'}</span>
                              </button>
                            )}
                            meta={(
                              <>
                                <span className="text-[11px] text-port-text-muted">
                                  {[item.artist, item.durationSec ? formatDurationSec(item.durationSec) : '', item.renderCount ? `${item.renderCount} ${item.renderCount === 1 ? 'take' : 'takes'}` : ''].filter(Boolean).join(' · ') || 'Open in DAW'}
                                </span>
                                {item.language && (
                                  <span className="rounded bg-port-border px-1.5 py-0.5 text-[10px] text-port-text">{kindLabel(item.language)}</span>
                                )}
                              </>
                            )}
                          >
                            <CreativeRating annotationKey={trackAnnotationKey(item.trackId)} annotations={ratings.annotations}
                              onUpdate={ratings.updateAnnotation} label={item.title || 'Untitled'} />
                            <div className="flex shrink-0 items-center gap-1">
                              {currentSessionId && item.audioFilename && onAddTakeToSession && (
                                <button
                                  type="button"
                                  className="port-studio-btn text-[11px] pointer-coarse:min-h-11"
                                  aria-label={`Add lane from ${item.title || 'Untitled'}`}
                                  disabled={!!busyKey}
                                  onClick={() => runAction(`add:${item.trackId}`, async () => {
                                    await onAddTakeToSession({ trackId: item.trackId });
                                    onClose?.();
                                  })}
                                >
                                  <Plus className="h-3 w-3" /> Add lane
                                </button>
                              )}
                              {item.renderCount > 1 && (
                                <button
                                  type="button"
                                  className="port-studio-btn text-[11px] pointer-coarse:min-h-11"
                                  aria-label={`Takes of ${item.title || 'Untitled'}`}
                                  aria-expanded={isExpanded}
                                  onClick={() => setExpandedTrackId(isExpanded ? null : item.trackId)}
                                >
                                  Takes
                                </button>
                              )}
                            </div>
                          </BrowserRow>
                          {isExpanded && (
                            <TrackTakesDrawer
                              trackId={item.trackId}
                              hasSession={Boolean(currentSessionId && onAddTakeToSession)}
                              busy={!!busyKey}
                              onOpenTake={(trackId, renderId) => handleOpenTrack(trackId, renderId)}
                              onAddTake={(take) => runAction(`take:${take.renderId}`, async () => {
                                await onAddTakeToSession(take);
                                onClose?.();
                              })}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}

              {!filteredSessions.length && !filteredLibrary.length && (
                hasActiveFilter ? (
                  <div className="flex flex-col items-center gap-2.5 rounded-lg border border-dashed border-port-border p-6 text-center">
                    <p className="text-xs text-port-text-muted">
                      {ratingFilter
                        ? `No ${ratingFilter === 'good' ? 'good' : 'bad'}-rated projects or tracks match.`
                        : 'No matching projects or tracks'}
                    </p>
                    <button type="button" className={GHOST_BTN} onClick={clearFilters}>
                      Clear filters
                    </button>
                  </div>
                ) : (
                  <section aria-label="Get started with Music DAW" className="flex flex-col items-center gap-4 rounded-lg border border-dashed border-port-border bg-port-card/40 p-6 text-center">
                    <div className="space-y-1">
                      <SectionHeading className="text-sm font-semibold text-port-text">
                        Start your first DAW project
                      </SectionHeading>
                      <p className="max-w-md text-xs text-port-text-muted">
                        Create a blank or code-driven track, or jump straight into a built-in PortOS Synth demo.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {!showNew && (
                        <button type="button" className={PRIMARY_BTN} aria-expanded={showNew} onClick={() => setShowNew(true)}>
                          <Plus className="h-4 w-4" aria-hidden="true" /> New project
                        </button>
                      )}
                      <button type="button" className={GHOST_BTN} onClick={() => setTab('demos')}>
                        <Sparkles className="h-3.5 w-3.5 text-port-accent" aria-hidden="true" /> Browse demos
                      </button>
                    </div>
                    {LIBRARY_DEMOS.length > 0 && (
                      <div className="w-full max-w-lg border-t border-port-border/60 pt-3">
                        <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-port-text-muted">
                          PortOS Synth demos
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-1.5">
                          {LIBRARY_DEMOS.slice(0, 4).map((demo) => (
                            <button
                              key={demo.id}
                              type="button"
                              className="port-studio-btn text-xs"
                              disabled={!!busyKey}
                              onClick={() => handleOpenDemo(demo)}
                            >
                              {busyKey === `demo:${demo.id}`
                                ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                                : <Sparkles className="h-3 w-3 text-port-accent" aria-hidden="true" />}
                              <span>{demo.title}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                )
              )}
            </>
          )
        )}

        {tab === 'demos' && (
          <ul className="grid gap-2 sm:grid-cols-2">
            {filteredDemos.map((demo) => (
              <li key={demo.id} className="flex items-center justify-between gap-2 rounded-lg border border-port-border bg-port-card p-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-port-text">{demo.title}</p>
                  <p className="text-[11px] text-port-text-muted">{kindLabel(demo.language)} · Built-in demo</p>
                </div>
                <button type="button" className="port-studio-btn port-studio-btn-primary shrink-0" aria-label={`Open ${demo.title}`} disabled={!!busyKey} onClick={() => handleOpenDemo(demo)}>
                  {busyKey === `demo:${demo.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderOpen className="h-3.5 w-3.5" />} Open
                </button>
              </li>
            ))}
          </ul>
        )}

        {tab === 'files' && (
          filesState.status === 'error' ? (
            <LoadFailedState title="Could not load audio files" hint={filesState.error} onRetry={() => setFilesAttempt((n) => n + 1)} />
          ) : filesState.status === 'loading' ? (
            <p role="status" className="text-xs text-port-text-muted">Loading audio files…</p>
          ) : !filteredFiles.length ? (
            <p className="text-xs text-port-text-muted">No supported audio files match.</p>
          ) : (
            <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
              {filteredFiles.map((file) => {
                const name = libraryAudioName(file);
                return (
                <li key={file.filename} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="min-w-0 flex-1 truncate text-port-text" title={file.filename}>
                    {name}
                  </span>
                  <div className="flex items-center gap-1">
                    {currentSessionId && onAddTakeToSession && (
                      <button
                        type="button"
                        className="port-studio-btn text-[11px]"
                        aria-label={`Add lane from ${name}`}
                        disabled={!!busyKey}
                        onClick={() => runAction(`addfile:${file.filename}`, async () => {
                          await onAddTakeToSession({ libraryFilename: file.filename });
                          onClose?.();
                        })}
                      >
                        <Plus className="h-3 w-3" /> Add lane
                      </button>
                    )}
                    <button type="button" className="port-studio-btn text-[11px]" aria-label={`Open project from ${name}`} disabled={!!busyKey} onClick={() => handleOpenAudioFile(file)}>
                      Open project
                    </button>
                  </div>
                </li>
                );
              })}
            </ul>
          )
        )}

        {tab === 'bundles' && (
          <div className="space-y-3 rounded-lg border border-port-border bg-port-card p-3 text-xs">
            <p className="text-port-text-muted">
              Project bundles (preview): for moving sessions between instances, not a full backup. Older bounces without a session link are not included. External artist portraits and album covers must be made local before exporting.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <FilePickerButton className={GHOST_BTN} accept=".zip,application/zip" disabled={!!busyKey} onChange={handleImportBundle}>
                {busyKey === 'bundle' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />} Import DAW bundle
              </FilePickerButton>
              {currentSessionId && (
                <a
                  className={GHOST_BTN}
                  href={`/api/daw/sessions/${encodeURIComponent(currentSessionId)}/bundle-stream`}
                  download="portos-daw.zip"
                >
                  <Download className="h-3.5 w-3.5" /> Export current bundle
                </a>
              )}
            </div>
          </div>
        )}
      </TabPanel>
    </div>
  );
}

export default function DawProjectBrowser({
  open = false,
  embedded = false,
  currentSessionId = null,
  onOpenSession,
  onAddTakeToSession,
  onCloseProject = null,
  onClose,
}) {
  if (embedded) {
    return (
      <BrowserBody
        embedded
        currentSessionId={currentSessionId}
        onOpenSession={onOpenSession}
        onAddTakeToSession={onAddTakeToSession}
      />
    );
  }
  return (
    <Modal open={open} onClose={onClose} ariaLabel="DAW projects and tracks" size="lg"
      panelClassName="rounded-lg border border-port-border bg-port-card p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold text-port-text">
          <FolderOpen className="h-4 w-4 text-port-accent" aria-hidden="true" /> Projects &amp; Library
        </h2>
        {currentSessionId && onCloseProject && (
          <button
            type="button"
            className="port-studio-btn text-[11px]"
            onClick={() => {
              onCloseProject();
              onClose?.();
            }}
          >
            Close project
          </button>
        )}
      </div>
      <BrowserBody
        currentSessionId={currentSessionId}
        onOpenSession={onOpenSession}
        onAddTakeToSession={onAddTakeToSession}
        onCloseProject={onCloseProject}
        onClose={onClose}
      />
    </Modal>
  );
}
