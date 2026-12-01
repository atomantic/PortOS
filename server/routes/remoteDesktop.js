import express from '../lib/http/index.js';
import { asyncHandler, createServiceErrorMapper, ServerError } from '../lib/errorHandler.js';
import { remoteDesktopBroker } from '../services/remoteDesktop.js';

const router = express.Router();
const mapServiceError = createServiceErrorMapper({
  VNC_NOT_CONFIGURED: 409,
  REMOTE_DESKTOP_SESSION_REVOKED: 401,
});

router.get('/status', asyncHandler(async (req, res) => {
  const brokerStatus = await remoteDesktopBroker.status();
  const authEnabled = req.portosAuthContext?.enabled === true;
  res.json({
    ...brokerStatus,
    tailcatIngressSupported: true,
    available: brokerStatus.configured && authEnabled,
    requiresPortOSAuth: !authEnabled,
    setupCommand: 'npm run setup:remote-desktop',
  });
}));

router.post('/sessions', asyncHandler(async (req, res) => {
  if (req.portosAuthContext?.enabled !== true || req.portosAuthContext?.authenticated !== true) {
    throw new ServerError('Set an instance password in PortOS before enabling remote desktop sessions.', {
      status: 409,
      code: 'REMOTE_DESKTOP_REQUIRES_AUTH',
      severity: 'warning',
    });
  }
  const session = await remoteDesktopBroker.createSession(
    req.portosAuthContext?.sessionId ? { ownerSessionId: req.portosAuthContext.sessionId } : undefined,
  ).catch((err) => { throw mapServiceError(err); });
  res.status(201).json(session);
}));

export default router;
