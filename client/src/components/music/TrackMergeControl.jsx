/**
 * TrackMergeControl — move this track's takes into another track and remove this
 * one. The server refuses when something else plays this track, and says what.
 */

import { useState } from 'react';
import { GitMerge, Loader2 } from '../icons';
import { listTrackSummaries } from '../../services/apiTracks.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { trackOptionLabels } from '../../lib/trackOptionLabels.js';

export default function TrackMergeControl({ trackId, onMerge }) {
  const [tracks, setTracks] = useState(null); // null = closed
  const others = tracks?.filter((track) => track.id !== trackId);
  const labels = trackOptionLabels(tracks ?? []);
  const [intoId, setIntoId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const swapRef = useSwapFocus(Boolean(others));

  const open = async () => {
    setBusy(true);
    setError('');
    await listTrackSummaries({ silent: true })
      .then(setTracks)
      .catch((err) => setError(err?.message || 'Could not list the tracks'));
    setBusy(false);
  };
  const close = () => { setTracks(null); setIntoId(''); setError(''); };
  const merge = async () => {
    setBusy(true);
    setError('');
    await onMerge(intoId).then(close).catch((err) => setError(err?.message || 'Merge failed'));
    setBusy(false);
  };

  if (!others) {
    return (
      <div className="space-y-1">
        <button ref={swapRef} type="button" onClick={open} disabled={busy} className="port-studio-btn text-xs text-port-text-muted">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitMerge className="h-3.5 w-3.5" />} Merge into another track
        </button>
        {error && <p role="alert" className="text-[11px] text-port-error">{error}</p>}
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded border border-port-warning/30 bg-port-warning/5 p-2">
      <label htmlFor="track-merge-into" className="block text-[11px] text-port-text-muted">
        Move every take into this track, then delete the current one
      </label>
      <select ref={swapRef} id="track-merge-into" value={intoId} onChange={(event) => setIntoId(event.target.value)}
        className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text">
        <option value="">Choose a track…</option>
        {others.map((track) => <option key={track.id} value={track.id}>{labels.get(track.id)}</option>)}
      </select>
      {error && <p role="alert" className="text-[11px] text-port-error">{error}</p>}
      <div className="flex gap-2">
        <button type="button" onClick={merge} disabled={!intoId || busy} className="port-studio-btn port-studio-btn-primary text-xs">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Merge
        </button>
        <button type="button" onClick={close} disabled={busy} className="port-studio-btn text-xs text-port-text-muted">Cancel</button>
      </div>
    </div>
  );
}
