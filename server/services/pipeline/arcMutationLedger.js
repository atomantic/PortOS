// A checkpoint marks offsets into the gate's episode edits and persisted series
// writes. A rewind only considers writes after that checkpoint.
export function createArcMutationLedger() {
  const writes = [];
  const seriesWrites = [];
  const heldAt = new WeakMap();

  return {
    hold: (snapshot) => {
      if (snapshot) heldAt.set(snapshot, { episodes: writes.length, series: seriesWrites.length });
      return snapshot;
    },
    note: (edits) => {
      if (Array.isArray(edits) && edits.length) writes.push(...edits);
    },
    noteSeriesWrite: (write) => { seriesWrites.push(write); },
    since: (snapshot, until) => {
      const from = snapshot ? heldAt.get(snapshot) : undefined;
      return from === undefined ? [] : writes.slice(from.episodes, heldAt.get(until)?.episodes);
    },
    seriesWritesSince: (snapshot, until) => {
      const from = snapshot ? heldAt.get(snapshot) : undefined;
      return from === undefined ? [] : seriesWrites.slice(from.series, heldAt.get(until)?.series);
    },
  };
}
