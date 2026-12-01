/** Governed read adapters for a shot's continuity library and latest audit report. */

import { z } from '../../../lib/schema/index.js';
import { validateRequest } from '../../../lib/validateRequest.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import {
  continuityLedgerSchema, continuityReportSchema, continuityShotSchema,
} from '../../../lib/continuityValidation.js';
import { COS_TOOL_SCHEMA_VERSION, providerToolName } from '../../../lib/cos/cosToolContracts.js';

const output = z.object({ report: continuityReportSchema.nullable() }).strict();
const ledgerInput = continuityShotSchema.extend({ limit: z.number().int().min(1).max(50).optional() });

export const continuityTools = [
  {
    name: 'continuity.list_ledger',
    description: 'Read entities and active bindings for a saved video shot, including local mute, override and range decisions.',
    input: ledgerInput, output: continuityLedgerSchema,
  }, {
    name: 'continuity.audit_shot',
    description: 'Read the latest saved keyframe continuity report for a shot. This lookup does not request another vision run.',
    input: continuityShotSchema, output,
  },
].map(({ name, description, input, output: schema }) => ({
  type: 'portos_tool', name, version: COS_TOOL_SCHEMA_VERSION,
  providerName: providerToolName(name), aliases: [], description,
  input_schema: zodToOpenApiSchema(input),
  output_schema: zodToOpenApiSchema(schema),
  policy: { scopes: ['agent', 'mind', 'ui'], requiredCapabilities: ['readPortos'], sideEffect: 'read',
    idempotent: true, async: false, confirmation: 'none' },
  adapter: { kind: name },
}));

export const continuityAdapterHandlers = {
  'continuity.list_ledger': async (_tool, args) => {
    const { limit = 20, ...shot } = validateRequest(ledgerInput, args);
    const { readContinuityLedger } = await import('../../continuityAudit/ledger.js');
    const ledger = await readContinuityLedger(shot, { shotId: shot.shotId });
    const bindings = ledger.bindings.slice(0, limit);
    const ids = new Set(bindings.map(binding => binding.entityId));
    return { ...ledger, bindings, entities: ledger.entities.filter(entity => ids.has(entity.id)) };
  },
  'continuity.audit_shot': async (_tool, args) => {
    const shot = validateRequest(continuityShotSchema, args);
    const { getContinuityReport } = await import('../../continuityAudit/reports.js');
    return { report: await getContinuityReport({ shot }) };
  },
};
