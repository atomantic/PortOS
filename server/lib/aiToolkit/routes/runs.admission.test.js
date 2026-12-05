import { afterEach, expect, it, vi } from 'vitest';
import express from '../../http/index.js';
import { toolkitRouteOptions } from '../../../test/helpers/testRouteOptions.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMaintenanceAdmission } from '../../maintenanceAdmission.js';
import { closeLoopbackServer, startLoopbackServer } from '../../testHelper.js';
import { createRunsRoutes } from './runs.js';

const roots = [];
const servers = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeLoopbackServer));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('retains admission after an HTTP disconnect until handler completion and child transfer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'run-admission-')); roots.push(root);
  const gate = createMaintenanceAdmission(root);
  let created; let child; let createCalled; let disconnected;
  const pending = new Promise(resolve => { created = resolve; });
  const reachedCreate = new Promise(resolve => { createCalled = resolve; });
  const closed = new Promise(resolve => { disconnected = resolve; });
  const runner = {
    createRun: () => { createCalled(); return pending; },
    executeApiRun: vi.fn(() => {
      child = gate.admit('api-run', 'example-run', { continuation: true });
      return Promise.resolve('example-run');
    }),
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { res.on('close', disconnected); next(); });
  app.use('/api/runs', createRunsRoutes(runner, {
    ...toolkitRouteOptions,
    withRunAdmission: handler => (req, res) => gate.run('manual-run', 'Runs', () => handler(req, res)),
  }));
  const server = await startLoopbackServer(app);
  servers.push(server);

  const body = JSON.stringify({ providerId: 'example', prompt: 'Example thought' });
  const client = httpRequest({
    host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/runs', agent: false,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  });
  client.on('error', () => {});
  client.end(body);

  await reachedCreate;
  gate.begin({ reason: 'Work', owner: 'Operator' });
  client.destroy();
  await closed;
  expect(gate.status().state).toBe('draining');
  expect(runner.executeApiRun).not.toHaveBeenCalled();

  created({ runId: 'example-run', provider: { type: 'api' }, metadata: {} });
  await vi.waitFor(() => expect(runner.executeApiRun).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(gate.status().blockers.map(op => op.kind)).toEqual(['api-run']));
  await child.finish();
  expect(gate.status().state).toBe('ready');
});
