// Names the library track a Music Video points at, telling a deleted track from one still loading.
//
// The track list loads apart from the project, so only a ready list lacking the id proves a deletion.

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
