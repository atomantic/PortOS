/**
 * DawTrackPicker — pick a saved track take or shared music-library audio file
 * to add as an audio lane inside the current DAW session (`DawAddLaneModal`).
 */
import { useEffect, useState } from 'react';
import { getTrack, listMusicLibrary, searchTrackSummaries } from '../../../services/apiTracks.js';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { formatTimecode, libraryAudioName } from '../../../lib/formatters';
import { Plus } from '../../icons';
import LoadFailedState from '../../ui/LoadFailedState';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import CodeSongLibrary from '../studio/CodeSongLibrary';
import { LANGUAGE_LABELS } from '../codePanelLanguages.js';
import { isLibraryAudioName } from './dawWav.js';

function TakeAction({ track, renderId, takeName, onImport, busy }) {
  const label = renderId ? `${track.title} take ${takeName || renderId}` : track.title;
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
  const files = state.files.map((file) => ({ ...file, name: libraryAudioName(file) }))
    .filter(({ name, label, filename }) => `${name} ${label || ''} ${filename}`.toLowerCase().includes(needle));
  return (
    <div className="space-y-2">
      <input className={FIELD_CLASS} aria-label="Search audio files" placeholder="Search audio files" value={query} onChange={(event) => setQuery(event.target.value)} />
      {state.status === 'loading' ? <p role="status" className="text-xs text-gray-500">Loading audio files…</p>
        : !files.length ? <p className="text-xs text-gray-500">No supported audio files match.</p> : (
          <ul className="max-h-80 space-y-1 overflow-y-auto">
            {files.map(({ name, filename }) => (
              <li key={filename} className="flex items-center justify-between gap-2 text-xs text-gray-300">
                <span className="min-w-0 truncate" title={filename}>{name}</span>
                <button type="button" className={GHOST_BTN} disabled={busy} aria-label={`Add audio file ${name}`}
                  onClick={() => onImport({ libraryFilename: filename })}>
                  <Plus className="h-4 w-4" /> Add
                </button>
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

export default function DawTrackPicker({ onImport, busy = false, current }) {
  const [files, setFiles] = useState(false);
  const [selected, select] = useState(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const add = async (take) => {
    if (!onImport || adding || busy) return;
    setAdding(true);
    setError('');
    await onImport(take).catch((err) => setError(err?.message || 'Could not add the track'));
    setAdding(false);
  };
  const locked = busy || adding;
  return (
    <div className="min-w-0 space-y-2">
      <div className="relative flex flex-wrap items-center gap-2 [&>div:first-child]:basis-40">
        {!files && (
          <CodeSongLibrary searchSaved={searchSavedTracks} onSavedPick={select}
            languages={LANGUAGE_LABELS} disabled={locked} current={selected?.title || current} />
        )}
        <button type="button" className={GHOST_BTN} disabled={locked} onClick={() => setFiles((prev) => !prev)}>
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
  const playable = track?.renders?.filter((take) => take.audioFilename) ?? [];
  return (
    <section className="rounded border border-port-border p-2" aria-label={`Takes for ${selected.title}`}>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="truncate text-sm font-medium text-white">{selected.title}</h3>
        <button type="button" className={GHOST_BTN} onClick={(event) => { focusGroup(event.currentTarget.closest('[role="dialog"]')); onClose(); }}>Close takes</button>
      </div>
      {state.status === 'error' ? <LoadFailedState title="Could not load takes" hint={state.error} onRetry={() => setAttempt((n) => n + 1)} />
        : state.status === 'loading' ? <p role="status" className="text-xs text-gray-500">Loading takes…</p>
        : !playable.length && !track.audioFilename ? <p className="text-xs text-gray-500">This track has no saved audio takes.</p>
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
                {render.title ? `${render.title} · ` : ''}{LANGUAGE_LABELS[render.codeProvenance?.language] || render.engine || render.source || 'upload'}{render.durationSec ? ` · ${formatTimecode(render.durationSec)}` : ''}
                {render.audioFilename && render.audioFilename === track.audioFilename ? ' · active' : ''}
              </span>
              <TakeAction track={track} renderId={render.id} takeName={render.title} onImport={onImport} busy={busy} />
            </li>
          ))}
        </ul>}
    </section>
  );
}
