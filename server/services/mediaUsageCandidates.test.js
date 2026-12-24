import { describe, expect, it } from 'vitest';
import { spareCatalogRows } from './mediaUsageCandidates.js';

const row = (media_key, day, extra = {}) => ({ id: 'chr-1', media_key, kind: 'reference', role: 'sheet:turnaround', library: {}, created_at: `2026-01-0${day}T00:00:00Z`, ...extra });
const spares = (rows) => Object.fromEntries([...spareCatalogRows(rows)].map(([held, state]) => [held.media_key, state]));

describe('spareCatalogRows', () => {
  it('replaces older sheets of one kind with the newest, except guides and sheets rated good', () => {
    expect(spares([
      row('old.png', 1), row('new.png', 4),
      row('guide.png', 2, { library: { guide: true } }),
      row('liked.png', 3, { library: { review: { status: 'good' } } }),
    ])).toEqual({ 'old.png': { by: 'new.png', state: 'replaced' } });
  });

  it('keeps the last usable sheet when a newer one is rated bad', () => {
    expect(spares([row('good-enough.png', 1), row('bad.png', 2, { library: { review: { status: 'bad' } } })]))
      .toEqual({ 'bad.png': { by: 'good-enough.png', state: 'replaced' } });
  });

  it('does not mix records, sheet kinds, compared characters or looks', () => {
    expect(spares([
      row('a.png', 1), row('b.png', 2, { id: 'chr-2' }), row('c.png', 3, { role: 'sheet:face' }),
      row('d.png', 4, { library: { comparedWith: 'chr-9' } }), row('e.png', 5, { role: 'look:coat' }),
    ])).toEqual({});
  });

  it('leaves plates, references and portraits alone unless one is rated bad', () => {
    const bad = { library: { review: { status: 'bad' } } };
    expect(spares([
      row('plate-1.png', 1, { role: 'plate' }), row('plate-2.png', 2, { role: 'plate' }),
      row('ref-bad.png', 3, { role: null, ...bad }), row('portrait.png', 4, { kind: 'portrait', role: null, ...bad }),
      row('angle-1.png', 5, { role: 'plate', library: { angle: 'north' } }), row('angle-2.png', 6, { role: 'plate', library: { angle: 'north' } }),
    ])).toEqual({ 'ref-bad.png': { by: null, state: 'rejected' }, 'angle-1.png': { by: 'angle-2.png', state: 'replaced' } });
  });
});
