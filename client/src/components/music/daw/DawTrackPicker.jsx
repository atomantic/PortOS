import { useEffect, useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { listMusicLibrary, listTracks } from '../../../services/apiTracks.js';
import { formatTimecode } from '../../../lib/formatters';
import { Plus } from '../../icons';
import LoadFailedState from '../../ui/LoadFailedState';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { LANGUAGE_LABELS } from '../codePanelLanguages.js';
import { savedCodeSongPath } from '../studio/savedCodeSong.js';
import { dawTakePath } from './dawArrangement.js';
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

export default function DawTrackPicker({ onImport, busy = false }) {
  const [files, setFiles] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={GHOST_BTN} disabled={busy} onClick={() => setFiles((current) => !current)}>
        {files ? 'Browse tracks and takes' : 'Browse audio files'}
      </button>
      {files ? <LibraryFiles onImport={onImport} busy={busy} /> : <TrackTakes onImport={onImport} busy={busy} />}
    </div>
  );
}

function TrackTakes({ onImport, busy }) {
  const [state, setState] = useState({ status: 'loading', tracks: [], error: '' });
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState((prev) => ({ ...prev, status: 'loading', error: '' }));
    listTracks({ silent: true })
      .then((tracks) => live && setState({ status: 'ready', tracks: Array.isArray(tracks) ? tracks : [], error: '' }))
      .catch((err) => live && setState({ status: 'error', tracks: [], error: err?.message || 'Could not load tracks' }));
    return () => { live = false; };
  }, [attempt]);
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return state.tracks
      .filter((track) => track.audioFilename || track.renders?.some((take) => take.audioFilename || take.codeProvenance?.source))
      .filter((track) => !needle || [track.title, track.artist, ...(track.renders ?? []).map((take) => LANGUAGE_LABELS[take.codeProvenance?.language] || take.engine)].join(' ').toLowerCase().includes(needle));
  }, [state.tracks, query]);

  if (state.status === 'error') return <LoadFailedState title="Could not load tracks" hint={state.error} onRetry={() => setAttempt((n) => n + 1)} />;
  return (
    <div className="space-y-2">
      <label htmlFor="daw-track-search" className="sr-only">Search tracks</label>
      <input id="daw-track-search" className={FIELD_CLASS} placeholder="Search by track, artist or engine" value={query} onChange={(event) => setQuery(event.target.value)} />
      {state.status === 'loading' ? <p className="text-xs text-gray-500">Loading tracks…</p>
        : !shown.length ? <p className="text-xs text-gray-500">{state.tracks.length ? 'No track matches.' : 'No audio or code tracks yet.'}</p> : (
          <ul className="max-h-80 space-y-2 overflow-y-auto">
            {shown.map((track) => (
              <li key={track.id} className="rounded border border-port-border p-2">
                <div className="mb-1 truncate text-sm font-medium text-white">{track.title}</div>
                <ul className="space-y-1">
                  {track.audioFilename && !track.renders?.some((take) => take.audioFilename === track.audioFilename) && (
                    <li className="flex items-center justify-between gap-2 text-xs text-gray-300">
                      <span>Current audio</span>
                      <TakeAction track={track} onImport={onImport} busy={busy} />
                    </li>
                  )}
                  {(track.renders ?? []).filter((take) => take.audioFilename || take.codeProvenance?.source).toReversed().map((render) => (
                    <li key={render.id} className="flex items-center justify-between gap-2 text-xs text-gray-300">
                      <span className="min-w-0 truncate">
                        {LANGUAGE_LABELS[render.codeProvenance?.language] || render.engine || render.source || 'upload'}{render.durationSec ? ` · ${formatTimecode(render.durationSec)}` : ''}
                        {render.audioFilename === track.audioFilename ? ' · active' : ''}
                      </span>
                      <span className="flex shrink-0 flex-wrap gap-1">
                        {render.codeProvenance?.source && LANGUAGE_LABELS[render.codeProvenance.language] && (
                          <Link className={GHOST_BTN} aria-label={`Edit code for ${track.title} take ${render.id}`}
                            to={savedCodeSongPath(render.codeProvenance.language, track.id, render.id)}>Edit code</Link>
                        )}
                        {render.audioFilename && <TakeAction track={track} renderId={render.id} onImport={onImport} busy={busy} />}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}
