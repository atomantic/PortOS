/** Merge buffered installer output with its live tail, keyed by job and sequence. */
export function mergeSoftwareJobLines(buffered = [], live = [], limit = 6) {
  const saved = buffered.at(-1);
  const streamed = live.at(-1);
  if (!saved) return live.slice(-limit);
  if (!streamed) return buffered.slice(-limit);
  if (saved.jobId !== streamed.jobId) {
    return (streamed.startedAt >= saved.startedAt ? live : buffered).slice(-limit);
  }
  const additions = live.filter((line) => line.sequence > saved.sequence);
  return [...buffered, ...additions].slice(-limit);
}

export function appendSoftwareJobLine(lines, frame) {
  return mergeSoftwareJobLines(lines, [frame]);
}
