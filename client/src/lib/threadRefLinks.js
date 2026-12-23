/**
 * Live view of a thread's stored refs for link components (#25019).
 *
 * A list read with `resolve=links` carries `resolvedRefs`, index-aligned with `refs`. The stored
 * label is frozen when the ref is attached, so it goes stale on a rename; a ref whose target no
 * longer exists must not render as a live link. A thread without `resolvedRefs`, or a ref this
 * build cannot resolve, keeps the stored label.
 */

/** The refs of `thread` that still point at something, each with its current label and, once resolved, its `url`. */
export function liveThreadRefs(thread) {
  const refs = Array.isArray(thread?.refs) ? thread.refs : [];
  const resolved = Array.isArray(thread?.resolvedRefs) ? thread.resolvedRefs : [];
  const live = [];
  refs.forEach((ref, index) => {
    const hit = resolved[index];
    if (hit?.reason === 'missing-target') return;
    const label = hit?.resolved && hit.label ? hit.label : ref.label;
    live.push({ ...ref, label, ...(hit?.resolved && hit.url ? { url: hit.url } : {}) });
  });
  return live;
}
