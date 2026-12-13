/**
 * Creative tools a Code Animation run may call. Each one wraps a service the music-video pipeline already uses.
 *
 * Pure-code runs cannot call them. Music-mode benchmark runs may call the music tools only.
 * Creative runs may call all of them. Every provider they name is checked against the run's
 * provider policy before the service is reached.
 */

import { z } from '../../lib/schema/index.js';
import { ServerError } from '../../lib/errorHandler.js';
import { CODE_ANIMATION_ASSET_CREATIVE, codeAnimationAssetMode } from '../../lib/codeAnimation/tasks.js';
import { enforceCodeAnimationProvider } from './providerPolicy.js';

const promptSchema = z.string().trim().min(1).max(8000);
const modeSchema = z.string().trim().min(1).max(64).default('local');

export const CODE_ANIMATION_CREATIVE_TOOLS = Object.freeze([
  Object.freeze({
    name: 'music_create',
    description: 'Queue a song on a music engine (ACE-Step, MusicGen, AudioLDM, Gemini on your Google account). Suno is music_import_suno.',
    summary: 'Create or render a song through the music studio queue.',
    schema: z.object({
      prompt: promptSchema,
      engine: z.string().trim().min(1).max(80).default('musicgen'),
      durationSec: z.number().positive().max(600).optional(),
      lyrics: z.string().trim().max(8000).optional(),
      instrumentalOnly: z.boolean().default(true),
      trackId: z.string().trim().min(1).max(128).optional(),
    }),
  }),
  Object.freeze({
    name: 'music_analyze',
    description: 'Analyze a music-library track the same way a music video reads beats, sections, and loudness.',
    summary: 'Analyze an existing track.',
    schema: z.object({ trackId: z.string().trim().min(1).max(128) }),
  }),
  Object.freeze({
    name: 'music_import_suno',
    description: 'Import a Suno share URL into the music library. Suno is a paid provider.',
    summary: 'Import a Suno song.',
    schema: z.object({ url: z.string().trim().url().max(2000) }),
  }),
  Object.freeze({
    name: 'catalog_search',
    description: 'Search Cast & Sets catalog items: characters, places (environments), and objects.',
    summary: 'Search the creative catalog.',
    schema: z.object({
      query: z.string().trim().min(1).max(500),
      type: z.enum(['character', 'place', 'object']).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }),
  }),
  Object.freeze({
    name: 'catalog_create',
    description: 'Create a character, environment (place), or object in a universe catalog.',
    summary: 'Create a catalog cast, set, or object.',
    schema: z.object({
      universeId: z.string().trim().min(1).max(128),
      type: z.enum(['character', 'place', 'object']),
      name: z.string().trim().min(1).max(200),
      description: z.string().trim().max(4000).default(''),
    }),
  }),
  Object.freeze({
    name: 'catalog_load',
    description: 'Load one catalog item so its name and description can be written into an animation brief.',
    summary: 'Load a catalog item.',
    schema: z.object({ id: z.string().trim().min(1).max(128) }),
  }),
  Object.freeze({
    name: 'catalog_sheet',
    description: 'Render a catalog reference sheet. Uses the character-sheet image backend from settings, and that backend must pass the run policy.',
    summary: 'Render a catalog sheet.',
    schema: z.object({ id: z.string().trim().min(1).max(128) }),
  }),
  Object.freeze({
    name: 'image_generate',
    description: 'Queue an image. mode is the media backend (local, codex, grok, fal, …). Defaults to local.',
    summary: 'Generate an image.',
    schema: z.object({
      prompt: promptSchema,
      mode: modeSchema,
      modelId: z.string().trim().min(1).max(300).optional(),
    }),
  }),
  Object.freeze({
    name: 'video_generate',
    description: 'Queue a video. Local mode is LTX and the other on-device video models. Defaults to local.',
    summary: 'Generate a video.',
    schema: z.object({
      prompt: promptSchema,
      mode: modeSchema,
      modelId: z.string().trim().min(1).max(300).optional(),
      durationSeconds: z.number().positive().max(60).optional(),
    }),
  }),
]);

const byName = new Map(CODE_ANIMATION_CREATIVE_TOOLS.map((tool) => [tool.name, tool]));

export function listCodeAnimationCreativeTools() {
  return CODE_ANIMATION_CREATIVE_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    summary: tool.summary,
    assetMode: CODE_ANIMATION_ASSET_CREATIVE,
    allowsAssets: true,
  }));
}

const fail = (status, code, message) => new ServerError(message, { status, code });

async function defaults() {
  return {
    queueMusicGeneration: async (input) => (await import('../musicGeneration.js')).queueMusicGeneration(input),
    getTrack: async (id) => (await import('../tracks/index.js')).getTrack(id),
    analyzeAudioFile: async (path) => (await import('../musicVideo/audioAnalysis.js')).analyzeAudioFile(path),
    startSunoImport: async (url) => (await import('../trackSunoImport.js')).startSunoImport(url),
    searchCatalog: async (args) => {
      const { CATALOG_TOOLS } = await import('../voice/tools/catalog.js');
      return CATALOG_TOOLS.find((tool) => tool.name === 'catalog_lookup').execute(args);
    },
    createCatalogItem: async (input, universeId) => (await import('../catalog/catalogPrimitives.js')).createOwnedPrimitive(input, universeId, 'code-animation'),
    getIngredient: async (id) => (await import('../catalog/catalogDB.js')).getIngredient(id),
    renderCatalogSheet: async (id, options) => (await import('../catalog/catalogSheet.js')).renderCatalogSheet(id, options),
    resolveSheetMode: async () => {
      const { getSettings } = await import('../settings.js');
      const { resolveRenderTargetConfig } = await import('../imageGen/cloudProviderConfig.js');
      const { RENDER_TARGET } = await import('../../lib/renderTargets.js');
      const { IMAGE_GEN_MODE } = await import('../../lib/generationModes.js');
      const settings = await getSettings();
      return resolveRenderTargetConfig(settings, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { fallbackMode: IMAGE_GEN_MODE.LOCAL, needsInputImages: true }).mode;
    },
    enqueueJob: async (job) => (await import('../mediaJobQueue/index.js')).enqueueJob(job),
  };
}

async function runTool(name, args, ctx) {
  const deps = { ...(await defaults()), ...ctx.deps };
  const policy = ctx.providerPolicy;
  if (name === 'music_create') {
    const resolved = await enforceCodeAnimationProvider({ kind: 'music', id: args.engine }, policy);
    const queued = await deps.queueMusicGeneration({
      prompt: args.prompt,
      engine: args.engine,
      instrumentalOnly: args.instrumentalOnly,
      ...(args.durationSec ? { durationSec: args.durationSec } : {}),
      ...(args.lyrics ? { lyrics: args.lyrics } : {}),
      ...(args.trackId ? { trackId: args.trackId } : {}),
      creativeProviderPolicy: resolved,
    });
    return { engine: args.engine, jobId: queued.jobId || queued.id || null, queued };
  }
  if (name === 'music_analyze') {
    const track = await deps.getTrack(args.trackId);
    if (!track?.audioFilename) throw fail(404, 'AUDIO_NOT_FOUND', 'That track has no audio to analyze');
    const { PATHS } = await import('../../lib/paths.js');
    const { join } = await import('node:path');
    const analysis = await deps.analyzeAudioFile(join(PATHS.music, track.audioFilename));
    return { trackId: track.id, title: track.title || '', analysis };
  }
  if (name === 'music_import_suno') {
    await enforceCodeAnimationProvider({ kind: 'music', id: 'suno' }, policy);
    const imported = await deps.startSunoImport(args.url);
    return { provider: 'suno', imported };
  }
  if (name === 'catalog_search') return deps.searchCatalog(args);
  if (name === 'catalog_create') {
    const ingredient = await deps.createCatalogItem({
      type: args.type,
      name: args.name,
      payload: args.description ? { description: args.description } : {},
    }, args.universeId);
    return { id: ingredient?.id || null, type: args.type, name: args.name, ingredient };
  }
  if (name === 'catalog_load') {
    const ingredient = await deps.getIngredient(args.id);
    if (!ingredient) throw fail(404, 'CATALOG_NOT_FOUND', 'Catalog item not found');
    const payload = ingredient.payload && typeof ingredient.payload === 'object' ? ingredient.payload : {};
    const description = payload.description || payload.physicalDescription || payload.summary || '';
    return { id: ingredient.id, type: ingredient.type, name: ingredient.name, description: String(description).slice(0, 2000) };
  }
  if (name === 'catalog_sheet') {
    const mode = await deps.resolveSheetMode();
    await enforceCodeAnimationProvider({ kind: 'media', id: mode }, policy);
    const sheet = await deps.renderCatalogSheet(args.id, {});
    return { id: args.id, mode, sheet };
  }
  if (name === 'image_generate' || name === 'video_generate') {
    const resolved = await enforceCodeAnimationProvider({ kind: 'media', id: args.mode }, policy);
    const kind = name === 'image_generate' ? 'image' : 'video';
    const queued = await deps.enqueueJob({
      kind,
      owner: 'code-animation',
      creativeProviderPolicy: resolved,
      params: {
        prompt: args.prompt,
        mode: args.mode,
        ...(args.modelId ? { modelId: args.modelId } : {}),
        ...(args.durationSeconds ? { durationSeconds: args.durationSeconds } : {}),
      },
    });
    return { kind, mode: args.mode, jobId: queued?.jobId || queued?.id || null };
  }
  throw fail(404, 'UNKNOWN_TOOL', `Unknown code animation tool: ${name}`);
}

/**
 * Dispatch one creative tool. `assetMode` defaults to creative. Pure-code refuses every tool
 * before a service is called. `providerPolicy` is the per-run override.
 */
export async function dispatchCodeAnimationCreativeTool(name, args = {}, { assetMode = CODE_ANIMATION_ASSET_CREATIVE, providerPolicy, deps = {} } = {}) {
  const tool = byName.get(name);
  if (!tool) throw fail(404, 'UNKNOWN_TOOL', `Unknown code animation tool: ${name}`);
  const mode = codeAnimationAssetMode(assetMode);
  if (!mode) throw fail(400, 'UNKNOWN_ASSET_MODE', `Unknown asset mode: ${assetMode}`);
  if (Array.isArray(mode.tools) && !mode.tools.includes(name)) {
    throw fail(403, 'ASSET_MODE_FORBIDDEN', mode.tools.length
      ? 'This benchmark may use music tools only. Picture stays procedural code, so catalog, image, and video tools are refused.'
      : 'This run cannot use music, catalog items, or generated images and video.');
  }
  if (!mode.allowsAssets && !Array.isArray(mode.tools)) {
    throw fail(403, 'ASSET_MODE_FORBIDDEN', 'This run cannot use music, catalog items, or generated images and video.');
  }
  const parsed = tool.schema.parse(args ?? {});
  const result = await runTool(name, parsed, { providerPolicy, deps });
  return { tool: name, assetMode: mode.id, result };
}

