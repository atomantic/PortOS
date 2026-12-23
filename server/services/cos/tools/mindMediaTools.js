import { z } from '../../../lib/schema/index.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import { validateRequest } from '../../../lib/validateRequest.js';
import { COS_TOOL_SCHEMA_VERSION, COS_TOOL_OBJECT_OUTPUT_SCHEMA, providerToolName } from '../../../lib/cos/cosToolContracts.js';
import { TASTE_MEMORY_DOMAINS } from '../../../lib/digitalTwin/tasteMemory.js';
import { MIND_MEDIA_BACKENDS, MIND_MEDIA_KINDS } from '../../../lib/persistent/mindMediaPolicy.js';

export const mindMediaDraftInput = z.object({
  kind: z.enum(MIND_MEDIA_KINDS),
  backend: z.enum(MIND_MEDIA_BACKENDS).optional(),
  prompt: z.string().trim().min(1).max(3000),
  review: z.boolean().optional(),
}).strict();

const name = 'media.render-draft';
const sketchName = 'creative.sketch';
const sketchInput = z.object({
  kind: z.enum(['image', 'clip', 'text']),
  title: z.string().trim().min(1).max(200),
  premise: z.string().trim().min(1).max(1000),
  prompt: z.string().trim().min(1).max(3000),
  seed: z.array(z.string().min(1).max(200)).min(1).max(3).optional(),
}).strict();
const askName = 'creative.ask-taste';
const askInput = z.object({
  domain: z.enum(TASTE_MEMORY_DOMAINS),
  question: z.string().trim().min(3).max(300),
  why: z.string().trim().min(3).max(300),
}).strict();
const creativePolicy = { scopes: ['mind'], requiredCapabilities: ['createTasks'], sideEffect: 'supervised-write', confirmation: 'capability-grant', idempotent: false, async: false };

export const mindMediaTools = [Object.freeze({
  type: 'portos_tool', name, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(name), aliases: [],
  description: 'Queue one original text-only image or short video draft unrelated to an X post. Requires standalone drafts to be enabled. Review-first providers save a proposal in Review Hub without rendering. Set review true to propose a non-disabled provider without spending. Otherwise the provider must be approved for unattended rendering. Omit backend for Local. No provider fallback, uploads or publication. Results go to Research. Do not retry an accepted job. For a saved X post always use x-saved.render instead.',
  input_schema: zodToOpenApiSchema(mindMediaDraftInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: { scopes: ['mind'], requiredCapabilities: ['createTasks'], sideEffect: 'supervised-write', confirmation: 'capability-grant', idempotent: false, async: false },
  adapter: { kind: name },
}), Object.freeze({
  type: 'portos_tool', name: sketchName, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(sketchName), aliases: [],
  description: "Put one sketch on the owner's Ideas page during a creative-play wake. An image or a clip of about four seconds renders on this machine from `prompt`; for a text, `prompt` is the finished piece. `title` names it, `premise` says the idea in one or two sentences the owner reads next to it. `seed` lists the names of the material it started from, exactly as the wake shows them; leave it out for an idea of your own. Never a paid or hosted provider.",
  input_schema: zodToOpenApiSchema(sketchInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: creativePolicy,
  adapter: { kind: sketchName },
}), Object.freeze({
  type: 'portos_tool', name: askName, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(askName), aliases: [],
  description: "Ask one question about the owner's taste during a creative-play wake. It waits on their Taste page, where they answer or decline it. `why` says what the answer would change in what you make; the owner reads it. At most three questions are open at a time.",
  input_schema: zodToOpenApiSchema(askInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: creativePolicy,
  adapter: { kind: askName },
})];

export const mindMediaAdapterHandlers = {
  [sketchName]: async (_tool, args, context) => {
    const input = validateRequest(sketchInput, args);
    const { makeCreativeSketch } = await import('../../persistent/persistentMindCreativePlay.js');
    return makeCreativeSketch(input, context.wake);
  },
  [askName]: async (_tool, args, context) => {
    const input = validateRequest(askInput, args);
    const { askAboutTaste } = await import('../../persistent/persistentMindCreativePlay.js');
    return askAboutTaste(input, context.wake);
  },
  [name]: async (_tool, args) => {
    const input = validateRequest(mindMediaDraftInput, args);
    const { queueMindMediaDraft } = await import('../../persistent/mindMediaDrafts.js');
    return queueMindMediaDraft({ ...input, standalone: true });
  },
};
