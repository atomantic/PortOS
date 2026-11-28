/** Parses a bounded static SVG mark into absolute cubic contours in viewBox-normalized coordinates. */
import { SaxesParser } from 'saxes';
import svgpath from 'svgpath';

import { MARK_MAX_BYTES } from './vectorMarkLimits.js';
const SHAPES = new Map(Object.entries({
  svg: ['viewBox', 'width', 'height', 'xmlns', 'version'], g: [], path: ['d'],
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'], circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'], line: ['x1', 'y1', 'x2', 'y2'], polygon: ['points'], polyline: ['points'],
}));
const NUMBER = /^[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:e[+-]?\d+)?$/i;
const fail = message => { throw new Error(message); };
function number(value) {
  if (!NUMBER.test(value) || !Number.isFinite(Number(value))) fail('Expected a finite SVG number');
  return Number(value);
}
const list = value => String(value ?? '').trim().split(/[\s,]+/).map(number);

function shapePath(tag, a) {
  const n = (key, fallback = 0) => a[key] == null ? fallback : number(a[key]);
  if (tag === 'path') return a.d || '';
  if (tag === 'line') return `M${n('x1')} ${n('y1')}L${n('x2')} ${n('y2')}`;
  if (tag === 'polyline' || tag === 'polygon') {
    const points = list(a.points);
    if (points.length < 4 || points.length % 2) fail('Expected SVG point pairs');
    return `M${points.join(' ')}${tag === 'polygon' ? 'Z' : ''}`;
  }
  if (tag === 'rect') {
    const x = n('x'), y = n('y'), w = n('width'), h = n('height');
    const rx = Math.min(n('rx', n('ry')), w / 2), ry = Math.min(n('ry', n('rx')), h / 2);
    if (w <= 0 || h <= 0 || rx < 0 || ry < 0) fail('Invalid SVG rectangle dimensions');
    if (!rx || !ry) return `M${x} ${y}h${w}v${h}h${-w}Z`;
    const arc = `a${rx} ${ry} 0 0 1`;
    return `M${x + rx} ${y}h${w - 2 * rx}${arc} ${rx} ${ry}v${h - 2 * ry}${arc} ${-rx} ${ry}h${2 * rx - w}${arc} ${-rx} ${-ry}v${2 * ry - h}${arc} ${rx} ${-ry}Z`;
  }
  const x = n('cx'), y = n('cy'), rx = n(tag === 'circle' ? 'r' : 'rx'), ry = n(tag === 'circle' ? 'r' : 'ry');
  if (rx <= 0 || ry <= 0) fail('Invalid SVG ellipse radii');
  return `M${x - rx} ${y}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;
}

function transform(value) {
  let left = value.trim();
  const arities = { translate: [1, 2], scale: [1, 2], rotate: [1, 3], matrix: [6], skewX: [1], skewY: [1] };
  while (left) {
    const m = /^(translate|scale|rotate|matrix|skewX|skewY)\s*\(([^()]*)\)\s*,?\s*/.exec(left);
    if (!m || !arities[m[1]].includes(list(m[2]).length)) fail('Invalid SVG transform');
    left = left.slice(m[0].length);
  }
  return value;
}

const mix = (a, b, t) => a + (b - a) * t;
const cubic = (p, a, b, e, t) => (1-t)**3*p + 3*(1-t)**2*t*a + 3*(1-t)*t*t*b + t**3*e;

// Extrema between arc-length samples also belong in the clipping bounds.
function extrema(p, a, b, e) {
  const qa = -p + 3*a - 3*b + e, qb = 2*(p - 2*a + b), qc = a - p;
  if (!qa) return qb ? [-qc / qb] : [];
  const discriminant = qb*qb - 4*qa*qc;
  return discriminant < 0 ? [] : [(-qb + Math.sqrt(discriminant))/(2*qa), (-qb - Math.sqrt(discriminant))/(2*qa)];
}
function contours(d, state, box, shape, result) {
  const path = svgpath(d);
  if (!d || path.err) fail('Invalid SVG path data');
  if (path.segments.some(([, ...values]) => values.some(n => !Number.isFinite(n) || Math.abs(n) > 1e9))) fail('SVG coordinates exceed the supported range');
  path.abs().unshort().unarc();
  if (state.transform) path.transform(state.transform);
  const scale = 1 / Math.max(box[2], box[3]);
  path.translate(-box[0], -box[1]).scale(scale);
  let contour;
  path.iterate(([cmd, ...v], _index, x, y) => {
    if (cmd === 'M') {
      contour = { shape, fill: state.fill, fillRule: state.fillRule, stroke: state.stroke, strokeWidth: state.strokeWidth * scale, start: v, segments: [], closed: false, length: 0 };
      result.paths.push(contour);
      return;
    }
    if (!contour) fail('Expected an SVG moveto');
    let c;
    if (cmd === 'C') c = v;
    else if (cmd === 'Q') c = [mix(x, v[0], 2/3), mix(y, v[1], 2/3), mix(v[2], v[0], 2/3), mix(v[3], v[1], 2/3), v[2], v[3]];
    else {
      let end;
      if (cmd.toUpperCase() === 'Z') { end = contour.start; contour.closed = true; }
      else if (cmd === 'H') end = [v[0], y];
      else if (cmd === 'V') end = [x, v[0]];
      else if (cmd === 'L') end = v;
      else fail('Unsupported SVG path command');
      c = [mix(x, end[0], 1/3), mix(y, end[1], 1/3), mix(x, end[0], 2/3), mix(y, end[1], 2/3), ...end];
    }
    if (![x, y, ...c].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)) fail('SVG coordinates exceed the supported range');
    contour.segments.push(c);
    let px = x, py = y;
    result.extend(x, y);
    for (const t of [...extrema(x, c[0], c[2], c[4]), ...extrema(y, c[1], c[3], c[5])]) {
      if (t > 0 && t < 1) result.extend(cubic(x, c[0], c[2], c[4], t), cubic(y, c[1], c[3], c[5], t));
    }
    result.extend(c[4], c[5]);
    for (let i = 1; i <= 24; i++) {
      const t = i / 24;
      const nx = cubic(x, c[0], c[2], c[4], t);
      const ny = cubic(y, c[1], c[3], c[5], t);
      contour.length += Math.hypot(nx - px, ny - py);
      px = nx; py = ny;
    }
  });
}

export function compileVectorMark(svg) {
  if (typeof svg !== 'string' || svg.length > MARK_MAX_BYTES || new TextEncoder().encode(svg).length > MARK_MAX_BYTES) fail('Each SVG mark must fit in 64 KiB');
  // Only numeric drawing geometry leaves this parser. No XML node, style, namespace,
  // external resource, or submitted markup is inserted into the host document.
  const stack = [], paths = [];
  let box, shape = 0, left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const result = { paths, extend(x, y) { left = Math.min(x, left); right = Math.max(x, right); top = Math.min(y, top); bottom = Math.max(y, bottom); } };
  const parser = new SaxesParser();
  for (const event of ['doctype', 'processinginstruction', 'cdata']) parser.on(event, () => fail('SVG marks allow only static shapes and groups'));
  parser.on('text', text => { if (text.trim()) fail('Text content is not supported in SVG marks'); });
  parser.on('opentag', ({ name, attributes: a }) => {
    const parent = stack.at(-1);
    if (!SHAPES.has(name) || (!parent ? name !== 'svg' : name === 'svg' || !['svg', 'g'].includes(parent.tag))) fail(`Unsupported SVG mark element: ${name}`);
    if (stack.length > 32) fail('SVG groups are nested too deeply');
    for (const key of Object.keys(a)) {
      if (!SHAPES.get(name).includes(key) && !['fill', 'fill-rule', 'stroke', 'stroke-width', 'transform', 'id'].includes(key)) fail(`Unsupported SVG mark attribute: ${key}`);
    }
    if (a.xmlns != null && a.xmlns !== 'http://www.w3.org/2000/svg') fail('Unsupported SVG namespace');
    for (const paint of [a.fill, a.stroke]) {
      if (paint != null && !/^(?:#[\da-f]{3}|#[\da-f]{4}|#[\da-f]{6}|#[\da-f]{8}|[a-z]{1,24})$/i.test(paint)) fail('SVG paints must be static colors');
    }
    if (a['fill-rule'] != null && !['nonzero', 'evenodd'].includes(a['fill-rule'])) fail('Invalid SVG fill rule');
    const state = { tag: name, fill: a.fill ?? parent?.fill ?? 'black', fillRule: a['fill-rule'] ?? parent?.fillRule ?? 'nonzero',
      stroke: a.stroke ?? parent?.stroke ?? 'none', strokeWidth: a['stroke-width'] == null ? parent?.strokeWidth ?? 1 : number(a['stroke-width']),
      transform: [parent?.transform, a.transform && transform(a.transform)].filter(Boolean).join(' ') };
    if (state.strokeWidth < 0 || state.strokeWidth > 1e6 || state.transform.length > 2048) fail('Unsupported SVG stroke width or transform complexity');
    stack.push(state);
    if (name === 'svg') {
      box = a.viewBox ? list(a.viewBox) : [0, 0, number(a.width), number(a.height)];
      if (box.length !== 4 || box[2] <= 0 || box[3] <= 0) fail('SVG marks need a positive viewBox or width and height');
    } else if (name !== 'g') contours(shapePath(name, a), state, box, shape++, result);
  });
  parser.on('closetag', () => stack.pop());
  parser.write(svg).close();
  const drawn = paths.filter(p => p.segments.length);
  const length = drawn.reduce((sum, p) => sum + p.length, 0);
  if (!length || !Number.isFinite(length)) fail('SVG mark has no drawable outline');
  return { paths: drawn, bounds: { x: left, y: top, width: right - left, height: bottom - top }, length };
}
