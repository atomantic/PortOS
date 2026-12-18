import { expect, it, vi } from 'vitest';
import express from '../http/index.js';
import { request } from '../testHelper.js';
import { errorMiddleware } from '../errorHandler.js';

const fixture = vi.hoisted(() => ({ mode: 'full' }));
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => {
    if (fixture.mode === 'full') return { bavail: 0, bsize: 4096 };
    if (fixture.mode === 'quota') throw Object.assign(new Error('fictional quota'), { code: 'EDQUOT' });
    return actual.statfs(...args);
  } };
});
const { bundleUpload } = await import('./bundleUpload.js');
const app = express();
app.post('/bundle', bundleUpload, (_req, res) => res.sendStatus(204));
app.use(errorMiddleware);

it('refuses bundle upload before staging when temporary space is exhausted', async () => {
  for (const mode of ['full', 'quota']) {
    fixture.mode = mode;
    const response = await request(app).post('/bundle').set('content-type', 'multipart/form-data; boundary=fixture').send('--fixture--\r\n');
    expect(response.status).toBe(507);
    expect(response.body.code).toBe('BUNDLE_NO_SPACE');
  }
});
