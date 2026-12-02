/** Overlays a CoS agent update with the metadata from a partial snapshot or socket event. */
export function mergeAgentRecords(base, update) {
  if (!base) return update;
  if (!update) return base;
  return {
    ...base,
    ...update,
    metadata: {
      ...base.metadata,
      ...update.metadata,
    },
  };
}
