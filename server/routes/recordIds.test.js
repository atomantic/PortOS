import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { PATHS } from '../lib/fileUtils.js';
import { cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';
import agentPersonalities from './agentPersonalities.js';
import appCrud from './apps/crud.js';
import appTaskTypes from './apps/taskTypes.js';
import automationSchedules from './automationSchedules.js';
import cosSchedules from './cosScheduleRoutes.js';
import genome from './genome.js';
import platformAccounts from './platformAccounts.js';
import socialAccounts from './socialAccounts.js';
import workspaceContexts from './workspaceContexts.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-record-ids-') });
});
vi.mock('../services/instances.js', async (importOriginal) => {
  const { mockNoPeers } = await import('../lib/mockPathsDataRoot.js');
  return mockNoPeers(await importOriginal());
});
vi.mock('../services/sharing/peerSync.js', async () => {
  const { mockNoPeerSync } = await import('../lib/mockPathsDataRoot.js');
  return mockNoPeerSync();
});
vi.mock('../services/history.js', () => ({ logAction: vi.fn() }));
vi.mock('../services/userActionScheduleLog.js', () => ({ logCosScheduleUpdate: vi.fn() }));
vi.mock('../services/cos/cosTaskStore.js', async (importOriginal) => ({
  ...await importOriginal(),
  getAllTasks: async () => ({ user: { tasks: [] }, cos: { tasks: [] } }),
}));

const ID = 'fixture-record';
const ABSENT_IDS = ['__proto__', 'constructor', 'toString', 'missing-record'];

async function seed(file, data) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

const app = express();
app.use(express.json());
app.use('/api/digital-twin/social-accounts', socialAccounts);
app.use('/api/apps', appCrud);
app.use('/api/apps', appTaskTypes);
app.use('/api/agents/personalities', agentPersonalities);
app.use('/api/agents/schedules', automationSchedules);
app.use('/api/agents/platform-accounts', platformAccounts);
app.use('/api/meatspace/genome', genome);
app.use('/api/workspace-contexts', workspaceContexts);
app.use('/api/cos', cosSchedules);
app.use(errorMiddleware);

beforeAll(async () => {
  await Promise.all([
    seed(join(PATHS.digitalTwin, 'social-accounts.json'), { accounts: { [ID]: { platform: 'github', username: 'fixture' } } }),
    seed(join(PATHS.data, 'apps.json'), { apps: { [ID]: { name: 'Fixture', type: 'web' } } }),
    seed(join(PATHS.agentPersonalities, 'agents.json'), { agents: { [ID]: { name: 'Fixture' } } }),
    seed(join(PATHS.agentPersonalities, 'accounts.json'), { accounts: { [ID]: { platform: 'moltbook', status: 'pending', credentials: {} } } }),
    seed(join(PATHS.agentPersonalities, 'schedules.json'), { schedules: { [ID]: { action: { type: 'post' }, enabled: false } } }),
    seed(join(PATHS.meatspace, 'epigenetic.json'), { interventions: { [ID]: { name: 'Fixture', logs: [] } } }),
    seed(join(PATHS.cos, 'task-schedule.json'), { version: 2, tasks: { [ID]: { type: 'on-demand', enabled: false } }, executions: {} }),
    seed(join(PATHS.meatspace, 'genome.json'), { uploaded: true, savedMarkers: { [ID]: { notes: 'Original' } } }),
  ]);
});

afterAll(cleanupTempDataRoots);

function route(method, path, body) {
  return id => {
    const call = request(app)[method](path.replace(':id', encodeURIComponent(id)));
    return body === undefined ? call : call.send(body);
  };
}

function expectMissingRecords(send, code) {
  it.each(ABSENT_IDS)('returns 404 for %s without modifying the prototype', async id => {
    const response = await send(id);
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect({}.updatedAt).toBeUndefined();
    expect(response.status).toBe(404);
    expect(response.body.code).toBe(code);
  });
}

describe.each([
  ['social account update', route('put', '/api/digital-twin/social-accounts/:id', { notes: 'Updated' }), { notes: 'Updated' }],
  ['app update', route('put', '/api/apps/:id', { name: 'Updated' }), { name: 'Updated' }],
  ['app archive', route('post', '/api/apps/:id/archive'), { archived: true }],
  ['app unarchive', route('post', '/api/apps/:id/unarchive'), { archived: false }],
  ['app quality schedule', route('post', '/api/apps/:id/quality-schedule/apply', { taskTypes: [] }), { success: true }],
  ['agent personality', route('put', '/api/agents/personalities/:id', { name: 'Updated' }), { name: 'Updated' }],
  ['platform account claim', route('post', '/api/agents/platform-accounts/:id/claim'), { status: 'active' }],
  ['workspace context', route('post', '/api/workspace-contexts/:id/save'), { appId: ID }],
  ['automation schedule', route('put', '/api/agents/schedules/:id', { enabled: false }), { enabled: false }],
  ['epigenetic intervention', route('put', '/api/meatspace/genome/epigenetic/:id', { notes: 'Updated' }), { notes: 'Updated' }, 'INTERVENTION_NOT_FOUND'],
  ['saved marker', route('put', '/api/meatspace/genome/markers/:id/notes', { notes: 'Updated' }), { notes: 'Updated' }, 'MARKER_NOT_FOUND'],
])('%s', (_name, send, expected, code = 'NOT_FOUND') => {
  expectMissingRecords(send, code);
  it('updates an existing record', async () => {
    const response = await send(ID);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject(expected);
  });
});

describe('CoS task schedule', () => {
  const send = route('put', '/api/cos/schedule/task/:id', { description: 'Updated' });
  expectMissingRecords(send, 'NOT_FOUND');
  it.each(['security', ID])('updates a known task type (%s)', async id => {
    const response = await send(id);
    expect(response.status).toBe(200);
    expect(response.body.interval.description).toBe('Updated');
  });
});

describe.each(['get', 'delete'])('social account %s', method => {
  expectMissingRecords(route(method, '/api/digital-twin/social-accounts/:id'), 'NOT_FOUND');
});
