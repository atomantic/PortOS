import { expect, it } from 'vitest';
import { checkRevision, composerGuidance } from './composer';

const original = {
  barSeconds: 2, bpm: 120, bars: 4, tracks: ['lead', 'bass'].map((name) => ({
    name, layers: [{ notes: [{ t: 0, n: 60, d: 1 }, { t: 2, n: 62, d: 1 }], bus: {} }],
  })),
};

it('checks compiled locks, targeted changes and notes crossing selection edges', () => {
  const candidate = structuredClone(original);
  const scope = { locked: [], target: 'lead', range: [1, 2] };
  candidate.tracks[0].layers[0].notes[1].n = 66;
  expect(checkRevision(original, candidate, scope)).toBe('');
  expect(checkRevision(original, candidate, { locked: ['lead'] })).toMatch(/locked lane: lead/);
  candidate.tracks[1].layers[0].bus.room = 0.4;
  expect(checkRevision(original, candidate, scope)).toMatch(/locked lane: bass/);
  candidate.tracks[0].layers[0].notes[1].d = 3;
  expect(checkRevision(original, candidate, scope)).toMatch(/outside/);
});

it('exposes direction, zero values and the zero-based range in the preview input', () => {
  const text = composerGuidance({ pass: 'Motif', values: { Density: 0 }, locked: ['bass'], range: [2, 5] });
  expect(text).toMatch(/inversion/);
  expect(text).toContain('Density: 0/100');
  expect(text).toContain('during("2-5")');
  expect(text).toContain('"bass"');
});
