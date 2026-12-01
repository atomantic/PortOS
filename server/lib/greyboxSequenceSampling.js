/** Renderer-independent sequence sampling shared by the browser and server. */

function sample(keys, timeSec) {
  const right = keys.findIndex((key) => key.timeSec > timeSec);
  if (right === 0) return keys[0];
  if (right === -1) return keys.at(-1);
  const a = keys[right - 1];
  const b = keys[right];
  const t = (timeSec - a.timeSec) / (b.timeSec - a.timeSec);
  const mix = (x, y) => x + (y - x) * t;
  return Object.fromEntries(Object.keys(a).map((key) => [key, Array.isArray(a[key]) ? a[key].map((v, i) => mix(v, b[key][i])) : mix(a[key], b[key])]));
}

/** Evaluate any frame directly, including out of order. Never resets at a cut. */
export function evaluateGreyboxSequence(plan, shotId, timeSec) {
  if (!Number.isFinite(timeSec) || timeSec < 0 || timeSec > plan.durationSec) throw new Error('Time is outside the master timeline');
  const range = plan.shots.find((shot) => (shot.id || shot.shotId) === shotId);
  if (!range) throw new Error('Unknown sequence shot');
  const anchors = plan.scene.anchors.map((anchor) => {
    const track = plan.anchorTracks.find((item) => item.anchorId === anchor.id);
    if (!track) return anchor;
    const { position, facingDegrees } = sample(track.keys, timeSec);
    return { ...anchor, position, facingDegrees: ((facingDegrees % 360) + 540) % 360 - 180 };
  });
  const camera = plan.scene.shots.find((shot) => shot.id === range.shotId);
  const shot = range.keys ? { ...camera, ...sample(range.keys, timeSec) } : camera;
  if (shot.position.every((v, i) => Math.abs(v - shot.target[i]) < 1e-8)) throw new Error('Interpolated camera sits on its target');
  return { scene: { ...plan.scene, anchors }, shot };
}

/** Half-open ranges on one global frame grid. Gaps are intentional omissions. */
export function greyboxSequenceFrames(plan) {
  return plan.shots.flatMap((shot) => {
    const start = Math.ceil(shot.startSec * plan.fps - 1e-8);
    const end = Math.ceil(shot.endSec * plan.fps - 1e-8);
    return Array.from({ length: end - start }, (_, index) => ({ clipId: shot.id || shot.shotId, shotId: shot.shotId, frame: start + index, timeSec: (start + index) / plan.fps, shotFrame: index }));
  });
}
