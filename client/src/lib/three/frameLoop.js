// One requestAnimationFrame loop steps every active scene root: continuous roots each frame, on-demand roots until their requested frames run out.
//
// Roots register while their canvas is mounted and visible. A root's `step()`
// runs its frame callbacks, renders, and returns how many more frames it still
// wants, so the loop stops itself once every root is idle and `requestFrames`
// restarts it. A root that throws is reported through its own `fail()` instead
// of breaking the loop for every other canvas.

const roots = new Set();
let scheduled = false;
let stepping = false;

function tick() {
  scheduled = false;
  stepping = true;
  let pending = 0;
  try {
    for (const root of roots) {
      if (!root.wantsFrame()) continue;
      try {
        pending += root.step();
      } catch (error) {
        root.fail(error);
      }
    }
  } finally {
    stepping = false;
  }
  if (pending > 0) schedule();
}

function schedule() {
  if (scheduled || !roots.size) return;
  scheduled = true;
  requestAnimationFrame(tick);
}

/** Starts stepping `root` on the shared loop; returns the function that stops it. */
export function addFrameRoot(root) {
  roots.add(root);
  if (root.wantsFrame()) schedule();
  return () => { roots.delete(root); };
}

/** Wakes the loop so a registered root that wants frames gets one. */
export function requestFrames() {
  schedule();
}

/** True while frame callbacks run, so an invalidation from inside one can ask for a second frame. */
export function isStepping() {
  return stepping;
}
