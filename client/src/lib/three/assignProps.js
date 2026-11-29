// Writes declarative option values onto a Three.js object — arrays into vector and euler setters, numbers into scalable vectors, color values into colors — skipping values unchanged since the last write.
//
// `previous` is the option object last applied to the same target. A value
// equal to its previous one (arrays compared element-wise) is skipped, so a
// re-render that passes a fresh `[x, y, z]` literal does not snap back state a
// user moved since, such as an orbit target panned away from its initial value.
// The conversions follow the react-three-fiber prop rules the scenes were
// written against. Returns whether anything was written.

import { Mesh } from 'three';

const sameValue = (a, b) => a === b
  || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]));

export function assignProps(target, props, previous = null) {
  let changed = false;
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (previous && key in previous && sameValue(value, previous[key])) continue;
    changed = true;
    const current = target[key];
    const settable = current !== null && typeof current === 'object' && typeof current.set === 'function';
    if (current?.isColor && (typeof value === 'string' || typeof value === 'number' || value?.isColor)) current.set(value);
    else if (settable && typeof current.copy === 'function' && value?.constructor === current.constructor) current.copy(value);
    else if (settable && Array.isArray(value)) current.set(...value);
    else if (settable && typeof value === 'number') {
      if (typeof current.setScalar === 'function') current.setScalar(value);
      else current.set(value);
    } else target[key] = value;
  }
  return changed;
}

/** `target` after `assignProps(target, props)`, for building objects inline. */
export function withProps(target, props = {}) {
  assignProps(target, props);
  return target;
}

/** A mesh of `geometry` and `material` with `props` (transform, name, flags) applied. */
export function createMesh(geometry, material, props) {
  return withProps(new Mesh(geometry, material), props);
}
