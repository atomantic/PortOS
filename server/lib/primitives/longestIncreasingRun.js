// Longest-increasing-run over stored positions, shared by task queue positions and Film version moves.
//
// Pure and dependency-free so the browser bundle can import it.

/**
 * Which indexes of `ids` keep their stored position: the longest run whose stored positions
 * already increase in list order. `previous` maps id -> position; ids it lacks are never kept.
 */
export function keptByLongestIncreasingRun(previous, ids) {
  const candidates = [];
  ids.forEach((id, index) => { if (previous.has(id)) candidates.push(index); });
  const tails = [];
  const link = new Array(ids.length).fill(-1);
  for (const index of candidates) {
    const position = previous.get(ids[index]);
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (previous.get(ids[tails[mid]]) < position) low = mid + 1; else high = mid;
    }
    if (low > 0) link[index] = tails[low - 1];
    tails[low] = index;
  }
  const kept = ids.map(() => false);
  for (let index = tails.at(-1) ?? -1; index !== -1; index = link[index]) kept[index] = true;
  return kept;
}
