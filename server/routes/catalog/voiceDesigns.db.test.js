import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from '../../lib/http/index.js';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { hostControlRouteGate } from '../../services/authGate.js';
import routes from './voiceDesigns.js';

const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const runDb = requireDbOrSkip('catalog/voiceDesigns.db.test', health.connected, health.error || 'Test database unavailable');
const ids = [];
beforeAll(async () => {
  if (runDb) await ensureSchema();
});
afterAll(async () => {
  if (runDb && ids.length) {
    await query('DELETE FROM catalog_voice_designs WHERE id = ANY($1::uuid[])', [ids]);
    await query("DELETE FROM record_audit WHERE table_name = 'catalog_voice_designs' AND record_id = ANY($1::text[])", [ids]);
  }
  await close();
});

const base = '/api/catalog/voice-designs';
const app = express();
app.use((req, _res, next) => {
  req.portosAuthContext = { enabled: true, authenticated: true, method: 'session' };
  next();
});
app.use(hostControlRouteGate, express.json());
app.use(base, routes);
app.use(errorMiddleware);
const send = (method, suffix = '') => request(app)[method](base + suffix);

describe.runIf(runDb)('voice design database contract', () => {
  it('validates, saves, searches, changes and deletes a library design', async () => {
    const search = randomUUID();
    const label = 'Lantern';
    const description = `A smoky alto (${search})`;
    expect((await send('post').send({ label, description: ' ' })).status).toBe(400);
    const created = await send('post').send({ label: ` ${label} `, description, brief: 'A warm narrator' });
    expect(created.status).toBe(201);
    const { id, createdAt, revision } = created.body;
    ids.push(id);
    expect(created.body).toMatchObject({ label, description, brief: 'A warm narrator', revision: 1 });
    expect((await send('get', `?q=${search.toUpperCase()}`)).body).toEqual({ items: [created.body], total: 1, nextCursor: null });
    expect((await send('get', `?q=${search}&offset=1`)).body).toEqual({ items: [], total: 1, nextCursor: null });
    const update = { label, description: 'A close, hushed alto', revision };
    const updated = await send('put', `/${id}`).send(update);
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ id, createdAt, description: update.description, brief: '', revision: 2 });
    const stale = await send('put', `/${id}`).send({ ...update, description: 'Stale draft' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VOICE_DESIGN_CONFLICT');
    expect((await send('get', `/${id}`)).body).toEqual(updated.body);
    expect((await send('get', `?q=${search}`)).body.total).toBe(0);
    expect((await send('delete', `/${id}`)).status).toBe(200);
    expect((await send('get', `/${id}`)).status).toBe(404);
    const { rows } = await query(
      "SELECT action, row_snapshot FROM record_audit WHERE table_name = 'catalog_voice_designs' AND record_id = $1", [id],
    );
    expect(rows).toMatchObject([{ action: 'hard_delete', row_snapshot: { data: updated.body } }]);
  });
});
