/**
 * User-triggered AI feedback for a Game's asset plan.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../../lib/creative/creativeLatitude.js';
import {
  resolveEffectiveModel,
  runPromptThroughProvider,
} from '../promptRunner.js';
import { getAppById } from '../apps.js';
import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { getRecord as getSpriteRecord } from '../sprites/records.js';
import { getTrack } from '../tracks/index.js';
import { GAME_HISTORY_LIMIT, getGame, mutateGame } from './records.js';

async function buildGameFeedbackPrompt(game, request) {
  const [app, sprites, tracks] = await Promise.all([
    getAppById(game.appId),
    Promise.all(game.spriteBindings.map((binding) => getSpriteRecord(binding.spriteId))),
    Promise.all(game.musicBindings.map((binding) => getTrack(binding.trackId))),
  ]);
  if (!app) throw new ServerError('The bound managed app no longer exists', { status: 409, code: 'APP_MISSING' });

  const assetSummary = {
    game: game.name,
    app: {
      name: app.name,
      type: app.type || 'unknown',
      description: app.description || '',
    },
    sprites: sprites.filter(Boolean).map((sprite) => ({
      id: sprite.id,
      name: sprite.name,
      kind: sprite.kind,
      status: sprite.status,
    })),
    music: tracks.filter(Boolean).map((track) => ({
      id: track.id,
      title: track.title,
      hasAudio: Boolean(track.audioFilename),
    })),
    artwork: (game.artworkBindings || []).map((binding) => ({
      id: binding.id,
      label: binding.label,
      role: binding.role,
      destinationPath: binding.destinationPath,
      published: binding.publication?.destinationPath === binding.destinationPath,
    })),
    compiledManifest: game.compiledManifest,
  };
  const instructions = `You are reviewing an asset bundle plan for a game project.

Give concise, actionable feedback about coverage, visual/audio cohesion, missing gameplay-facing assets, and the next highest-value improvements. Do not propose implementing a game engine or changing the managed app's repository.`;
  const plan = `GAME ASSET PLAN:\n${JSON.stringify(assetSummary, null, 2)}`;
  // The sent text is stamped here (the runner's own stamp is then a no-op) so the
  // stored record shows exactly what reached the model, beside the user's request.
  return {
    sentPrompt: withCreativeLatitude(`${instructions}\n\nUSER REQUEST:\n${request}\n\n${plan}`),
    promptAdditions: [
      { id: 'review-instructions', label: 'Review instructions', text: instructions },
      { id: 'asset-plan', label: 'Game asset plan', text: plan },
      CREATIVE_LATITUDE_ADDITION,
    ],
  };
}

export async function requestGameFeedback(id, { providerId, model, effort, prompt }) {
  const game = await getGame(id);
  if (!game) throw new ServerError('Game not found', { status: 404, code: 'NOT_FOUND' });
  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider) {
    throw new ServerError('AI provider not found', { status: 404, code: 'PROVIDER_NOT_FOUND' });
  }
  if (provider.enabled === false) {
    throw new ServerError('Choose an enabled AI provider', { status: 400, code: 'PROVIDER_UNAVAILABLE' });
  }
  const selectedModel = resolveEffectiveModel(provider, model);
  // Effort rides the runner's own first-class argument rather than being baked
  // into `provider.args` here: the runner clamps it against the provider AND the
  // selected model, which Antigravity requires — agy validates the PAIR and
  // rejects `--model gemini-3.1-pro --effort medium`. Hand-baking it (as this
  // predated #3480 doing) resolved against the provider-wide ladder only, so a
  // tier the chosen model doesn't offer produced an invocation agy refuses.
  const { sentPrompt, promptAdditions } = await buildGameFeedbackPrompt(game, prompt);
  const run = await runPromptThroughProvider({
    provider,
    model: selectedModel ?? undefined,
    effort: effort || undefined,
    prompt: sentPrompt,
    source: 'game-asset-feedback',
  });
  const createdAt = new Date().toISOString();
  const feedback = {
    id: `feedback-${randomUUID()}`,
    prompt,
    sentPrompt,
    promptAdditions,
    text: run.text,
    providerId: run.provider?.id || run.fallbackProvider?.id || provider.id,
    model: run.model || selectedModel || provider.defaultModel || null,
    effort: effort || null,
    createdAt,
  };
  const updated = await mutateGame(id, (current) => ({
    ...current,
    feedbackHistory: [...current.feedbackHistory, feedback].slice(-GAME_HISTORY_LIMIT),
  }));
  return { feedback, game: updated };
}
