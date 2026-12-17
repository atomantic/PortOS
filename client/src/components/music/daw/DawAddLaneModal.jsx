/**
 * DawAddLaneModal — add a lane to the session. "From Tracks" lays a track take
 * onto a new audio lane through the server import (which probes its length);
 * the other engines create their lane here and are edited in the drawer.
 */

import { useEffect, useMemo, useState } from 'react';
import { Loader2, Plus } from '../../icons';
import Modal from '../../ui/Modal';
import LoadFailedState from '../../ui/LoadFailedState';
import TabPills, { TabPanel } from '../../ui/TabPills';
import { listTracks } from '../../../services/apiTracks.js';
import { formatTimecode } from '../../../lib/formatters';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';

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
      .filter((track) => (track.renders ?? []).some((render) => render.audioFilename))
      .filter((track) => !needle || track.title.toLowerCase().includes(needle));
  }, [state.tracks, query]);

  if (state.status === 'error') return <LoadFailedState title="Could not load tracks" hint={state.error} onRetry={() => setAttempt((n) => n + 1)} />;
  return (
    <div className="space-y-2">
      <label htmlFor="daw-track-search" className="sr-only">Search tracks</label>
      <input id="daw-track-search" className={FIELD_CLASS} placeholder="Search tracks" value={query} onChange={(event) => setQuery(event.target.value)} />
      {state.status === 'loading' ? <p className="text-xs text-gray-500">Loading tracks…</p>
        : !shown.length ? <p className="text-xs text-gray-500">{state.tracks.length ? 'No track matches.' : 'No tracks with audio yet. Generate or upload one in Tracks.'}</p> : (
          <ul className="max-h-80 space-y-2 overflow-y-auto">
            {shown.map((track) => (
              <li key={track.id} className="rounded border border-port-border p-2">
                <div className="mb-1 truncate text-sm font-medium text-white">{track.title}</div>
                <ul className="space-y-1">
                  {track.renders.filter((render) => render.audioFilename).slice(-6).reverse().map((render) => (
                    <li key={render.id} className="flex items-center justify-between gap-2 text-xs text-gray-300">
                      <span className="min-w-0 truncate">
                        {render.engine || render.source || 'upload'}{render.durationSec ? ` · ${formatTimecode(render.durationSec)}` : ''}
                        {render.audioFilename === track.audioFilename ? ' · active' : ''}
                      </span>
                      <button type="button" className={GHOST_BTN} disabled={busy}
                        aria-label={`Add ${track.title} take ${render.id}`} onClick={() => onImport({ trackId: track.id, renderId: render.id })}>
                        <Plus className="h-4 w-4" /> Add
                      </button>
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

export default function DawAddLaneModal({ open, onClose, onImportTake, engines = [] }) {
  const tabs = useMemo(() => [{ id: 'tracks', label: 'From Tracks' }, ...engines.map(({ id, label }) => ({ id, label }))], [engines]);
  const [tab, setTab] = useState('tracks');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action) => {
    setBusy(true);
    setError('');
    try {
      await action();
      onClose();
    } catch (err) {
      setError(err?.message || 'Could not add the lane');
    } finally {
      setBusy(false);
    }
  };
  const engine = engines.find((candidate) => candidate.id === tab);
  return (
    <Modal open={open} onClose={onClose} ariaLabel="Add a lane" size="lg" panelClassName="rounded-lg border border-port-border bg-port-card p-4">
      <h2 className="mb-3 text-base font-semibold text-white">Add a lane</h2>
      {tabs.length > 1 && <TabPills tabs={tabs} activeTab={tab} onChange={setTab} ariaLabel="Lane source" controlsIdPrefix="daw-add-lane" />}
      <TabPanel prefix="daw-add-lane" tabId={tabs.length > 1 ? tab : null} className="mt-3">
        {tab === 'tracks' ? <TrackTakes busy={busy} onImport={(take) => run(() => onImportTake(take))} />
          : engine?.render({ busy, add: (create) => run(create) })}
      </TabPanel>
      {busy && <p className="mt-2 flex items-center gap-2 text-xs text-gray-400"><Loader2 className="h-3 w-3 animate-spin" /> Adding lane…</p>}
      {error && <p role="alert" className="mt-2 text-xs text-port-error">{error}</p>}
    </Modal>
  );
}
