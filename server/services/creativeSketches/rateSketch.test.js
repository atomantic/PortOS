// The reactions and decisions of the store against a stand-in for its one table, so a failed copy is covered without PostgreSQL.
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: new Map(), annotate: vi.fn(), feedback: vi.fn(), mind: vi.fn() }));
vi.mock('../../lib/db.js', () => ({
  query: vi.fn(),
  withTransaction: async (work) => work({
    query: async (sql, [id, rating, note]) => {
      const row = h.rows.get(id);
      if (row && sql.includes('SET status')) row.status = rating; // The second parameter of a decision is the status.
      else if (row && sql.startsWith('UPDATE')) Object.assign(row, { rating, note, rated_at: new Date() });
      return { rows: row ? [{ ...row }] : [] };
    },
  }),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'fixture-instance', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../mediaAnnotations.js', () => ({ setAnnotation: h.annotate }));
vi.mock('../creativeCommissions/store.js', () => ({ submitCommissionFeedback: h.feedback, clearCommissionFeedback: vi.fn(), ERR_NOT_FOUND: 'NOT_FOUND' }));
vi.mock('../persistent/persistentMindContext.js', () => ({ appendPersistentMindAnnotation: h.mind }));
vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));

const { decideSketch, rateSketch } = await import('./store.js');
afterEach(() => { vi.restoreAllMocks(); });

const sketch = (id, fields) => h.rows.set(id, { id, title: 'Low tide', rating: null, note: null, ...fields });

it('answers with the stored reaction when a copy fails, still makes the other copies, and logs which one failed', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  sketch('own', { source: 'mind', media_key: 'video:v1' });
  h.annotate.mockResolvedValueOnce({});
  h.mind.mockResolvedValueOnce({ error: 'The Mind is busy' });
  expect(await rateSketch('own', { rating: 'good' })).toMatchObject({ id: 'own', rating: 'good' });
  expect(h.annotate).toHaveBeenCalledWith('video:v1', { rating: 'good' });
  expect(logged).toHaveBeenLastCalledWith(expect.stringMatching(/the Mind: The Mind is busy/));

  sketch('made', { source: 'commission', source_id: 'commission-1', run_id: 'run-1', media_key: 'image:a.png' });
  h.annotate.mockRejectedValueOnce(new Error('disk full'));
  h.feedback.mockResolvedValueOnce({});
  expect(await rateSketch('made', { rating: 'bad' })).toMatchObject({ rating: 'bad' });
  expect(h.feedback).toHaveBeenCalledWith('commission-1', expect.objectContaining({ sketchId: 'made', rating: 'down' }));
  expect(logged).toHaveBeenLastCalledWith(expect.stringMatching(/its media item: disk full/));

  await expect(rateSketch('gone', { rating: 'good' })).rejects.toMatchObject({ status: 404 });
});

it('restores a parked sketch that failed to `failed`, and refuses one that was never made', async () => {
  sketch('failed', { status: 'parked', failure_reason: 'The renderer was off.' });
  expect(await decideSketch('failed', { action: 'restore' })).toMatchObject({ status: 'failed' });
  sketch('made', { status: 'parked', media_key: 'image:a.png' });
  expect(await decideSketch('made', { action: 'restore' })).toMatchObject({ status: 'ready' });
  sketch('waiting', { status: 'parked' });
  await expect(decideSketch('waiting', { action: 'restore' })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
});
