/** Decks, Tabletop and Writers Room HTTP operation contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { writersRoomWorksQuerySchema, writersRoomWorksResponseSchema } from '../pipeline/pipelineValidation.js';
import { cancelOperation, notFound, operationStatus, queryParameters, summarized, validationFailure } from './shared.js';

export const CREATIVE_API_CONTRACTS = {
  '/api/decks/:id/generate-prompts/status': operationStatus(
    'Read active deck prompt generation status',
    'An active run with its ID and status, or a null run when idle.',
  ),
  '/api/decks/:id/generate-prompts/cancel': cancelOperation(
    'Cancel deck prompt generation',
    'Prompts already written remain on the deck. Pass the run ID from status or progress to target a specific run.',
  ),
  '/api/tabletop': {
    get: summarized(
      'List tabletop game summaries',
      'Projected summary cards (`id`, `name`, `format`, `pitch`, `createdAt`, `updatedAt`, `completion`), or `{ items, total, limit, offset }` when `limit` or `offset` is passed.',
      {
        description: 'Returns projected summary cards sorted by `updatedAt` descending then `name` ascending, omitting `components`, `rulebook`, `rules`, and `writerHistory`. Fetch a game by ID (`GET /api/tabletop/:id`) for full components, rulebook sections, rules spec, and writer history.',
        errors: validationFailure('Invalid pagination query'),
      },
    ),
  },
  '/api/tabletop/:id': {
    get: summarized(
      'Get a tabletop game',
      'Full sanitized tabletop game record including `components`, `rulebook`, `rules`, and `writerHistory`.',
      {
        errors: {
          ...validationFailure('Invalid tabletop game ID or unexpected query'),
          ...notFound('Tabletop game not found'),
        },
      },
    ),
  },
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
