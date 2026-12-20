/** Decks and Writers Room HTTP operation contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { writersRoomWorksQuerySchema, writersRoomWorksResponseSchema } from '../pipeline/pipelineValidation.js';
import { cancelOperation, operationStatus, queryParameters } from './shared.js';

export const CREATIVE_API_CONTRACTS = {
  '/api/decks/:id/generate-prompts/status': operationStatus(
    'Read active deck prompt generation status',
    'An active run with its ID and status, or a null run when idle.',
  ),
  '/api/decks/:id/generate-prompts/cancel': cancelOperation(
    'Cancel deck prompt generation',
    'Prompts already written remain on the deck. Pass the run ID from status or progress to target a specific run.',
  ),
  '/api/writers-room/works': {
    get: {
      summary: 'List Writers Room works',
      description: 'No query returns the legacy array. Paging captures ordered membership for five minutes; echo nextCursor to continue. status takes `active` (not complete or archived) or a comma list of work statuses. Deleted works are omitted; total describes original membership. Restart on CURSOR_EXPIRED.',
      parameters: queryParameters(writersRoomWorksQuerySchema),
      responses: {
        200: { description: 'Legacy array or bounded snapshot page',
          content: { 'application/json': { schema: zodToOpenApiSchema(writersRoomWorksResponseSchema) } } },
        400: { description: 'Invalid paging query or cursor' },
        409: { description: 'Restart pagination', 'x-portos-error-codes': ['CURSOR_EXPIRED'] },
      },
    },
  },
};
