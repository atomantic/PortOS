import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// The service is exercised by services/character.test.js; here we only care about the route
// contract — query/body validation, and that the parsed options reach the service.
vi.mock('../services/character.js', () => ({
  getCharacter: vi.fn(async (options) => ({ name: 'Gandalf', class: 'Wizard', level: 42, __options: options })),
  updateCharacterFields: vi.fn(async (patch) => ({ name: 'Gandalf', class: 'Wizard', ...patch })),
  saveCharacter: vi.fn(async (c) => c),
  createDefaultCharacter: vi.fn(() => ({ name: 'Adventurer' })),
  addXP: vi.fn(async () => ({})),
  takeDamage: vi.fn(async () => ({})),
  takeRest: vi.fn(async () => ({})),
  addEvent: vi.fn(async () => ({})),
  syncJiraXP: vi.fn(async () => ({})),
  syncTaskXP: vi.fn(async () => ({})),
}));

import characterRouter from './character.js';
import * as characterService from '../services/character.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/character', characterRouter);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/character', () => {
  it('includes skills and metrics by default', async () => {
    const res = await request(makeApp()).get('/api/character');
    expect(res.status).toBe(200);
    expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: true, withMetrics: true });
  });

  it('skips BOTH fan-outs for a legacy ?skills=0 caller that predates the metrics flag', async () => {
    // Back-compat: `?skills=0` has only ever meant "give me the cheap sheet". A caller that
    // predates #2676 (a browser on a stale bundle, an external script) has no way to ask for
    // `metrics=0`, so it must not silently start paying the new fan-out — the OpenWorld HUD
    // issues exactly this request every 15s.
    for (const value of ['0', 'false']) {
      vi.clearAllMocks();
      const res = await request(makeApp()).get(`/api/character?skills=${value}`);
      expect(res.status).toBe(200);
      expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: false, withMetrics: false });
    }
  });

  it('lets an explicit ?metrics= override the value inherited from ?skills=', async () => {
    // The inheritance is only a default — the two stay independently gateable.
    await request(makeApp()).get('/api/character?skills=0&metrics=1');
    expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: false, withMetrics: true });
  });

  it('skips the metrics fan-out for ?metrics=0 and ?metrics=false', async () => {
    for (const value of ['0', 'false']) {
      vi.clearAllMocks();
      const res = await request(makeApp()).get(`/api/character?metrics=${value}`);
      expect(res.status).toBe(200);
      expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: true, withMetrics: false });
    }
  });

  it('gates the two fan-outs independently', async () => {
    await request(makeApp()).get('/api/character?skills=0&metrics=0');
    expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: false, withMetrics: false });
  });

  it('keeps skills and metrics for an explicit opt-in', async () => {
    for (const value of ['1', 'true']) {
      vi.clearAllMocks();
      await request(makeApp()).get(`/api/character?skills=${value}&metrics=${value}`);
      expect(characterService.getCharacter).toHaveBeenCalledWith({ withSkills: true, withMetrics: true });
    }
  });

  it('rejects a nonsense skills or metrics value rather than silently including them', async () => {
    for (const query of ['skills=maybe', 'metrics=maybe']) {
      vi.clearAllMocks();
      const res = await request(makeApp()).get(`/api/character?${query}`);
      expect(res.status).toBe(400);
      expect(characterService.getCharacter).not.toHaveBeenCalled();
    }
  });
});

describe('PUT /api/character', () => {
  it('strips unknown keys so the generic patch loop is not a mass-assignment surface', async () => {
    await request(makeApp()).put('/api/character').send({ name: 'Radagast', xp: 999999, level: 99 });
    expect(characterService.updateCharacterFields).toHaveBeenCalledWith({ name: 'Radagast' });
  });

  it('accepts an empty name/class to clear it back to the placeholder (#2677)', async () => {
    // '' is the "unset" state the human-centered page renders as "Your name" / "Add a title",
    // so clearing must be an accepted update, not a 400 — the field is no longer `.min(1)`.
    const res = await request(makeApp()).put('/api/character').send({ name: '', class: '' });
    expect(res.status).toBe(200);
    expect(characterService.updateCharacterFields).toHaveBeenCalledWith({ name: '', class: '' });
  });

  it('still enforces the max length on name/class', async () => {
    const res = await request(makeApp()).put('/api/character').send({ name: 'x'.repeat(101) });
    expect(res.status).toBe(400);
    expect(characterService.updateCharacterFields).not.toHaveBeenCalled();
  });

  it('rejects an avatarPath outside the images directory', async () => {
    const res = await request(makeApp()).put('/api/character').send({ avatarPath: '../../etc/passwd' });
    expect(res.status).toBe(400);
    expect(characterService.updateCharacterFields).not.toHaveBeenCalled();
  });
});

describe('dice notation bounds on damage and event routes (#13088)', () => {
  it.each([
    ['/api/character/damage', (notation) => ({ diceNotation: notation }), 'takeDamage'],
    ['/api/character/event', (notation) => ({ description: 'Rolled', diceNotation: notation }), 'addEvent'],
  ])('%s accepts in-bounds notation and refuses out-of-bounds before the service runs', async (url, body, fn) => {
    for (const ok of ['1d8', '2d6+3', '100d1000']) {
      vi.clearAllMocks();
      const res = await request(makeApp()).post(url).send(body(ok));
      expect(res.status).toBe(200);
      expect(characterService[fn]).toHaveBeenCalledTimes(1);
    }
    for (const bad of ['101d6', '0d6', '1d1', '1d1001', '1000000000d6']) {
      vi.clearAllMocks();
      const res = await request(makeApp()).post(url).send(body(bad));
      expect(res.status).toBe(400);
      expect(characterService[fn]).not.toHaveBeenCalled();
    }
  });
});

describe('POST /api/character/sync/jira', () => {
  it.each([
    ['no instance', { synced: 0, xpGained: 0, instanceCount: 0, failedProjects: [] }],
    ['partial failure', { synced: 2, xpGained: 100, instanceCount: 1, failedProjects: [{ project: 'BAD', reason: 'JIRA 500' }] }],
    ['clean sync', { synced: 3, xpGained: 150, instanceCount: 1, failedProjects: [] }],
  ])('returns the %s result shape', async (_label, shape) => {
    characterService.syncJiraXP.mockResolvedValueOnce({ character: { name: 'Gandalf' }, ...shape });
    const res = await request(makeApp()).post('/api/character/sync/jira').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ character: { name: 'Gandalf' }, ...shape });
  });
});
