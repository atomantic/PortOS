/** Defines and runs `portos.decide`, the advisory closed-set classifier tool for agents and the Persistent Mind. */

import {
  AD_HOC_DECISION_TOOL_DESCRIPTION, adHocDecisionFailureMessage, adHocDecisionToolInputSchema,
} from '../../../lib/adHocDecision.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import { COS_TOOL_OBJECT_OUTPUT_SCHEMA as objectOutputSchema, COS_TOOL_SCHEMA_VERSION, providerToolName } from '../../../lib/cos/cosToolContracts.js';
import { validateRequest } from '../../../lib/validateRequest.js';

const NAME = 'portos.decide';

// A read: it scores text and changes nothing. `readPortos` is the grant every other read tool needs, and the
// answer carries no authority of its own (see the description, which is the contract an agent reads).
export const decideTool = Object.freeze({
  type: 'portos_tool',
  name: NAME,
  version: COS_TOOL_SCHEMA_VERSION,
  providerName: providerToolName(NAME),
  aliases: [providerToolName(NAME)],
  description: AD_HOC_DECISION_TOOL_DESCRIPTION,
  input_schema: zodToOpenApiSchema(adHocDecisionToolInputSchema, { io: 'input' }),
  output_schema: objectOutputSchema,
  policy: {
    scopes: ['agent', 'mind'],
    requiredCapabilities: ['readPortos'],
    sideEffect: 'read',
    idempotent: true,
    async: false,
    confirmation: 'none',
  },
  adapter: { kind: 'portos-decide' },
});

export const decideAdapterHandlers = {
  // The same result as `POST /api/local-llm/decide`. A refusal also carries the sentence the registry reports
  // as the tool error, so an agent reads why there is no answer and that it must decide itself.
  'portos-decide': async (_tool, args) => {
    // Parsed again with the Zod schema: the registry validated the JSON Schema projection, which carries
    // neither the trimming, the unique-options rule nor the screen-by-default `untrusted`.
    const input = validateRequest(adHocDecisionToolInputSchema, args);
    const { decideAdHoc } = await import('../../adHocDecision.js');
    const result = await decideAdHoc(input);
    return result.ok ? result : { ...result, error: `${adHocDecisionFailureMessage(result.code)} (${result.code}) There is no answer: decide this yourself.` };
  },
};
