// @vitest-environment node
import { expect, it } from 'vitest';
import { checkRevision, composerGuidance, isolateLane } from './composer';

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

it('keeps an independent declaration only, with its neighbors and original song settings intact', () => {
  const source = 'const lead = note("a4");\n// Bass\nconst bass = note("a1");\nexport default song({bpm:120,bars:2}, {lead,bass});';
  const changed = source.replace('a4', 'g4').replace('a1', 'g1').replace('120', '130');
  expect(isolateLane(source, changed, 'lead')).toBe(source.replace('a4', 'g4'));
  expect(isolateLane(source, changed, 'unknown')).toBeNull();
  expect(isolateLane(source, changed.replace('g4");', 'g4"); previous();'), 'lead')).toBeNull();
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
  expect(checkRevision(before, after, scope)).toMatch(/locked/);
  expect(checkRevision(before, after, { locked: [], range: [1, 2] })).toMatch(/outside/);
});
