/**
 * `seededRandom(seed)` — mulberry32, a tiny deterministic PRNG so seeded noise and matches replay identically everywhere.
 *
 * `mulberry32Step` is the same generator with its state held by the caller.
 */

/**
 * One mulberry32 step over an explicit 32-bit state, for callers that keep
 * the generator state inside a serializable record (a tabletop match).
 *
 * @returns {{ value: number, state: number }} value in [0, 1) and the next state
 */
export function mulberry32Step(state) {
  const a = (state + 0x6D2B79F5) >>> 0;
  let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: a };
}

export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    const step = mulberry32Step(a);
    a = step.state;
    return step.value;
  };
}
