// How a Music Video names the library track it points at. The track list loads
// separately from the project, so "not loaded yet" and "track is gone" are
// different answers: only a ready list that lacks the id proves a deletion.

export const DELETED_TRACK_LABEL = 'Deleted track';

export const isTrackMissing = (tracks, libraryState, trackId) =>
  Boolean(trackId) && libraryState === 'ready' && !tracks.some((track) => track.id === trackId);

export function trackLabel(tracks, libraryState, trackId) {
  if (!trackId) return '—';
  const track = tracks.find((item) => item.id === trackId);
  if (track) return track.title || 'Untitled track';
  if (libraryState === 'ready') return DELETED_TRACK_LABEL;
  return libraryState === 'error' ? 'Unknown track' : 'Loading…';
}
