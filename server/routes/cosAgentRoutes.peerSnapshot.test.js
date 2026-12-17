/** GET /api/cos/agents as a paired peer or password-free remote caller: machine-local runs are withheld and no sweep runs; operators see all (#23946). */
import { describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

const agents = vi.hoisted(() => [
  { id: 'ok', status: 'running', taskId: 't1', metadata: {} },
  { id: 'sec', status: 'running', taskId: 't2', metadata: { analysisType: 'private-security-assessment' } },
  { id: 'local', status: 'running', taskId: 't3', metadata: { machineLocal: true } },
  { id: 'old', status: 'completed', taskId: 't4', metadata: { taskAnalysisType: 'private-security-assessment' } },
]);
vi.mock('../services/cos/cosAgentLifecycle.js', async original => ({ ...(await original()), getAgents: vi.fn(async () => agents) }));
const sweep = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../services/bootHookRegistry.js', async original => ({
  ...(await original()),
  requireCosOrphanRecoveryHandlers: () => ({ cleanupOrphanedAgents: sweep }),
}));
vi.mock('../services/cos/cosTaskStore.js', async original => ({
  ...(await original()),
  getTaskView: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } })),
}));

import cosAgentRoutes from './cosAgentRoutes.js';

const contexts = {
  peer: { enabled: true, authenticated: true, method: 'peer' },
  session: { enabled: true, authenticated: true, method: 'session' },
  open: { enabled: false, authenticated: false, method: null },
};
const appAs = (kind, address = '127.0.0.1') => {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: address });
    if (contexts[kind]) req.portosAuthContext = contexts[kind];
    next();
  });
  app.use('/api/cos', cosAgentRoutes);
  return app;
};
const ids = res => res.body.map(agent => agent.id);

describe('GET /api/cos/agents peer snapshot', () => {
  it('filters non-federatable agents for a peer, in both listing forms', async () => {
    expect(ids(await request(appAs('peer')).get('/api/cos/agents'))).toEqual(['ok']);
    expect(ids(await request(appAs('peer')).get('/api/cos/agents?active=1'))).toEqual(['ok']);
  });

  it('filters non-federatable agents and skips the dead-agent sweep for a password-free remote caller', async () => {
    const remote = appAs('open', '192.0.2.10');
    expect(ids(await request(remote).get('/api/cos/agents'))).toEqual(['ok']);
    expect(ids(await request(remote).get('/api/cos/agents?active=1'))).toEqual(['ok']);
    await new Promise(resolve => setImmediate(resolve));
    expect(sweep).not.toHaveBeenCalled();
  });

  it('keeps every local agent for operator sessions and sweeps for them', async () => {
    expect(ids(await request(appAs('session')).get('/api/cos/agents'))).toEqual(['ok', 'sec', 'local', 'old']);
    expect(ids(await request(appAs('open')).get('/api/cos/agents'))).toEqual(['ok', 'sec', 'local', 'old']);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalled());
  });
});
