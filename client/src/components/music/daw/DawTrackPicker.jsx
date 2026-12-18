import { useEffect, useState } from 'react';
import { Link, useNavigate } from '../../../lib/router/index.js';
import { getTrack, listMusicLibrary, searchTrackSummaries } from '../../../services/apiTracks.js';
import { formatTimecode } from '../../../lib/formatters';
import { Plus } from '../../icons';
import LoadFailedState from '../../ui/LoadFailedState';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import CodeSongLibrary from '../studio/CodeSongLibrary';
import { LANGUAGE_LABELS } from '../codePanelLanguages.js';
import { savedCodeSongPath } from '../studio/savedCodeSong.js';
import { dawTakePath, dawTrackProjectPath } from './dawArrangement.js';
import { isLibraryAudioName } from './dawWav.js';

function TakeAction({ track, renderId, onImport, busy }) {
  const label = renderId ? `${track.title} take ${renderId}` : track.title;
  if (!onImport) return <Link to={dawTakePath(track.id, renderId)} className={GHOST_BTN} aria-label={`Arrange audio for ${label}`}>Arrange audio</Link>;
  return (
    <button type="button" className={GHOST_BTN} disabled={busy} aria-label={`Add ${label}`}
      onClick={() => onImport({ trackId: track.id, ...(renderId && { renderId }) })}>
      <Plus className="h-4 w-4" /> Add
    </button>
  );
}

function LibraryFiles({ onImport, busy }) {
  const [state, setState] = useState({ status: 'loading', files: [] });
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading', files: [] });
    listMusicLibrary({ silent: true })
      .then((result) => live && setState({ status: 'ready', files: (result?.tracks ?? []).filter((file) => isLibraryAudioName(file.filename)) }))
      .catch((error) => live && setState({ status: 'error', files: [], error: error.message }));
    return () => { live = false; };
  }, [attempt]);
  if (state.status === 'error') return <LoadFailedState title="Could not load audio files" hint={state.error} onRetry={() => setAttempt((n) => n + 1)} />;
  const needle = query.trim().toLowerCase();
  const files = state.files.filter(({ label, filename }) => `${label || ''} ${filename}`.toLowerCase().includes(needle));
  return (
    <div className="space-y-2">
      <input className={FIELD_CLASS} aria-label="Search audio files" placeholder="Search audio files" value={query} onChange={(event) => setQuery(event.target.value)} />
      {state.status === 'loading' ? <p role="status" className="text-xs text-gray-500">Loading audio files…</p>
        : !files.length ? <p className="text-xs text-gray-500">No supported audio files match.</p> : (
          <ul className="max-h-80 space-y-1 overflow-y-auto">
            {files.map(({ label, filename }) => (
              <li key={filename} className="flex items-center justify-between gap-2 text-xs text-gray-300">
                <span className="min-w-0 truncate" title={filename}>{label || filename}</span>
                {onImport ? (
                  <button type="button" className={GHOST_BTN} disabled={busy} aria-label={`Add audio file ${filename}`}
                    onClick={() => onImport({ libraryFilename: filename })}>Add</button>
                ) : (
                  <Link to={`/music/daw/new?${new URLSearchParams({ libraryFilename: filename })}`} className={GHOST_BTN}
                    aria-label={`Arrange audio file ${filename}`}>Arrange audio</Link>
                )}
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}

const searchSavedTracks = async (page, options) => {
  const result = await searchTrackSummaries(page, options);
  return { ...result, items: result.items.map((row) => ({ ...row, trackId: row.id })) };
};

export default function DawTrackPicker({ onImport, busy = false, demos, onPickDemo, onNew, current }) {
  const [files, setFiles] = useState(false);
  const [selected, select] = useState(null);
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const add = onImport && (async (take) => {
    if (adding || busy) return;
    setAdding(true);
    setError('');
    await onImport(take).catch((err) => setError(err?.message || 'Could not add the track'));
    setAdding(false);
  });
  const locked = busy || adding;
  return (
    <div className="min-w-0 space-y-2">
      <div className="relative flex flex-wrap items-center gap-2 [&>div:first-child]:basis-40">
        {!files && (
          <CodeSongLibrary searchSaved={searchSavedTracks} onSavedPick={select}
            onNew={onNew || (() => navigate('/music/daw/code/synth', { state: { newTrack: true } }))} newTrackHint="Write or generate music in the DAW"
            demos={demos} languages={LANGUAGE_LABELS} onPick={onPickDemo}
            disabled={locked} current={selected?.title || current} />
        )}
        <button type="button" className={GHOST_BTN} disabled={locked} onClick={() => setFiles((current) => !current)}>
          {files ? 'Browse tracks and takes' : 'Browse audio files'}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      {files ? <LibraryFiles onImport={add} busy={locked} />
        : selected && <TrackTakes key={selected.trackId} selected={selected} onImport={add} busy={locked} onClose={() => select(null)} />}
    </div>
  );
}

function TrackTakes({ selected, onImport, busy, onClose }) {
  const [state, setState] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    getTrack(selected.trackId, { silent: true })
      .then((track) => live && setState({ status: 'ready', track }))
      .catch((err) => live && setState({ status: 'error', error: err?.message || 'Could not load takes' }));
    return () => { live = false; };
  }, [selected.trackId, attempt]);

  const track = state.track;
  const playable = track?.renders?.filter((take) => take.audioFilename || LANGUAGE_LABELS[take.codeProvenance?.language] && take.codeProvenance?.source) ?? [];
  return (
    <section className="rounded border border-port-border p-2" aria-label={`Takes for ${selected.title}`}>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="truncate text-sm font-medium text-white">{selected.title}</h3>
        <div className="flex flex-wrap justify-end gap-1">
          {!onImport && <>
            <Link className={GHOST_BTN} to={dawTrackProjectPath(selected.trackId)}>Open project</Link>
            <Link className={GHOST_BTN} to={`/music/daw/library/${encodeURIComponent(selected.trackId)}`}>Track details</Link>
          </>}
          <button type="button" className={GHOST_BTN} onClick={onClose}>Close takes</button>
        </div>
      </div>
      {state.status === 'error' ? <LoadFailedState title="Could not load takes" hint={state.error} onRetry={() => setAttempt((n) => n + 1)} />
        : state.status === 'loading' ? <p role="status" className="text-xs text-gray-500">Loading takes…</p>
        : !playable.length && !track.audioFilename ? <p className="text-xs text-gray-500">This track has no saved audio or code takes.</p>
        : <ul className="max-h-64 space-y-1 overflow-y-auto">
          {track.audioFilename && !track.renders?.some((take) => take.audioFilename === track.audioFilename) && (
              <li className="flex items-center justify-between gap-2 text-xs text-gray-300">
                <span>Current audio</span>
                <TakeAction track={track} onImport={onImport} busy={busy} />
              </li>
            )}
            {playable.toReversed().map((render) => (
              <li key={render.id} className="flex items-center justify-between gap-2 text-xs text-gray-300">
                <span className="min-w-0 truncate">
                  {LANGUAGE_LABELS[render.codeProvenance?.language] || render.engine || render.source || 'upload'}{render.durationSec ? ` · ${formatTimecode(render.durationSec)}` : ''}
                  {render.audioFilename && render.audioFilename === track.audioFilename ? ' · active' : ''}
                </span>
                <span className="flex flex-wrap justify-end gap-1">
                  {render.codeProvenance?.source && LANGUAGE_LABELS[render.codeProvenance.language] && (
                    <Link className={GHOST_BTN} aria-label={`Edit code for ${track.title} take ${render.id}`}
                      to={savedCodeSongPath(render.codeProvenance.language, track.id, render.id)}>Edit code</Link>
                  )}
                  {render.audioFilename && <TakeAction track={track} renderId={render.id} onImport={onImport} busy={busy} />}
                </span>
              </li>
            ))}
          </ul>}
    </section>
  );
}
