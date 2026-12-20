/**
 * Image picks grouped under their headings, in the order each heading first
 * appears, so a long board's stills stay findable under "Shot stills" and
 * "Cast & Sets" rather than in one unlabeled run.
 */
export function groupSources(sources) {
  const groups = new Map();
  for (const source of sources) {
    if (!groups.has(source.group)) groups.set(source.group, []);
    groups.get(source.group).push(source);
  }
  return [...groups].map(([heading, items]) => ({ heading, items }));
}
