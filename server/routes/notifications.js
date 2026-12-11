/**
 * Notifications API Routes
 */

import { Router } from '../lib/http/index.js';
import * as notifications from '../services/notifications.js';
import { validateRequest } from '../lib/validateRequest.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { listNotificationsQuerySchema } from '../lib/notificationValidation.js';

const router = Router();

// GET /api/notifications - List all notifications
router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(listNotificationsQuerySchema, req.query);
  const read = query.includeCount ? notifications.getNotificationSnapshot : notifications.getNotifications;
  const result = await read({
    type: query.type,
    unreadOnly: query.unreadOnly === 'true',
    limit: query.limit
  });
  res.json(result);
}));

// Operator-only: the URL carries an opaque ID, never the private prompt.
router.get('/render-proposal/:id', asyncHandler(async (req, res) => {
  const { assertHostControl } = await import('../services/authGate.js');
  assertHostControl(req);
  if (req.portosAuthContext?.sessionLabel != null) {
    throw new ServerError('Render proposals require an operator session.', { status: 403, code: 'USER_APPROVAL_REQUIRED' });
  }
  const { getMindRenderProposal } = await import('../services/persistent/mindRenderProposals.js');
  res.setHeader('Cache-Control', 'no-store');
  res.json(await getMindRenderProposal(req.params.id));
}));

// GET /api/notifications/count - Get unread count
router.get('/count', asyncHandler(async (req, res) => {
  const count = await notifications.getUnreadCount();
  res.json({ count });
}));

// POST /api/notifications/:id/read - Mark as read
router.post('/:id/read', asyncHandler(async (req, res) => {
  const result = await notifications.markAsRead(req.params.id);
  if (!result.success) {
    throw new ServerError(result.error, { status: 404 });
  }
  res.json(result);
}));

// POST /api/notifications/read-all - Mark all as read
router.post('/read-all', asyncHandler(async (req, res) => {
  const result = await notifications.markAllAsRead();
  res.json(result);
}));

// DELETE /api/notifications/:id - Remove a notification
router.delete('/:id', asyncHandler(async (req, res) => {
  const result = await notifications.removeNotification(req.params.id);
  if (!result.success) {
    throw new ServerError(result.error, { status: 404 });
  }
  res.json(result);
}));

// DELETE /api/notifications - Clear all notifications
router.delete('/', asyncHandler(async (req, res) => {
  const result = await notifications.clearAll();
  res.json(result);
}));

export default router;
