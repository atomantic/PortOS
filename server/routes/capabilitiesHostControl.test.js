import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

// The real authGate + hostControlRouteGate on a password-free install.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyRequestSession: vi.fn(async ({ headers }) => auth.enabled && headers?.authorization === 'Bearer example-agent-session'),
  verifyRequestSessionIdentity: vi.fn(async ({ headers }) => (auth.enabled && headers?.authorization === 'Bearer example-agent-session'
    ? { kind: 'session', sessionId: 'example-agent-session', label: 'agent' }
    : null)),
}));

const snapshot = vi.hoisted(() => ({
  getCapabilitiesSnapshot: vi.fn(async () => ({ capabilities: [] })),
}));
vi.mock('../services/capabilitiesSnapshot.js', () => snapshot);
vi.mock('../services/gettingStarted.js', () => ({ getGettingStarted: vi.fn(async () => ({ steps: [] })) }));

import { authGate, hostControlRouteGate } from '../services/authGate.js';
import capabilitiesRoutes from './capabilities.js';

const buildGatedApp = (remoteAddress) => {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
    next();
  });
  app.use(authGate);
  app.use(hostControlRouteGate);
  app.use('/api/capabilities', capabilitiesRoutes);
  app.use(errorMiddleware);
  return app;
};

const paths = ['/api/capabilities', '/api/capabilities/getting-started'];

describe('host-control gate on setup capabilities (#24418)', () => {
  beforeEach(() => {
    auth.enabled = false;
    vi.clearAllMocks();
  });

  it('refuses a remote password-free caller without probing the host', async () => {
    for (const path of paths) {
      const response = await request(buildGatedApp('192.0.2.10')).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    }
    expect(snapshot.getCapabilitiesSnapshot).not.toHaveBeenCalled();
  });

  it('refuses a managed-app credential even over loopback', async () => {
    const response = await request(buildGatedApp('127.0.0.1')).get('/api/capabilities').set('Authorization', 'Bearer mu1_example');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(snapshot.getCapabilitiesSnapshot).not.toHaveBeenCalled();
  });

  it('keeps a local password-free caller able to read setup', async () => {
    const response = await request(buildGatedApp('127.0.0.1')).get('/api/capabilities');
    expect(response.status).toBe(200);
    expect(snapshot.getCapabilitiesSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps a delegated PORTOS_API_TOKEN session able to read setup', async () => {
    auth.enabled = true;
    const response = await request(buildGatedApp('192.0.2.10')).get('/api/capabilities').set('Authorization', 'Bearer example-agent-session');
    expect(response.status).toBe(200);
  });
});
