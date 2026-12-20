/**
 * Which Music Videos and Games depend on a library track.
 *
 * Read-only and built from the cheap sources only: Music Video picker headers
 * (they carry `trackId`, no JSONB bodies) and each game's music bindings.
 * Deleting the track stays permitted — this only lets the owner see what
 * would lose its song first.
 */

import { listProjectPickerPage } from '../musicVideo/projects/projects.js';
import { listGames } from '../games/records.js';

const ALL_ROWS = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const toRef = ({ id, name }) => ({ id, name: name || null });

export async function getTrackUsage(trackId) {
  const [{ items: projects }, games] = await Promise.all([listProjectPickerPage(ALL_ROWS), listGames()]);
  return {
    musicVideos: projects.filter((project) => project.trackId === trackId).map(toRef),
    games: games.filter((game) => game.musicBindings.some((binding) => binding.trackId === trackId)).map(toRef),
  };
}
