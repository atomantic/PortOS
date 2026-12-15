// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LAYER_GAIN,
  LAYER_GAIN_MAX,
  LAYER_GAIN_MIN,
  parseStrudelLayers,
  setStrudelLayerGain,
} from './codeLayers.js';

describe('parseStrudelLayers', () => {
  it('parses a simple stack and derives labels from s(...) and .s(...)', () => {
    const code = 'stack(s("sbd*4"), note("c3").s("sawtooth"))';
    const result = parseStrudelLayers(code);
    expect(result.ok).toBe(true);
    expect(result.empty).toBe(false);
    expect(result.layers.map(({ label, gain }) => ({ label, gain }))).toEqual([
      { label: 'sbd*4', gain: null },
      { label: 'sawtooth', gain: null },
    ]);
  });

  it('falls back to Layer N when no s(...) string literal is present', () => {
    const code = 'stack(note("c3 e3 g3").gain(0.5), silence, note("c2").s(synthVar))';
    const result = parseStrudelLayers(code);
    expect(result.ok).toBe(true);
    expect(result.layers.map(({ label, gain }) => ({ label, gain }))).toEqual([
      { label: 'Layer 1', gain: 0.5 },
      { label: 'Layer 2', gain: null },
      { label: 'Layer 3', gain: null },
    ]);
  });

  it('accepts optional setcps/setcpm, semicolons, blank lines, line comments, and trailing commas', () => {
    const code = [
      '// Tempo',
      'setcps(120 / 60 / 4);',
      '',
      '// Main arrangement',
      'stack(',
      '  // Lead',
      '  note("<[c3,eb3,g3] [ab2,c3,eb3]>").s(\'sawtooth\').lpf(600).every(4, x => x.rev()).gain(.35),',
      '  s("sbd*4").gain(0), // kick',
      ');',
      '// done',
    ].join('\n');

    const result = parseStrudelLayers(code);
    expect(result.ok).toBe(true);
    expect(result.layers.map(({ label, gain }) => ({ label, gain }))).toEqual([
      { label: 'sawtooth', gain: 0.35 },
      { label: 'sbd*4', gain: 0 },
    ]);

    const cpm = 'setcpm(124 / 4)\nstack(s("sbd*4"))';
    expect(parseStrudelLayers(cpm).ok).toBe(true);
  });

  it('marks blank or comment-only code as empty without error', () => {
    expect(parseStrudelLayers('')).toEqual({ ok: false, empty: true, layers: [] });
    expect(parseStrudelLayers('  \n// just a note\n')).toEqual({ ok: false, empty: true, layers: [] });
  });

  it('rejects songs outside the simple-stack shape', () => {
    const rejected = [
      // Method on stack itself
      'stack(s("sbd*4")).gain(0.5)',
      'stack(s("sbd*4")).lpf(800)',
      // Leading label block
      'drums: s("sbd*4")',
      '$: stack(s("sbd*4"))',
      // Two top-level expressions / bindings
      'const tempo = 0.5\nstack(s("sbd*4"))',
      'note("c3")\nstack(s("sbd*4"))',
      'setcps(0.5)\nsetcpm(120)\nstack(s("sbd*4"))',
      'stack(s("sbd*4")); note("c3")',
      // Single non-stack expression
      'note("c3 e3 g3").s("sawtooth")',
      // Patterned, variable, negative, or empty .gain
      'stack(s("sbd*4").gain("0.2 0.8"))',
      'stack(s("sbd*4").gain(sine))',
      'stack(s("sbd*4").gain(-0.2))',
      'stack(s("sbd*4").gain())',
      // Duplicate .gain on the same layer
      'stack(s("sbd*4").gain(0.5).gain(0.8))',
      // Empty stack or empty slot
      'stack()',
      'stack(s("sbd*4"), , note("c3"))',
      // Unterminated string or unbalanced parens
      'stack(s("sbd*4))',
      'stack(s("sbd*4")',
      // Non-call chain or trailing operator
      'stack(s("sbd*4").foo)',
      'stack(s("sbd*4") + 1)',
      // Block comment
      '/* header */ stack(s("sbd*4"))',
    ];

    for (const code of rejected) {
      const result = parseStrudelLayers(code);
      expect(result.ok, `expected rejection for: ${code}`).toBe(false);
      expect(result.empty).toBe(false);
      expect(result.layers).toEqual([]);
    }
  });
});

describe('setStrudelLayerGain', () => {
  it('inserts .gain(0.40) on a layer without gain and leaves other layers untouched', () => {
    const code = 'stack(s("sbd*4"), note("c3").s("sawtooth"))';
    expect(setStrudelLayerGain(code, 1, 0.4)).toBe(
      'stack(s("sbd*4"), note("c3").s("sawtooth").gain(0.40))',
    );
  });

  it('replaces an existing literal .gain(n) in place without adding a second .gain', () => {
    const code = 'stack(s("sbd*4").gain(0.8), note("c3").s("sawtooth").gain(0.2).lpf(900))';
    expect(setStrudelLayerGain(code, 1, 0.4)).toBe(
      'stack(s("sbd*4").gain(0.8), note("c3").s("sawtooth").gain(0.40).lpf(900))',
    );
  });

  it('inserts before trailing line comments on multiline layers', () => {
    const code = [
      'setcps(0.5)',
      'stack(',
      '  s("sbd*4"), // kick',
      '  note("c3").s("sawtooth") // lead',
      ')',
    ].join('\n');

    expect(setStrudelLayerGain(code, 1, 0.75)).toBe([
      'setcps(0.5)',
      'stack(',
      '  s("sbd*4"), // kick',
      '  note("c3").s("sawtooth").gain(0.75) // lead',
      ')',
    ].join('\n'));
  });

  it('clamps gains to [0, 1.5] and formats to two decimals', () => {
    const code = 'stack(s("sbd*4").gain(0.5))';
    expect(setStrudelLayerGain(code, 0, -1)).toBe(`stack(s("sbd*4").gain(${LAYER_GAIN_MIN.toFixed(2)}))`);
    expect(setStrudelLayerGain(code, 0, 5)).toBe(`stack(s("sbd*4").gain(${LAYER_GAIN_MAX.toFixed(2)}))`);
    expect(setStrudelLayerGain(code, 0, DEFAULT_LAYER_GAIN)).toBe('stack(s("sbd*4").gain(1.00))');
  });

  it('leaves source unchanged for invalid songs, out-of-range indices, or non-finite gains', () => {
    const nonSimple = 'stack(s("sbd*4").gain("0.2 0.8"))';
    expect(setStrudelLayerGain(nonSimple, 0, 0.4)).toBe(nonSimple);

    const simple = 'stack(s("sbd*4"))';
    expect(setStrudelLayerGain(simple, 3, 0.4)).toBe(simple);
    expect(setStrudelLayerGain(simple, -1, 0.4)).toBe(simple);
    expect(setStrudelLayerGain(simple, 0, Number.NaN)).toBe(simple);
  });
});
