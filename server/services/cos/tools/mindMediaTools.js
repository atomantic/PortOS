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
export const mindMediaTools = [Object.freeze({
  type: 'portos_tool', name, version: COS_TOOL_SCHEMA_VERSION, providerName: providerToolName(name), aliases: [],
  description: 'Queue one original text-only image or short video draft unrelated to an X post. Requires standalone drafts to be enabled. Grok always saves a proposal in Review Hub without rendering. For credits or quota, set review true to propose any provider without spending. Otherwise the provider must be approved for unattended rendering. Omit backend for Local. No provider fallback, uploads or publication. Results go to Research. Do not retry an accepted job. For a saved X post always use x-saved.render instead.',
  input_schema: zodToOpenApiSchema(mindMediaDraftInput),
  output_schema: COS_TOOL_OBJECT_OUTPUT_SCHEMA,
  policy: { scopes: ['mind'], requiredCapabilities: ['createTasks'], sideEffect: 'supervised-write', confirmation: 'capability-grant', idempotent: false, async: false },
  adapter: { kind: name },
})];

export const mindMediaAdapterHandlers = {
  [name]: async (_tool, args) => {
    const input = validateRequest(mindMediaDraftInput, args);
    const { queueMindMediaDraft } = await import('../../persistent/mindMediaDrafts.js');
    return queueMindMediaDraft({ ...input, standalone: true });
  },
};
