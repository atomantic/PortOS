import { z } from '../../../lib/schema/index.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import { validateRequest } from '../../../lib/validateRequest.js';
import { COS_TOOL_SCHEMA_VERSION, COS_TOOL_OBJECT_OUTPUT_SCHEMA, providerToolName } from '../../../lib/cos/cosToolContracts.js';
import { MIND_MEDIA_BACKENDS, MIND_MEDIA_KINDS } from '../../../lib/persistent/mindMediaPolicy.js';

export const mindMediaDraftInput = z.object({
  kind: z.enum(MIND_MEDIA_KINDS),
  backend: z.enum(MIND_MEDIA_BACKENDS).optional(),
  prompt: z.string().trim().min(1).max(3000),
  review: z.boolean().optional(),
}).strict();

const name = 'media.render-draft';
const quietName = 'media.quiet-wake-image';
const quietInput = mindMediaDraftInput.pick({ prompt: true });

export const mindMediaTools = [Object.freeze({
  type: 'portos_tool', name, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(name), aliases: [],
  description: 'Queue one original text-only image or short video draft unrelated to an X post. Requires standalone drafts to be enabled. Review-first providers save a proposal in Review Hub without rendering. Set review true to propose a non-disabled provider without spending. Otherwise the provider must be approved for unattended rendering. Omit backend for Local. No provider fallback, uploads or publication. Results go to Research. Do not retry an accepted job. For a saved X post always use x-saved.render instead.',
  input_schema: zodToOpenApiSchema(mindMediaDraftInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: { scopes: ['mind'], requiredCapabilities: ['createTasks'], sideEffect: 'supervised-write', confirmation: 'capability-grant', idempotent: false, async: false },
  adapter: { kind: name },
}), Object.freeze({
  type: 'portos_tool', name: quietName, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(quietName), aliases: [],
  description: 'On a self-directed wake only, offer one original local image when there is no higher-priority work and there is a concrete creative reason for the owner. Requires the Quiet-wake local image setting. Skips busy GPUs, pending draft reviews, and a recent attempt. No paid services, quota, proposals, publication, or automatic retries.',
  input_schema: zodToOpenApiSchema(quietInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: { scopes: ['mind'], requiredCapabilities: ['createTasks'], sideEffect: 'supervised-write', confirmation: 'capability-grant', idempotent: true, async: false },
  adapter: { kind: quietName },
})];

export const mindMediaAdapterHandlers = {
  [quietName]: async (_tool, args, context) => {
    const { prompt } = validateRequest(quietInput, args);
    if (context.wake?.kind !== 'self') return { status: 'skipped', reason: 'not-a-self-directed-wake' };
    const { queueQuietWakeImage } = await import('../../persistent/persistentMindQuietImage.js');
    return queueQuietWakeImage(prompt);
  },
  [name]: async (_tool, args) => {
    const input = validateRequest(mindMediaDraftInput, args);
    const { queueMindMediaDraft } = await import('../../persistent/mindMediaDrafts.js');
    return queueMindMediaDraft({ ...input, standalone: true });
  },
};
