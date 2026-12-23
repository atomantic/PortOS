/** Defines and runs `metrics.report`, the read-only PortOS Metrics tool for agents and the Persistent Mind. */

import { z } from '../../../lib/schema/index.js';
import { zodToOpenApiSchema } from '../../../lib/apiContractSchemas.js';
import { COS_TOOL_OBJECT_OUTPUT_SCHEMA as objectOutputSchema, COS_TOOL_SCHEMA_VERSION, providerToolName } from '../../../lib/cos/cosToolContracts.js';
import { validateRequest } from '../../../lib/validateRequest.js';

const NAME = 'metrics.report';
const metricsReportInput = z.object({}).strict();

export const metricsReportTool = Object.freeze({
  type: 'portos_tool',
  name: NAME,
  version: COS_TOOL_SCHEMA_VERSION,
  providerName: providerToolName(NAME),
  aliases: [],
  description: 'Read the PortOS Metrics report: daily POST use and adherence, streaks, per-domain score trends, memory practice, skill retention, creative feedback coverage, and a 30-day daily series. Use it to judge whether a PortOS change helped the owner use POST daily, learn, and review creative output. Counts and scores only. A status of "unavailable" means the read failed, never zero activity; "disabled" means the feature is off and is not an improvement target.',
  input_schema: zodToOpenApiSchema(metricsReportInput),
  output_schema: objectOutputSchema,
  policy: {
    scopes: ['agent', 'mind'],
    requiredCapabilities: ['readPortos'],
    sideEffect: 'read',
    idempotent: true,
    async: false,
    confirmation: 'none',
  },
  adapter: { kind: 'metrics-report' },
});

export const metricsAdapterHandlers = {
  'metrics-report': async (_tool, args) => {
    validateRequest(metricsReportInput, args ?? {});
    const { getPortosMetricsReport } = await import('../../portosMetrics/report.js');
    return getPortosMetricsReport();
  },
};
