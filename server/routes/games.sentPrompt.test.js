import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

// Real route + real feedback service; only the record store, provider lookup
// and the runner are faked.
const state = vi.hoisted(() => ({ game: null, run: vi.fn() }));

vi.mock('../services/games/records.js', () => ({
  GAME_HISTORY_LIMIT: 50,
  getGame: vi.fn(async () => state.game),
  mutateGame: vi.fn(async (_id, mutator) => {
    state.game = await mutator(state.game);
    return state.game;
  }),
}));
vi.mock('../services/provider/providers.js', () => ({
  getProviderById: vi.fn(async () => ({ id: 'codex', enabled: true, type: 'cli', args: [] })),
  getActiveProvider: vi.fn(),
}));
vi.mock('../services/promptRunner.js', () => ({
  resolveEffectiveModel: vi.fn((_provider, model) => model),
  runPromptThroughProvider: state.run,
}));
vi.mock('../services/apps.js', () => ({
  getAppById: vi.fn(async () => ({ id: 'app-1', name: 'Example App', type: 'godot' })),
}));
vi.mock('../services/sprites/records.js', () => ({ getRecord: vi.fn(async () => null) }));
vi.mock('../services/tracks/index.js', () => ({ getTrack: vi.fn(async () => null) }));

import routes from './games.js';

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/games', routes);
  app.use(errorMiddleware);
  return app;
};

describe('POST /api/games/:id/feedback sent prompt', () => {
  beforeEach(() => {
    state.run.mockReset();
    state.run.mockResolvedValue({ text: 'Add a victory cue.', provider: { id: 'codex' }, model: 'm' });
    state.game = {
      id: 'game-1', name: 'Example Game', appId: 'app-1',
      spriteBindings: [], musicBindings: [], compiledManifest: null, feedbackHistory: [],
    };
  });

  it('returns and stores the exact text that reached the runner', async () => {
    const res = await request(makeApp()).post('/api/games/game-1/feedback')
      .send({ providerId: 'codex', prompt: 'Review the bundle.' });
    expect(res.status).toBe(201);
    const sent = state.run.mock.calls[0][0].prompt;
    expect(res.body.feedback.sentPrompt).toBe(sent);
    expect(sent).toContain('USER REQUEST:\nReview the bundle.');
    expect(res.body.feedback.promptAdditions.map((a) => a.id)).toEqual(['review-instructions', 'asset-plan', 'creative-latitude']);
    expect(res.body.game.feedbackHistory[0].sentPrompt).toBe(sent);
    expect(state.game.feedbackHistory[0].promptAdditions).toEqual(res.body.feedback.promptAdditions);
  });
});
