// Words for what deleting a track would leave without its song.

const MAX_NAMED = 5;

const nameList = (rows) => {
  const names = rows.slice(0, MAX_NAMED).map((row) => row.name || 'Untitled');
  const rest = rows.length - names.length;
  return rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(', ');
};

const plural = (count, noun) => (count === 1 ? noun : `${noun}s`);

const dependentSentence = (rows, noun) => (rows.length
  ? ` ${rows.length} ${plural(rows.length, noun)} ${rows.length === 1 ? 'uses' : 'use'} it: ${nameList(rows)}.`
  : '');

/** The delete confirm's question; a plain "Delete track?" when nothing depends on it; a failed read (`{ unknown: true }`) says so. */
export function deleteTrackPrompt(usage) {
  if (usage?.unknown) return 'Delete track? PortOS could not check which Music Videos or games use it.';
  const musicVideos = usage?.musicVideos ?? [];
  const games = usage?.games ?? [];
  if (!musicVideos.length && !games.length) return 'Delete track?';
  const consequences = [
    musicVideos.length && `${musicVideos.length === 1 ? 'It' : 'They'} will have no song until you choose another.`,
    games.length && 'Games will flag the missing track until you unbind it.',
  ].filter(Boolean).join(' ');
  return `Delete track?${dependentSentence(musicVideos, 'music video')}${dependentSentence(games, 'game')} ${consequences}`;
}
