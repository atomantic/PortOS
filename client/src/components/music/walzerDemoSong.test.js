import { describe, expect, it } from 'vitest';
import { compileProgram, evaluate } from 'walzerjs';
import { validateWalzerScore } from './walzerScore';
import { WALZER_DEMO_SONG, WALZER_DEMO_TITLE } from './walzerDemoSong';

describe('shipped Walzer demo song', () => {
  it('compiles with the pinned walzerjs and passes the permissive score validator', () => {
    const program = evaluate(WALZER_DEMO_SONG);
    const compiled = compileProgram(program);
    expect(compiled.warnings || []).toEqual([]);
    const result = validateWalzerScore({ ...compiled, programSamples: program.samples || [] }, WALZER_DEMO_SONG);
    expect(result.ok).toBe(true);
    expect(result.score.title).toBe(WALZER_DEMO_TITLE);
    expect(result.score.cycles).toBe(16);
    expect(result.score.tracks.map((t) => t.name)).toEqual(['bass', 'pah', 'melody', 'tick', 'harp', 'pad']);
  });
});
