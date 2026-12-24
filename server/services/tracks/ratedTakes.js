/** Rows of the takes the owner rated, with what made each one, newest first. Pure. */

export function listRatedTakes(tracks, { rating } = {}) {
  return (tracks || []).flatMap((track) => (track.renders || [])
    .filter((take) => (rating ? take.rating === rating : Boolean(take.rating)))
    .map((take) => ({
      trackId: track.id,
      renderId: take.id,
      trackTitle: track.title,
      artist: track.artist || '',
      title: take.title || '',
      rating: take.rating,
      note: take.note || '',
      style: take.authoredPrompt || take.prompt || '',
      lyrics: take.lyrics || '',
      source: take.source || '',
      engine: take.engine || '',
      durationSec: take.durationSec,
      audioFilename: take.audioFilename,
      createdAt: take.createdAt,
    })))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}
