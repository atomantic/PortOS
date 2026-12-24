// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  parseTempo, clampTempo, stripTempId, localId, buildRoundPatch, TEMPO_MIN, TEMPO_MAX,
} from './roundDraft.js';

describe('roundDraft tempo', () => {
  it('parseTempo returns null for empty or non-numeric input', () => {
    expect(parseTempo('')).toBeNull();
    expect(parseTempo(null)).toBeNull();
    expect(parseTempo('abc')).toBeNull();
  });

  it('clampTempo floors to the band without touching a mid-keystroke parse', () => {
    expect(parseTempo('6')).toBe(6);
    expect(clampTempo(6)).toBe(TEMPO_MIN);
    expect(clampTempo(400)).toBe(TEMPO_MAX);
    expect(clampTempo(null)).toBeNull();
  });
});

describe('roundDraft ids', () => {
  it('stripTempId blanks a -new-N id and keeps a stable one', () => {
    expect(stripTempId({ id: 'sec-new-0', title: 'Verse' })).toEqual({ id: '', title: 'Verse' });
    expect(stripTempId({ id: 'lead' })).toEqual({ id: 'lead' });
  });

  it('buildRoundPatch sends only changed fields, with temp section ids blanked and take-to-layer links kept', () => {
    const saved = { title: 'Song', notes: 'Old notes', layers: [], recordings: [], sections: [] };
    const layer = { id: 'layer-1', label: 'Alto' };
    const patch = buildRoundPatch({
      ...saved, layers: [layer], sections: [{ id: localId('sec') }], recordings: [{ id: 'rec-1', layerId: 'layer-1' }],
    }, saved);
    expect(patch).toEqual({ layers: [layer], sections: [{ id: '' }], recordings: [{ id: 'rec-1', layerId: 'layer-1' }] });
  });
});
