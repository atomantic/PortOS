/** Brain HTTP operation contracts. */

export const BRAIN_API_CONTRACTS = {
  '/api/brain/youtube/ingests': {
    get: {
      summary: 'List YouTube ingest history',
      description: 'No query returns the legacy { ingests } array of every stored ingest. Passing limit opts into a page ordered by ingestedAt desc (videoId as a deterministic tie-breaker); echo nextCursor from the previous response to continue.',
      parameters: [
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
        { name: 'cursor', in: 'query', required: false, schema: { type: 'string', maxLength: 4096 } },
      ],
      responses: {
        200: { description: 'Legacy full ingest array, or a bounded page with an optional nextCursor' },
        400: { description: 'Invalid query or cursor', 'x-portos-error-codes': ['VALIDATION_ERROR', 'INVALID_CURSOR'] },
      },
    },
  },
};
