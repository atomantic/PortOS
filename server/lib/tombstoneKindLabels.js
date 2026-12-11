/**
 * Kind labels and the "N universes, M decks" summary of tombstone-GC prune counts.
 *
 * A pure leaf module (no server-only imports) shared by the orchestrator log, the
 * ops CLI and the Data Manager toast, so the wording stays identical everywhere.
 */

export const KIND_LABELS = Object.freeze({
  universe: ['universe', 'universes'],
  series: ['series', 'series'],
  issue: ['issue', 'issues'],
  mediaCollection: ['collection', 'collections'],
  author: ['author', 'authors'],
  artist: ['artist', 'artists'],
  album: ['album', 'albums'],
  track: ['track', 'tracks'],
  creativeDirectorProject: ['creative director project', 'creative director projects'],
  musicVideoProject: ['music video', 'music videos'],
  moodBoard: ['mood board', 'mood boards'],
  fableLoom: ['loom', 'looms'],
  writersRoomWork: ['writers room work', 'writers room works'],
  writersRoomFolder: ['writers room folder', 'writers room folders'],
  writersRoomExercise: ['writers room exercise', 'writers room exercises'],
  commissionFeedback: ['commission feedback', 'commission feedback'],
  creativeCommission: ['commission', 'commissions'],
  deck: ['deck', 'decks'],
  storyboard: ['storyboard', 'storyboards'],
});

/** Deduped plural labels, "universes, series, decks" (series/issue cohort coupling repeats kinds). */
export function kindPluralList(kinds) {
  return [...new Set(kinds.map((k) => KIND_LABELS[k]?.[1] ?? k))].join(', ');
}

/**
 * Names the paused peers from `heldByPausedPeers`. Resume or remove releases
 * the deletes they have not received; pausing does not.
 */
export function pausedHoldSentence(held) {
  if (!Array.isArray(held) || held.length === 0) return '';
  const ids = held.map((row) => row?.instanceId).filter(Boolean);
  const kinds = [...new Set(held.flatMap((row) => (Array.isArray(row?.kinds) ? row.kinds : [])))];
  const who = ids.length === 1 ? `Paused peer ${ids[0]} is` : `Paused peers ${ids.join(', ')} are`;
  return `${who} holding ${kindPluralList(kinds) || 'deleted records'}. Resume or remove the peer to release them.`;
}

/** "2 universes, 1 series, 3 decks" from a `prunedByKind` map; '' when all zero. */
export function formatPrunedByKind(prunedByKind) {
  return Object.entries(prunedByKind ?? {})
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => {
      const [singular, plural] = KIND_LABELS[kind] ?? [kind, kind];
      return `${count} ${count === 1 ? singular : plural}`;
    })
    .join(', ');
}
