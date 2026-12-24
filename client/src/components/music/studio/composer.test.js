// @vitest-environment node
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
  expect(checkRevision(original, candidate, { locked: ['lead'] })).toMatch(/kept track: lead/);
  candidate.tracks[1].layers[0].bus.room = 0.4;
  expect(checkRevision(original, candidate, scope)).toMatch(/kept track: bass/);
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

it('protects the group, modulation and sample identity without comparing decoded PCM', () => {
  const before = structuredClone(original);
  before.tracks[0].layers[0].sample = { id: 'a'.repeat(64) };
  const after = structuredClone(before);
  before.tracks[0].layers[0].pcm = new Float32Array(4);
  const scope = { locked: ['lead'] };
  expect(checkRevision(before, after, scope)).toBe('');
  after.groups = [{ volume: 0 }];
  expect(checkRevision(before, after, scope)).toMatch(/groups/);
  delete after.groups;
  after.tracks[0].layers[0].sample.id = 'b'.repeat(64);
  expect(checkRevision(before, after, scope)).toMatch(/kept track/);
  expect(checkRevision(before, after, { locked: [], range: [1, 2] })).toMatch(/outside/);
});
