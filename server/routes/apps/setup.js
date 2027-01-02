/**
 * Agent-driven project setup route for managed apps.
 *
 *   POST /:id/setup → 201 { success: true, task }
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { appProjectSetupSchema } from '../../lib/appValidation.js';
import { queueAppProjectSetup } from '../../services/appProjectSetup.js';
import { logAction } from '../../services/history.js';
import { loadApp } from './shared.js';

const router = Router();

router.post('/:id/setup', loadApp, asyncHandler(async (req, res) => {
  const options = validateRequest(appProjectSetupSchema, req.body ?? {});
  const app = req.loadedApp;
  const task = await queueAppProjectSetup(app, options);
  await logAction('project-setup', app.id, app.name, {
    taskId: task.id,
    startAfterSetup: task.metadata?.startAfterSetup ?? options.startAfterSetup,
  }, true);
  res.status(201).json({ success: true, task });
}));

export default router;
