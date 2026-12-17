/** Messaging HTTP operation contracts. */

import { signalBlocklistHandlesSchema } from '../signalValidation.js';
import { jsonBody } from './shared.js';

export const COMMUNICATIONS_API_CONTRACTS = {
  '/api/signal/blocklist/handles': {
    post: {
      summary: 'Block Signal handles and optionally purge imported activity',
      description: 'Add handles to the local blocklist. With purgeExisting, erase matching imported activity and the touchpoints and audit snapshots for conversations left empty.',
      requestBody: jsonBody(signalBlocklistHandlesSchema),
      responses: {
        200: { description: 'Saved blocklist, added handles, and purge counts' },
        400: { description: 'Invalid request body', 'x-portos-error-codes': ['VALIDATION_ERROR'] },
        403: { description: 'Caller lacks operator access', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
        500: { description: 'Blocklist or activity update failed', 'x-portos-error-codes': ['UNREADABLE_STORE', 'INTERNAL_ERROR'] },
      },
    },
  },
};
