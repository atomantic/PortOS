// @vitest-environment node
import { describe, expect, it } from 'vitest';
import languageSource from '../../../../server/lib/songSynth/songSynthLanguage.js?raw';
import { SYNTH_FRAME_CSP, SYNTH_FRAME_SOURCE, buildSynthFrameDoc, moduleSourceAsScript } from './synthFrame';

describe('synth compile frame', () => {
  it('blocks the network and carries only an inline script', () => {
    const doc = buildSynthFrameDoc();
    expect(SYNTH_FRAME_CSP).toContain("default-src 'none'");
    expect(SYNTH_FRAME_CSP).toContain("connect-src 'none'");
    expect(doc).toContain(`content="${SYNTH_FRAME_CSP}"`);
    expect(doc).not.toMatch(/<script[^>]*\ssrc=/);
    expect(doc).toContain(JSON.stringify(SYNTH_FRAME_SOURCE));
  });

  it('inlines the compiler as a classic script that compiles a song', () => {
    const script = moduleSourceAsScript(languageSource);
    expect(script).not.toMatch(/^\s*(?:export|import)\s/m);
    const compileSongSynth = new Function(`${script}\nreturn compileSongSynth;`)();
    const score = compileSongSynth('const kick = sound("kick*4");\nexport default song({ bpm: 120, bars: 1 }, { kick });');
    expect(score.tracks[0].layers[0].notes).toHaveLength(4);
  });
});
