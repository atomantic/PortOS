// What a Regenerate will re-render, mirroring the server: an image the director
// edited or chose (`image.pinned`) is kept unless it is named directly (#24571).
const isPinned = (stage, key) => !!stage.images?.[key]?.pinned;

/** `{ rerender, kept }` image counts for a sheet-level Regenerate with no target. */
export function sheetRegenerateCounts(stage) {
  const keys = Object.keys(stage.plan || {});
  const kept = keys.filter((key) => isPinned(stage, key)).length;
  return { rerender: keys.length - kept, kept };
}

/** How many other images re-render when `key` does: its transitive, unkept dependents. */
export function dependentCount(stage, key) {
  const out = new Set([key]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of Object.values(stage.plan || {})) {
      if (!out.has(item.key) && !isPinned(stage, item.key) && (item.deps || []).some((dep) => out.has(dep))) { out.add(item.key); grew = true; }
    }
  }
  return out.size - 1;
}

export const pinnedLabel = (image) => (image?.pinned === 'edit' ? 'Kept: your edit' : image?.pinned === 'picked' ? 'Kept: your pick' : null);
