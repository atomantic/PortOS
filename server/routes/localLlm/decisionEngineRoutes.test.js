import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js';
import decisionEngineRoutes from './decisionEngineRoutes.js';

// asyncHandler emits to errorEvents on every route failure; swallow it so the
// expected 4xx/5xx cases do not trip an unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/settings.js', () => ({
  readSettingsStrict: vi.fn(),
  updateSettingsWith: vi.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/local-llm', decisionEngineRoutes);
app.use(errorMiddleware);
const route = '/api/local-llm/decision-classifiers/engine';
const choices = ['auto', 'jev', 'laya-mlx'];

beforeEach(() => {
  vi.clearAllMocks();
  readSettingsStrict.mockResolvedValue({ corrupt: false, settings: {} });
});

describe('GET /api/local-llm/decision-classifiers/engine', () => {
  it('reports auto on an install that never set the pin', async () => {
    const res = await request(app).get(route);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine: 'auto', choices });
  });

  it('reports the stored pin, and auto for a stored value that is not an engine', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'laya-mlx' } } });
    expect((await request(app).get(route)).body).toEqual({ engine: 'laya-mlx', choices });
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'gpt' } } });
    expect((await request(app).get(route)).body).toEqual({ engine: 'auto', choices });
  });

  it('refuses to present unreadable settings as the default', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: true, settings: {} });
    const res = await request(app).get(route);
    expect(res.status).toBe(503);
    expect(res.body.engine).toBeUndefined();
  });
});

describe('PUT /api/local-llm/decision-classifiers/engine', () => {
  it.each(choices)('stores %s through the serialized settings writer, keeping the rest of the settings', async (engine) => {
    const current = { theme: 'dark', decisionClassifiers: { engine: 'jev', kept: true } };
    updateSettingsWith.mockImplementationOnce(async (updater) => updater(current));
    const res = await request(app).put(route).send({ engine });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine, choices });
    const [updater, options] = updateSettingsWith.mock.calls[0];
    expect(options).toEqual({ actor: 'user' });
    expect(updater(current)).toEqual({ theme: 'dark', decisionClassifiers: { engine, kept: true } });
    // A first write has no slice to spread.
    expect(updater({})).toEqual({ decisionClassifiers: { engine } });
  });

  it.each([
    ['an engine nobody ships', { engine: 'gpt' }],
    ['a missing engine', {}],
    ['an extra field', { engine: 'jev', minMargin: 0 }],
  ])('rejects %s without writing', async (_label, body) => {
    const res = await request(app).put(route).send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });
});
