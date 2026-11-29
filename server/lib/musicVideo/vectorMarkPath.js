/** SVG path data for vector marks: parsing, absolute M/L/C/Q/Z segments with arcs as cubics, and affine placement. */

// The grammar, implicit-command rules, arc conversion and matrix arithmetic repeat svgpath@2.6.0
// (MIT, Copyright (C) 2013-2015 Vitaly Puzrin) operation for operation, so marks stored while that
// package compiled them keep the same geometry. vectorMarkSvg.test.js replays the recorded output.

const COUNTS = new Map(Object.entries({ m: 2, z: 0, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7 })
  .flatMap(([command, count]) => [[command, count], [command.toUpperCase(), count]]));
// svgpath separated values with JavaScript whitespace plus U+180E.
const SPACES = /[\s\u180E]*/y;
const NUMBER_START = '0123456789+-.';
const TAU = Math.PI * 2;
const isDigit = code => code >= 48 && code <= 57;

// End index of the number at `start`, or -1. Like svgpath this refuses "09"-style leading zeros
// and an exponent after a bare "." or a one-digit "5.".
function numberEnd(d, start) {
  let i = start + (d[start] === '+' || d[start] === '-' ? 1 : 0);
  const first = i;
  while (isDigit(d.charCodeAt(i))) i++;
  const integers = i - first;
  let fraction = -1;
  if (d[i] === '.') {
    const dot = ++i;
    while (isDigit(d.charCodeAt(i))) i++;
    fraction = i - dot;
  }
  if ((!integers && fraction < 0) || (integers > 1 && d[first] === '0')) return -1;
  if (d[i] !== 'e' && d[i] !== 'E') return i;
  if (!fraction && integers < 2) return -1;
  i += d[i + 1] === '+' || d[i + 1] === '-' ? 2 : 1;
  const exponent = i;
  while (isDigit(d.charCodeAt(i))) i++;
  return i > exponent ? i : -1;
}

/** `[command, ...values]` per drawing command with implicit repeats split out and the leading moveto made absolute, or null for invalid path data. */
export function parsePathData(d) {
  const segments = [];
  let i = 0;
  const skip = () => { SPACES.lastIndex = i; SPACES.test(d); i = SPACES.lastIndex; };
  skip();
  while (i < d.length) {
    const command = d[i];
    const count = COUNTS.get(command);
    if (count === undefined) return null;
    i++;
    skip();
    if (!count) {
      segments.push([command]);
      continue;
    }
    const values = [];
    let comma;
    do {
      for (let k = 0; k < count; k++) {
        if (count === 7 && (k === 3 || k === 4)) {
          // Arc flags are single characters, so "a1 1 0 00 1 1" packs both.
          if (d[i] !== '0' && d[i] !== '1') return null;
          values.push(Number(d[i++]));
        } else {
          const end = numberEnd(d, i);
          if (end < 0) return null;
          values.push(Number.parseFloat(d.slice(i, end)) + 0);
          i = end;
        }
        skip();
        comma = d[i] === ',';
        if (comma) {
          i++;
          skip();
        }
      }
    } while (comma || NUMBER_START.includes(d[i] ?? ' '));
    // Coordinate pairs after a moveto's first are implicit linetos.
    const repeat = command === 'm' ? 'l' : command === 'M' ? 'L' : command;
    for (let k = 0; k < values.length; k += count) segments.push([k ? repeat : command, ...values.slice(k, k + count)]);
  }
  if (segments.length && segments[0][0] !== 'M' && segments[0][0] !== 'm') return null;
  if (segments.length) segments[0][0] = 'M';
  return segments;
}

// Callers pass unit-length radius vectors, so the dot product is the cosine.
function vectorAngle(ux, uy, vx, vy) {
  const sign = ux * vy - uy * vx < 0 ? -1 : 1;
  return sign * Math.acos(Math.min(1, Math.max(-1, ux * vx + uy * vy)));
}

// Endpoint arc to center form (SVG 1.1 implementation notes F.6.5, with F.6.6 radius
// correction), then one cubic per arc of at most 90 degrees. Returns [] when the arc is a line.
function arcCurves(x1, y1, x2, y2, largeArc, sweep, rx, ry, rotation) {
  const sin = Math.sin(rotation * TAU / 360);
  const cos = Math.cos(rotation * TAU / 360);
  const x1p = cos * (x1 - x2) / 2 + sin * (y1 - y2) / 2;
  const y1p = -sin * (x1 - x2) / 2 + cos * (y1 - y2) / 2;
  if ((x1p === 0 && y1p === 0) || rx === 0 || ry === 0) return [];
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  const lambda = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const rxSq = rx * rx, rySq = ry * ry, x1pSq = x1p * x1p, y1pSq = y1p * y1p;
  let radicand = rxSq * rySq - rxSq * y1pSq - rySq * x1pSq;
  // Rounding can push the radicand of a corrected (just reachable) radius slightly below zero.
  if (radicand < 0) radicand = 0;
  radicand /= rxSq * y1pSq + rySq * x1pSq;
  radicand = Math.sqrt(radicand) * (largeArc === sweep ? -1 : 1);
  const cxp = radicand * rx / ry * y1p;
  const cyp = radicand * -ry / rx * x1p;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const v1x = (x1p - cxp) / rx, v1y = (y1p - cyp) / ry;
  let theta = vectorAngle(1, 0, v1x, v1y);
  let delta = vectorAngle(v1x, v1y, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (sweep === 0 && delta > 0) delta -= TAU;
  if (sweep === 1 && delta < 0) delta += TAU;
  const count = Math.max(Math.ceil(Math.abs(delta) / (TAU / 4)), 1);
  delta /= count;
  const alpha = 4 / 3 * Math.tan(delta / 4);
  const curves = [];
  for (let k = 0; k < count; k++) {
    const x1u = Math.cos(theta), y1u = Math.sin(theta);
    const x2u = Math.cos(theta + delta), y2u = Math.sin(theta + delta);
    const unit = [x1u - y1u * alpha, y1u + x1u * alpha, x2u + y2u * alpha, y2u - x2u * alpha, x2u, y2u];
    const curve = [];
    for (let j = 0; j < 6; j += 2) {
      const px = unit[j] * rx, py = unit[j + 1] * ry;
      curve.push(cos * px - sin * py + cx, sin * px + cos * py + cy);
    }
    curves.push(curve);
    theta += delta;
  }
  return curves;
}

const isIdentity = m => m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;

/** Product of affine matrices `[a, b, c, d, e, f]`, leftmost applied last, skipping identities; null when none remain. */
export function composeMatrices(matrices) {
  const factors = matrices.filter(m => m && !isIdentity(m));
  if (!factors.length) return null;
  return factors.reduce((l, r) => [
    l[0] * r[0] + l[2] * r[1], l[1] * r[0] + l[3] * r[1], l[0] * r[2] + l[2] * r[3], l[1] * r[2] + l[3] * r[3],
    l[0] * r[4] + l[2] * r[5] + l[4], l[1] * r[4] + l[3] * r[5] + l[5],
  ]);
}

/** Absolute M/L/C/Q/Z segments for parsed path data, placed by `matrix` (null for none): S/T expanded, arcs as cubics and H/V as lines. */
export function outlineSegments(segments, matrix) {
  const out = [];
  let x = 0, y = 0, startX = 0, startY = 0, previous;
  // H and V resolve against the point the previous emitted segment ends on, which after an arc
  // is its last cubic's rounded end rather than the arc's exact endpoint.
  let ex = 0, ey = 0;
  for (const [command, ...v] of segments) {
    const upper = command.toUpperCase();
    if (command !== upper) {
      if (upper === 'A') { v[5] += x; v[6] += y; }
      else if (upper === 'V') v[0] += y;
      else for (let k = 0; k < v.length; k++) v[k] += k % 2 ? y : x;
    }
    let segment = [upper, ...v];
    if (upper === 'T' || upper === 'S') {
      // A shorthand reflects the previous control point only after its own curve kind.
      const k = upper === 'T' ? 1 : 3;
      const reflected = previous[0] === (upper === 'T' ? 'Q' : 'C');
      const control = reflected ? [x - (previous[k] - x), y - (previous[k + 1] - y)] : [x, y];
      segment = [upper === 'T' ? 'Q' : 'C', ...control, ...v];
    }
    previous = segment;
    if (upper === 'A') {
      const curves = arcCurves(x, y, v[5], v[6], v[3], v[4], v[0], v[1], v[2]);
      if (curves.length) out.push(...curves.map(curve => ['C', ...curve]));
      else out.push(['L', v[5], v[6]]);
    } else if (upper === 'H') out.push(['L', v[0], ey]);
    else if (upper === 'V') out.push(['L', ex, v[0]]);
    else out.push(segment);
    if (upper === 'M') { x = startX = v[0]; y = startY = v[1]; }
    else if (upper === 'H') x = v[0];
    else if (upper === 'V') y = v[0];
    else if (upper === 'Z') { x = startX; y = startY; }
    else { x = v.at(-2); y = v.at(-1); }
    [ex, ey] = upper === 'Z' ? [startX, startY] : out.at(-1).slice(-2);
  }
  if (!matrix) return out;
  const [a, b, c, d, e, f] = matrix;
  return out.map(([command, ...v]) => {
    const placed = [command];
    for (let k = 0; k < v.length; k += 2) placed.push(v[k] * a + v[k + 1] * c + e, v[k] * b + v[k + 1] * d + f);
    return placed;
  });
}
