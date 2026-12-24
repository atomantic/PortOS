/** GET /api/cos/agents by caller: without host control machine-local runs are withheld, no sweep runs and fields are projected (#23946, #26338). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

const agents = vi.hoisted(() => [
  { id: 'ok', status: 'running', taskId: 't1', metadata: {} },
  { id: 'sec', status: 'running', taskId: 't2', metadata: { analysisType: 'private-security-assessment' } },
  { id: 'local', status: 'running', taskId: 't3', metadata: { machineLocal: true } },
  { id: 'old', status: 'completed', taskId: 't4', metadata: { taskAnalysisType: 'private-security-assessment' } },
]);
vi.mock('../services/cos/cosAgentLifecycle.js', async original => ({
  ...(await original()), getAgents: vi.fn(async () => agents), getAgentRecord: vi.fn(async () => null),
}));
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
import { getAgentRecord } from '../services/cos/cosAgentLifecycle.js';
import { getTaskView } from '../services/cos/cosTaskStore.js';

const contexts = {
  peer: { enabled: true, authenticated: true, method: 'peer' },
  basic: { enabled: true, authenticated: true, method: 'basic' },
  session: { enabled: true, authenticated: true, method: 'session' },
  token: { enabled: true, authenticated: true, method: 'session', sessionLabel: 'cos-agent' },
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

  describe('record fields by caller', () => {
    const record = () => ({
      id: 'ok', status: 'running', taskId: 't1', startedAt: '2026-01-01T00:00:00.000Z', futureField: 'PRIVATE-new',
      metadata: {
        taskType: 'user', workspaceName: 'Example', model: 'example-model', futureField: 'PRIVATE-new',
        taskDescription: 'PRIVATE-task', taskSummary: 'PRIVATE-summary', jiraTicketId: 'PRIVATE-1',
        jiraTicketUrl: 'https://PRIVATE.example', injectedMemories: [{ preview: 'PRIVATE-memory' }],
        workspacePath: '/example/HOST-workspace', tuiCommand: 'HOST-wrapper claude',
        primaryCheckoutBaseline: { path: '/example/HOST-primary', head: 'abc123' },
        cleanupOutcomes: {
          '/example/HOST-posix': { path: '/example/HOST-posix', status: 'removed' },
          'C:\\HOST-drive': { status: 'removed' },
          '\\\\HOST-server\\share': { status: 'removed' },
          example: { status: 'held' },
        },
      },
      result: { success: false, duration: 5, error: 'PRIVATE-error', errorAnalysis: { message: 'PRIVATE-raw /example/HOST-raw' } },
    });
    const read = async (app, url) => {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      return res.body[0];
    };

    beforeEach(() => { agents[0] = record(); });

    it.each(['/api/cos/agents', '/api/cos/agents?active=1'])('gives another device only the allowlisted fields of %s', async (url) => {
      const body = await read(appAs('open', '192.0.2.10'), url);
      expect(body).toEqual({
        id: 'ok', status: 'running', taskId: 't1', startedAt: '2026-01-01T00:00:00.000Z',
        metadata: { taskType: 'user', workspaceName: 'Example', model: 'example-model' },
        result: { success: false, duration: 5 },
      });
    });

    it.each(['peer', 'basic'])('gives a %s caller the task text without a path in a value or a key', async (kind) => {
      const body = await read(appAs(kind), '/api/cos/agents?active=1');
      expect(body.status).toBe('running');
      expect(body.metadata.taskDescription).toBe('PRIVATE-task');
      expect(body.metadata.cleanupOutcomes).toEqual({ example: { status: 'held' } });
      expect(JSON.stringify(body.metadata)).not.toContain('HOST-');
    });

    it.each(['session', 'token', 'open'])('gives a %s caller with host control the full record', async (kind) => {
      expect(await read(appAs(kind), '/api/cos/agents')).toEqual(record());
    });

    it('projects the archived cleanup owner the active list adds', async () => {
      const { metadata, result } = record();
      getTaskView.mockResolvedValueOnce({
        user: { tasks: [{ id: 't9', status: 'in_progress', metadata: { retryPendingCleanup: 'archived' } }] },
        cos: { tasks: [] },
      });
      getAgentRecord.mockResolvedValueOnce({ id: 'archived', taskId: 't9', status: 'completed', metadata, result });
      const res = await request(appAs('open', '192.0.2.10')).get('/api/cos/agents?active=1');
      const archived = res.body.find(agent => agent.id === 'archived');
      expect(archived.deliveryPending).toBe(true);
      expect(JSON.stringify(archived)).not.toMatch(/PRIVATE|HOST-/);
    });
  });
});
