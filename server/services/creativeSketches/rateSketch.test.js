// The reactions and decisions of the store against a stand-in for its one table, so a failed copy is covered without PostgreSQL.
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: new Map(), annotate: vi.fn(), feedback: vi.fn(async () => ({})), clear: vi.fn(async () => {}), mind: vi.fn() }));
vi.mock('../../lib/db.js', () => ({
  query: async (sql, [key]) => ({ rows: [...h.rows.values()].filter((row) => (sql.includes('WHERE media_key') ? row.media_key : row.id) === key).map((row) => ({ ...row })) }),
  withTransaction: async (work) => work({
    query: async (sql, [id, rating, note, at]) => {
      const row = h.rows.get(id);
      if (row && sql.includes('SET status')) row.status = rating; // The second parameter of a decision is the status.
      else if (row && sql.startsWith('UPDATE')) Object.assign(row, { rating, note, rated_at: at ? new Date(at) : new Date() });
      return { rows: row ? [{ ...row }] : [] };
    },
  }),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'fixture-instance', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../mediaAnnotations.js', () => ({ setAnnotation: h.annotate }));
vi.mock('../creativeCommissions/store.js', () => ({ submitCommissionFeedback: h.feedback, clearCommissionFeedback: h.clear, ERR_NOT_FOUND: 'NOT_FOUND' }));
vi.mock('../persistent/persistentMindContext.js', () => ({ appendPersistentMindAnnotation: h.mind }));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));

const { decideSketch, rateSketch, takeMediaRating } = await import('./store.js');
afterEach(() => { vi.restoreAllMocks(); });

const sketch = (id, fields) => h.rows.set(id, { id, title: 'Low tide', rating: null, note: null, ...fields });

it('answers with the stored reaction when a copy fails, still makes the other copies, and logs which one failed', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  sketch('own', { source: 'mind', media_key: 'video:v1' });
  h.annotate.mockResolvedValueOnce({});
  h.mind.mockResolvedValueOnce({ error: 'The Mind is busy' });
  expect(await rateSketch('own', { rating: 'good' })).toMatchObject({ id: 'own', rating: 'good' });
  expect(h.annotate).toHaveBeenCalledWith('video:v1', { rating: 'good' }, { quiet: true });
  expect(logged).toHaveBeenLastCalledWith(expect.stringMatching(/the Mind: The Mind is busy/));

  sketch('made', { source: 'commission', source_id: 'commission-1', run_id: 'run-1', media_key: 'image:a.png' });
  h.annotate.mockRejectedValueOnce(new Error('disk full'));
  h.feedback.mockResolvedValueOnce({});
  expect(await rateSketch('made', { rating: 'bad' })).toMatchObject({ rating: 'bad' });
  expect(h.feedback).toHaveBeenCalledWith('commission-1', expect.objectContaining({ sketchId: 'made', rating: 'down' }));
  expect(logged).toHaveBeenLastCalledWith(expect.stringMatching(/its media item: disk full/));

  await expect(rateSketch('gone', { rating: 'good' })).rejects.toMatchObject({ status: 404 });
});

it('gives a rating of the media item, as from another machine, to the commission that made it, and the last word wins', async () => {
  sketch('shared', { source: 'commission', source_id: 'commission-1', run_id: 'run-1', media_key: 'image:s.png' });
  h.annotate.mockClear();
  const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const rate = (rating, minute, { before = null, note = '' } = {}) => takeMediaRating({ key: 'image:s.png', rating, note, before, at: at(minute) });

  await rate('good', 10, { note: 'The wet light.' });
  expect(h.feedback).toHaveBeenLastCalledWith('commission-1', expect.objectContaining({ sketchId: 'shared', rating: 'up', note: 'The wet light.' }));
  expect(h.rows.get('shared')).toMatchObject({ rating: 'good', note: 'The wet light.', rated_at: new Date(at(10)) });
  expect(h.annotate).not.toHaveBeenCalled(); // The media item has it already.

  await rate('bad', 5);
  expect(h.rows.get('shared').rating).toBe('good');
  await rate(null, 20, { before: 'bad' });
  expect(h.rows.get('shared').rating).toBe('good');
  await rate(null, 30, { before: 'good' });
  expect(h.rows.get('shared').rating).toBeNull();
  expect(h.clear).toHaveBeenCalledWith('commission-1', 'shared');
});

it('restores a parked sketch that failed to `failed`, and refuses one that was never made', async () => {
  sketch('failed', { status: 'parked', failure_reason: 'The renderer was off.' });
  expect(await decideSketch('failed', { action: 'restore' })).toMatchObject({ status: 'failed' });
  sketch('made', { status: 'parked', media_key: 'image:a.png' });
  expect(await decideSketch('made', { action: 'restore' })).toMatchObject({ status: 'ready' });
  sketch('waiting', { status: 'parked' });
  await expect(decideSketch('waiting', { action: 'restore' })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
});
