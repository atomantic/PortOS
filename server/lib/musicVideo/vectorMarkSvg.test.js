import { describe, expect, it } from 'vitest';
import parity from './fixtures/vectorMarkParity.json' with { type: 'json' };
import { compileVectorMark } from './vectorMarkSvg.js';

// Every case's compiled mark or refusal, recorded from the saxes@6.0.0 + svgpath@2.6.0
// implementation this module replaced (#20674). saxes worded well-formedness errors with its own
// "line:column: reason" text, so those cases only have to be refused as malformed XML. The corpus
// leaves out rotated arcs whose radii need scaling: their cubic count turns on the last bit of
// Math.sin/cos/acos, which differs between CPU architectures (see the scaled-radius test below).
const SAXES_MESSAGE = /^\d+:\d+: /;
const MALFORMED = /^Malformed SVG mark XML at line \d+, column \d+: /;
const TOLERANCE = 1e-9;
const V = 'viewBox="0 0 10 10"';

const outcome = svg => {
  try {
    return compileVectorMark(svg);
  } catch (error) {
    return { error: error.message };
  }
};

function differences(actual, expected, path = 'mark') {
  if (typeof expected === 'number') {
    const close = typeof actual === 'number' && Math.abs(actual - expected) <= TOLERANCE * Math.max(1, Math.abs(expected));
    return close ? [] : [`${path}: ${actual} instead of ${expected}`];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [`${path}: ${actual?.length} entries instead of ${expected.length}`];
    return expected.flatMap((value, i) => differences(actual[i], value, `${path}[${i}]`));
  }
  if (expected && typeof expected === 'object') {
    const keys = Object.keys(expected);
    if (Object.keys(actual ?? {}).sort().join() !== [...keys].sort().join()) return [`${path}: keys ${Object.keys(actual ?? {})} instead of ${keys}`];
    return keys.flatMap(key => differences(actual[key], expected[key], `${path}.${key}`));
  }
  return actual === expected ? [] : [`${path}: ${JSON.stringify(actual)} instead of ${JSON.stringify(expected)}`];
}

describe('compileVectorMark parity with the retired saxes and svgpath implementation', () => {
  it('replays a recorded corpus covering acceptance and refusal', () => {
    expect(parity.filter(({ expected }) => !expected.error).length).toBeGreaterThan(150);
    expect(parity.filter(({ expected }) => expected.error).length).toBeGreaterThan(150);
    expect(new Set(parity.map(({ name }) => name)).size).toBe(parity.length);
  });

  it.each(parity)('$name', ({ svg, expected }) => {
    const actual = outcome(svg);
    if (!expected.error) {
      expect(actual.error).toBeUndefined();
      expect(differences(actual, expected)).toEqual([]);
    } else if (SAXES_MESSAGE.test(expected.error)) {
      expect(actual.error).toMatch(MALFORMED);
    } else {
      expect(actual.error).toBe(expected.error);
    }
  });
});

describe('compileVectorMark arcs whose radii need scaling', () => {
  it('draws a rotated half-ellipse through both endpoints on any architecture', () => {
    // Scaled radii make the sweep exactly 180 degrees, and it comes from acos near -1, where one
    // input bit moves the angle by about 1e-8. Rounding therefore decides between two and three
    // cubics (svgpath split it the same platform-dependent way); the drawn shape is what's fixed.
    const mark = compileVectorMark(`<svg ${V}><path d="M1 8A3 1 400 1 1 6 9"/></svg>`);
    const [contour] = mark.paths;
    const [endX, endY] = contour.segments.at(-1).slice(4);
    expect([2, 3]).toContain(contour.segments.length);
    expect(contour.start).toEqual([0.1, 0.8]);
    expect(endX).toBeCloseTo(0.6, 6);
    expect(endY).toBeCloseTo(0.9, 6);
    expect(mark.length).toBeCloseTo(0.9576, 3);
  });
});

describe('compileVectorMark where the owned reader deliberately differs', () => {
  const rect = transform => `<svg ${V}><rect transform="${transform}" width="4" height="4"/></svg>`;

  it('refuses the non-SVG R path command as invalid path data', () => {
    // svgpath parsed R, so the compiler refused it later as an unsupported command or a range error.
    expect(outcome(`<svg ${V}><path d="M0 0R1 2 3 4"/></svg>`).error).toBe('Invalid SVG path data');
    expect(outcome(`<svg ${V}><path d="M0 0R1 2 3 4L2e9 0"/></svg>`).error).toBe('Invalid SVG path data');
  });

  it('reads line breaks inside transform arguments as separators', () => {
    // svgpath ignored "translate(1&#10;2)" and collapsed "scale(2) translate(1&#10;2)" to a point.
    expect(outcome(rect('translate(1&#10;2)'))).toEqual(outcome(rect('translate(1 2)')));
    expect(outcome(rect('scale(2) translate(1\u20282)'))).toEqual(outcome(rect('scale(2) translate(1 2)')));
  });

  it('refuses unpaired surrogates as malformed XML', () => {
    // saxes read a lone high surrogate together with the next character and accepted the mark.
    expect(outcome(`<svg ${V}><rect id="a\ud800b" width="4" height="4"/></svg>`).error).toMatch(MALFORMED);
  });

  it('refuses a DOCTYPE when it starts, without reading its internal subset', () => {
    // saxes read the subset first and reported the unterminated one below as malformed XML.
    expect(outcome(`<!DOCTYPE svg [<!ENTITY e "x"<svg ${V}><rect width="4" height="4"/></svg>`).error).toBe('SVG marks allow only static shapes and groups');
  });

  it('keeps XML 1.0 line ends under a version 1.1 declaration', () => {
    expect(outcome(`<?xml version="1.1"?><svg ${V}><path d="M0 0\u0085L1 1"/></svg>`).error).toBe('Invalid SVG path data');
  });
});

describe('compileVectorMark malformed XML reports', () => {
  it('names the position and the problem', () => {
    expect(outcome(`<svg ${V}>\n  <g>\n</svg>`).error).toBe('Malformed SVG mark XML at line 3, column 1: </svg> does not close <g>');
    expect(outcome(`<svg ${V}><rect width="4" height="4"/><g`).error).toBe('Malformed SVG mark XML at line 1, column 54: <g> start tag is cut off');
    expect(outcome(`<svg ${V}><rect width="4" height="4"/>`).error).toBe('Malformed SVG mark XML at line 1, column 54: <svg> is never closed');
  });
});
