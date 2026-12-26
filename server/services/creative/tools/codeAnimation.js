/**
 * Agent tools that start a Code Animation benchmark and call its creative tools.
 *
 * The registry gate still applies. Provider policy and benchmark asset modes
 * are enforced inside the code-animation services, not only here. Those services
 * load when a tool runs, so listing the registry does not pull the story catalog.
 */

import { z } from '../../../lib/schema/index.js';
import { CREATIVE_PROVIDER_POLICIES, codeAnimationTaskStartSchema } from '../../../lib/codeAnimation/benchmarkParams.js';
import { COST_FREE, COST_LLM, COST_RENDER } from './shared.js';

const CREATIVE_TOOL_NAMES = [
  'music_create',
  'music_analyze',
  'music_import_suno',
  'catalog_search',
  'catalog_create',
  'catalog_load',
  'catalog_sheet',
  'image_generate',
  'video_generate',
];

const creativeDispatchSchema = z.object({
  name: z.enum(CREATIVE_TOOL_NAMES),
  args: z.record(z.any()).optional(),
  assetMode: z.enum(['pure-code', 'music', 'creative']).default('creative'),
  providerPolicy: z.enum(CREATIVE_PROVIDER_POLICIES).optional(),
}).strict();

export const CODE_ANIMATION_AGENT_TOOLS = [
  {
    name: 'code_animation_list_tasks',
    description: 'List Code Animation tasks, including the beat-aware music video and The Last Resort, each task’s lengths and permitted tools, and how providers are classified.',
    costClass: COST_FREE,
    schema: z.object({}).strict(),
    parameters: { type: 'object', properties: {} },
    execute: async () => (await import('../../codeAnimation/tasks.js')).describeCodeAnimationTasks(),
  },
  {
    name: 'code_animation_start_task',
    description: 'Queue a Code Animation benchmark for one or more models. The beat-aware music video uses pure code for both sound and picture. The Last Resort allows music tools. Fixed tasks take no seed. providerPolicy overrides the install default for this run only.',
    costClass: COST_LLM,
    longRunning: true,
    schema: codeAnimationTaskStartSchema,
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Use an id from code_animation_list_tasks, including story-beat-video-v2, story-baseline-v5 or story-last-resort-variations-v4.' },
        durationSec: { type: 'integer', description: 'Music video length in whole seconds from 45 to 90 inclusive (default 75). The Last Resort offers 30 (default), 60, 90 or 150. Saved tasks run at their own length.' },
        models: { type: 'array', description: 'Local runtime targets: { backend, modelId }.' },
        routes: { type: 'array', description: 'Provider routes: { providerId, model, effort }.' },
        seed: { type: 'string', description: 'Optional variation seed. Refused for the fixed benchmark.' },
        providerPolicy: { type: 'string', enum: ['local-free', 'allow-paid'] },
      },
      required: ['taskId'],
    },
    execute: async (args) => (await import('../../codeAnimation/tasks.js')).startCodeAnimationTask(args),
  },
  {
    name: 'code_animation_use_tool',
    description: 'Call a creative tool. Last Resort benchmark runs use assetMode music, which allows music_create, music_analyze, and music_import_suno only. creative allows catalog, image, and video too. pure-code refuses every tool. Paid providers are refused unless the run policy is allow-paid.',
    costClass: COST_RENDER,
    longRunning: true,
    schema: creativeDispatchSchema,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'music_create, music_analyze, music_import_suno, catalog_search, catalog_create, catalog_load, catalog_sheet, image_generate, or video_generate.' },
        args: { type: 'object' },
        assetMode: { type: 'string', enum: ['music', 'creative', 'pure-code'], description: 'music for The Last Resort, creative for the full toolset, pure-code for the beat-aware video (no creative tools).' },
        providerPolicy: { type: 'string', enum: ['local-free', 'allow-paid'] },
      },
      required: ['name'],
    },
    execute: async (args) => (await import('../../codeAnimation/creativeTools.js')).dispatchCodeAnimationCreativeTool(args.name, args.args, {
      assetMode: args.assetMode,
      providerPolicy: args.providerPolicy,
    }),
  },
];
