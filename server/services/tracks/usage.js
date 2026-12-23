/**
 * Which Music Videos and Games depend on a library track.
 *
 * Read-only and built from the cheap sources only: Music Video picker headers
 * (they carry `trackId`, no JSONB bodies), the songs their saved cuts use, and
 * each game's music bindings.
 * Deleting the track stays permitted — this only lets the owner see what
 * would lose its song first.
 */

import { listProjectPickerPage } from '../musicVideo/projects/projects.js';
import { listCutEdits } from '../musicVideo/cuts/cutStore.js';
import { listGames } from '../games/records.js';

const ALL_ROWS = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const toRef = ({ id, name }) => ({ id, name: name || null });

export async function getTrackUsage(trackId) {
  const [{ items: projects }, cuts, games] = await Promise.all([listProjectPickerPage(ALL_ROWS), listCutEdits(), listGames()]);
  const inCut = new Set(cuts.filter(({ data }) => data.trackId === trackId).map(({ projectId }) => projectId));
  return {
    musicVideos: projects.filter((project) => project.trackId === trackId || inCut.has(project.id)).map(toRef),
    games: games.filter((game) => game.musicBindings.some((binding) => binding.trackId === trackId)).map(toRef),
  };
}
