import { describe, expect, it } from 'vitest';
import { resolveTakeRepairPin, takeRepairCheckTimes, takeRepairNeighbors, takeRepairRequestDiff } from './takeRepairPin.js';

describe('takeRepairRequestDiff', () => {
  it('flags reordered inputs and changed roles without calling them added or removed', () => {
    const diff = takeRepairRequestDiff(
      { references: [{ id: 'a.png', role: 'character' }, { id: 'b.png', role: 'set' }] },
      { references: [{ id: 'b.png', role: 'prop' }, { id: 'a.png', role: 'character' }] },
    );
    expect(diff.references).toEqual({ status: 'changed', added: [], removed: [], roleChanged: [{ id: 'b.png', from: 'set', to: 'prop' }], reordered: true });
  });

  it('flags a lost repeated occurrence of protected wording and leaves unrecorded fields unknown', () => {
    const diff = takeRepairRequestDiff(
      { prompt: 'She laughs. Later she laughs again.', settings: { seconds: 5 } },
      { prompt: 'She laughs. Later she smiles.', model: 'example-model', settings: { seconds: 6 } },
      ['she laughs', 'steam'],
    );
    expect(diff.protectedWording).toEqual([
      { phrase: 'she laughs', status: 'reduced', before: 2, after: 1 },
      { phrase: 'steam', status: 'absent', before: 0, after: 0 },
    ]);
    expect(diff.flagged).toBe(1);
    expect(diff.fields.find((field) => field.key === 'model')).toMatchObject({ status: 'unknown', before: null, after: 'example-model' });
    expect(diff.settings).toEqual([{ key: 'seconds', label: 'seconds', status: 'changed', before: 5, after: 6 }]);
  });
});

describe('take repair helpers', () => {
  it('checks the trim edges and middle, and marks points a take never reaches', () => {
    const pin = { media: { kind: 'clip' }, range: null };
    expect(takeRepairCheckTimes(pin, { baselineSec: null })).toEqual([]);
    expect(takeRepairCheckTimes(pin, { baselineSec: 2, candidateSec: 1 }).map(({ id, inBaseline, inCandidate }) => [id, inBaseline, inCandidate]))
      .toEqual([['in', true, true], ['middle', true, false], ['out', true, false]]);
    expect(takeRepairCheckTimes({ media: { kind: 'still' } }, { baselineSec: 2 })).toEqual([]);
  });

  it('answers null neighbors at a boundary and never substitutes a missing pinned take', () => {
    const shots = [{ sceneId: 'a' }, { sceneId: 'b' }];
    expect(takeRepairNeighbors(shots, 'a')).toEqual({ previous: null, next: shots[1] });
    expect(takeRepairNeighbors(shots, 'b')).toEqual({ previous: shots[0], next: null });
    expect(resolveTakeRepairPin({ media: { id: 'gone.mp4' } }, [{ id: 'new.mp4' }])).toEqual({ status: 'missing', take: null });
    expect(resolveTakeRepairPin(null, [{ id: 'new.mp4' }])).toEqual({ status: 'none', take: null });
  });
});
