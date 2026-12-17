/** GET /api/cos/agents as a paired peer: machine-local runs are withheld, operators see all. */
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
vi.mock('../services/bootHookRegistry.js', async original => ({
  ...(await original()),
  requireCosOrphanRecoveryHandlers: () => ({ cleanupOrphanedAgents: async () => {} }),
}));
vi.mock('../services/cos/cosTaskStore.js', async original => ({
  ...(await original()),
  getTaskView: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } })),
}));

import cosAgentRoutes from './cosAgentRoutes.js';

const appAs = (method) => {
  const app = express();
  app.use((req, _res, next) => { if (method) req.portosAuthContext = { method, authenticated: true }; next(); });
  app.use('/api/cos', cosAgentRoutes);
  return app;
};
const ids = res => res.body.map(agent => agent.id);

describe('GET /api/cos/agents peer snapshot', () => {
  it('filters non-federatable agents for a peer, in both listing forms', async () => {
    expect(ids(await request(appAs('peer')).get('/api/cos/agents'))).toEqual(['ok']);
    expect(ids(await request(appAs('peer')).get('/api/cos/agents?active=1'))).toEqual(['ok']);
  });

  it('keeps every local agent for operator sessions', async () => {
    expect(ids(await request(appAs('session')).get('/api/cos/agents'))).toEqual(['ok', 'sec', 'local', 'old']);
    expect(ids(await request(appAs(null)).get('/api/cos/agents'))).toEqual(['ok', 'sec', 'local', 'old']);
  });
});
