/**
 * Operator-action ledger read API (#5594, epic #5593).
 *
 * Read-only on purpose: rows are written at the mutation sites that produce them
 * (CoS task routes, agent feedback, on-demand trigger, settings save), never by
 * a client POST — an operator log a client can forge is not evidence of anything.
 *
 * Auth: no entry in `ALWAYS_PUBLIC_API_PATHS` and no `API_REGISTRY` public
 * prefix, so `authGate` covers these under the normal `/api/*` gate.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { listUserActions } from '../services/userActions.js';
import { userActionsListQuerySchema } from '../lib/userActionValidation.js';
import { USER_ACTION_ACTORS, USER_ACTION_TYPES } from '../lib/userActionTypes.js';

const router = Router();
const RANGE_HOURS = { '24h': 24, '7d': 7 * 24, '30d': 30 * 24 };

// GET /api/user-actions — newest-first slice of the ledger.
router.get('/', asyncHandler(async (req, res) => {
  const { range, ...query } = validateRequest(userActionsListQuerySchema, req.query);
  // Resolve the first page's window on the same machine that records the events.
  const now = Date.now();
  const dateWindow = range && {
    to: new Date(now).toISOString(),
    ...(range !== 'all' && { from: new Date(now - RANGE_HOURS[range] * 60 * 60 * 1000).toISOString() }),
  };
  const events = await listUserActions({
    ...query,
    ...dateWindow,
    // Query strings carry no booleans; absent stays absent so it means "either".
    success: query.success === undefined ? undefined : query.success === 'true',
  });
  res.json({
    events,
    filterOptions: { types: USER_ACTION_TYPES, actors: USER_ACTION_ACTORS },
    ...(dateWindow && { dateWindow }),
  });
}));

export default router;
