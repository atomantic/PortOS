import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { close, ensureSchema, query } from '../lib/db.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import * as catalogDB from '../services/catalog/catalogDB.js';
import catalogRoutes from './catalog.js';
import tribeRoutes from './tribe.js';

vi.mock('../services/catalog/catalogDB.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getIngredient: vi.fn(actual.getIngredient) };
});

const app = express();
app.use(express.json());
app.use('/api/catalog', catalogRoutes);
app.use('/api/tribe', tribeRoutes);
app.use(errorMiddleware);

beforeAll(async () => {
  await ensureSchema();
});
afterAll(close);

it('returns a safe conflict for a duplicate person ID and preserves the original row', async () => {
  const id = randomUUID();
  try {
    const created = await request(app).post('/api/tribe/people').send({ id, name: 'Original', lastContact: '2024-02-29' });
    expect(created.status).toBe(201);
    expect(created.body.lastContact).toBe('2024-02-29');

    const duplicate = await request(app).post('/api/tribe/people').send({ id, name: 'Duplicate' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({
      code: 'CONFLICT',
      error: 'A record with that identifier already exists.',
      timestamp: expect.any(Number),
    });
    const original = await query('SELECT name FROM tribe_people WHERE id = $1', [id]);
    expect(original.rows[0].name).toBe('Original');
  } finally {
    await query('DELETE FROM tribe_people WHERE id = $1', [id]);
  }
});

it('returns a safe conflict when a catalog ingredient is deleted between lookup and link insertion', async () => {
  const ingredient = await catalogDB.createIngredient({ type: 'object', name: 'Example' });
  const lookup = vi.mocked(catalogDB.getIngredient);
  const readIngredient = lookup.getMockImplementation();
  try {
    lookup.mockImplementationOnce(async (id) => {
      const record = await readIngredient(id);
      if (id === ingredient.id) await catalogDB.deleteIngredient(id, { hard: true });
      return record;
    });
    const response = await request(app).post('/api/catalog/ingredients/' + ingredient.id + '/link')
      .send({ refKind: 'music-video', refId: 'example', role: 'reference' });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'REFERENCE_NOT_FOUND',
      error: 'A referenced record does not exist.',
      timestamp: expect.any(Number),
    });
  } finally {
    lookup.mockReset();
    await catalogDB.deleteIngredient(ingredient.id, { hard: true });
  }
});
