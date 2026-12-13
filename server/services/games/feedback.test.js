import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  game: null,
}));

vi.mock('./records.js', () => ({
  GAME_HISTORY_LIMIT: 50,
  getGame: vi.fn(async () => state.game),
  mutateGame: vi.fn(async (_id, mutator) => {
    state.game = await mutator(state.game);
    return state.game;
  }),
}));

vi.mock('../provider/providers.js', () => ({
  getProviderById: vi.fn(async () => ({
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    type: 'cli',
    args: [],
    enabled: true,
    defaultModel: 'gpt-5.6-terra',
  })),
}));

vi.mock('../promptRunner.js', () => ({
  resolveEffectiveModel: vi.fn((_provider, model) => model),
  runPromptThroughProvider: vi.fn(async () => ({
    text: 'Add a victory cue.',
    provider: { id: 'codex' },
    model: 'gpt-5.6-terra',
  })),
}));

vi.mock('../apps.js', () => ({
  getAppById: vi.fn(async () => ({ id: 'app-1', name: 'Example App', type: 'godot' })),
}));

vi.mock('../sprites/records.js', () => ({
  getRecord: vi.fn(async (id) => ({ id, name: 'Example Hero', kind: 'character', status: 'ready' })),
}));

vi.mock('../tracks/index.js', () => ({
  getTrack: vi.fn(async (id) => ({ id, title: 'Example Theme', audioFilename: 'theme.ogg' })),
}));

import { runPromptThroughProvider } from '../promptRunner.js';
import { getProviderById } from '../provider/providers.js';
import { requestGameFeedback } from './feedback.js';

describe('requestGameFeedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.game = {
      id: 'game-1',
      name: 'Example Game',
      appId: 'app-1',
      spriteBindings: [{ spriteId: 'hero' }],
      musicBindings: [{ id: 'music-1', trackId: 'theme' }],
      compiledManifest: null,
      feedbackHistory: [],
    };
  });

  it('runs the exact selected provider/model/effort and persists the response', async () => {
    const result = await requestGameFeedback('game-1', {
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      effort: 'high',
      prompt: 'Review the bundle.',
    });
    expect(getProviderById).toHaveBeenCalledWith('codex');
    // The effort rides the runner's own `effort` argument rather than being baked
    // into `provider.args` here. That is what makes it MODEL-clamped: Antigravity
    // validates the model/effort PAIR (`gemini-3.1-pro` has no `medium`), and a
    // hand-baked flag resolves against the provider-wide ladder only. So assert the
    // provider is forwarded UNMODIFIED — a regression that re-bakes the flag would
    // both fail the `args: []` match and re-introduce the unclamped invocation.
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: expect.objectContaining({ id: 'codex', args: [] }),
      model: 'gpt-5.6-terra',
      effort: 'high',
      source: 'game-asset-feedback',
    }));
    expect(result.feedback).toEqual(expect.objectContaining({
      text: 'Add a victory cue.',
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      effort: 'high',
    }));
    expect(result.game.feedbackHistory).toHaveLength(1);
  });

  it('stores the exact sent prompt and its labelled additions on the history entry', async () => {
    const result = await requestGameFeedback('game-1', { providerId: 'codex', prompt: 'Review the bundle.' });
    const sent = runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(result.feedback.sentPrompt).toBe(sent);
    expect(result.game.feedbackHistory[0].sentPrompt).toBe(sent);
    expect(sent).toContain('USER REQUEST:\nReview the bundle.');
    expect(result.feedback.promptAdditions.map((a) => a.id)).toEqual(['review-instructions', 'asset-plan', 'creative-latitude']);
    for (const addition of result.feedback.promptAdditions) expect(sent).toContain(addition.text);
    expect(result.feedback.prompt).toBe('Review the bundle.');
  });

  it('does not silently substitute a different provider', async () => {
    getProviderById.mockResolvedValueOnce(null);
    await expect(requestGameFeedback('game-1', {
      providerId: 'missing',
      model: 'example-model',
      prompt: 'Review the bundle.',
    })).rejects.toMatchObject({ status: 404, code: 'PROVIDER_NOT_FOUND' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});
