import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { compileProgram, evaluate } from 'walzerjs';
import { WALZER_BUNDLED_SAMPLES, WALZER_PERMISSIVE_SOUND_NAMES, WALZER_VERSION } from '../../../../server/lib/walzerSampleCatalog.js';
import { offsetToLine, validateWalzerScore } from './walzerScore';

const compileSong = (source) => {
  const program = evaluate(source);
  const compiled = compileProgram(program);
  return { ...compiled, programSamples: program.samples || [] };
};

describe('validateWalzerScore', () => {
  it('accepts a valid song with bundled drums, bass, and chords', () => {
    const source = `
const kick = sound("bd*4");
const bass = note("c2 ~ g1 ~").sound("bass").gain(0.2).duck(0.4);
const keys = chord("<Cm7 Abmaj7>").voicing().sound("keys").gain(0.06);
export default song({ title: "Eight bars", bpm: 104, bars: 2 }, { kick, bass, keys });
`;
    const result = validateWalzerScore(compileSong(source), source);
    expect(result.ok).toBe(true);
    expect(result.score.tracks.map((t) => t.name)).toEqual(['kick', 'bass', 'keys']);
    expect(result.requiredFiles).toEqual(['uzu-bd-0.flac']);
  });

  it('rejects remote sample URLs via samples(...) and reports the line number', () => {
    const source = [
      '// comment',
      'samples("https://example.com/strudel.json");',
      'const kick = sound("bd*4");',
      'export default song({ bpm: 120, bars: 1 }, { kick });',
    ].join('\n');
    const result = validateWalzerScore(compileSong(source), source);
    expect(result.ok).toBe(false);
    expect(result.line).toBe(2);
    expect(result.error).toMatch(/Line 2:/);
    expect(result.error).toMatch(/samples\(\)/i);
  });

  it('rejects direct sample URL maps via samples({ ... })', () => {
    const source = [
      'samples({ custom: "https://example.com/kick.wav" });',
      'const kick = sound("custom*4");',
      'export default song({ bpm: 120, bars: 1 }, { kick });',
    ].join('\n');
    const result = validateWalzerScore(compileSong(source), source);
    expect(result.ok).toBe(false);
    expect(result.line).toBe(1);
    expect(result.error).toMatch(/External sample URLs/i);
  });

  it('rejects Dirt-Samples both via samples() and implicit sound names', () => {
    const explicitSource = [
      'samples("github:tidalcycles/dirt-samples");',
      'const arp = sound("arpy*4");',
      'export default song({ bpm: 120, bars: 1 }, { arp });',
    ].join('\n');
    const explicit = validateWalzerScore(compileSong(explicitSource), explicitSource);
    expect(explicit.ok).toBe(false);
    expect(explicit.error).toMatch(/Dirt-Samples/i);

    const implicitSource = [
      'const kick = sound("bd*4");',
      'const arp = sound("arpy*4");',
      'export default song({ bpm: 120, bars: 1 }, { kick, arp });',
    ].join('\n');
    const implicit = validateWalzerScore(compileSong(implicitSource), implicitSource);
    expect(implicit.ok).toBe(false);
    expect(implicit.line).toBe(2);
    expect(implicit.error).toMatch(/arpy/);
    expect(implicit.error).toMatch(/Dirt-Samples/i);
  });

  it('rejects the drum-machine pack', () => {
    const source = [
      'const kick = sound("bd*4").bank("RolandTR808");',
      'export default song({ bpm: 120, bars: 1 }, { kick });',
    ].join('\n');
    const result = validateWalzerScore(compileSong(source), source);
    expect(result.ok).toBe(false);
    expect(result.line).toBe(1);
    expect(result.error).toMatch(/RolandTR808/);
  });

  it('rejects unknown sounds outside the permissive catalog', () => {
    const source = [
      'const kick = sound("bd*4");',
      'const mystery = sound("unlicensed_mystery_sound*4");',
      'export default song({ bpm: 120, bars: 1 }, { kick, mystery });',
    ].join('\n');
    const result = validateWalzerScore(compileSong(source), source);
    expect(result.ok).toBe(false);
    expect(result.line).toBe(2);
    expect(result.error).toContain('unlicensed_mystery_sound');
  });

  it('rejects tampered non-bundled or non-permissive source entries without throwing', () => {
    const source = 'const kick = sound("bd*4");\nexport default song({ bpm: 120, bars: 1 }, { kick });';
    const compiled = compileSong(source);
    const remoteSource = {
      ...compiled,
      sources: {
        'uzu/bd/0': { url: 'https://evil.example/bd.flac', format: 'flac', license: 'CC0-1.0', bundled: true },
      },
    };
    expect(validateWalzerScore(remoteSource, source)).toMatchObject({ ok: false });

    const badLicense = {
      ...compiled,
      sources: {
        'uzu/bd/0': { url: 'audio/uzu-bd-0.flac', format: 'flac', license: 'GPL-3.0', bundled: true },
      },
    };
    expect(validateWalzerScore(badLicense, source)).toMatchObject({ ok: false });

    expect(validateWalzerScore(null, source)).toMatchObject({ ok: false });
  });

  it('keeps server/lib/walzerSampleCatalog.js in sync with the pinned walzerjs package', () => {
    const pkgPath = resolve(import.meta.dirname, '../../../../client/node_modules/walzerjs/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    expect(WALZER_VERSION).toBe(pkg.version);
    expect(WALZER_BUNDLED_SAMPLES.length).toBe(174);
  });

  it('accepts every documented permissive sound and nothing that needs samples()', () => {
    for (const name of WALZER_PERMISSIVE_SOUND_NAMES) {
      const source = `const part = sound("${name}");\nexport default song({ bpm: 120, bars: 1 }, { part });\n`;
      const program = evaluate(source);
      const result = validateWalzerScore({ ...compileProgram(program), programSamples: program.samples || [] }, source);
      expect(result.ok, name).toBe(true);
    }
  });

  it('converts character offsets to 1-based line numbers', () => {
    expect(offsetToLine('a\nb\nc', 0)).toBe(1);
    expect(offsetToLine('a\nb\nc', 2)).toBe(2);
    expect(offsetToLine('a\nb\nc', 4)).toBe(3);
    expect(offsetToLine('a', -1)).toBeNull();
  });
});
