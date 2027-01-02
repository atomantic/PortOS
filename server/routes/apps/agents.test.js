import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import agentRoutes from './agents.js';

vi.mock('../../services/apps.js', () => ({
  getAppById: vi.fn(),
}));
vi.mock('../../services/cos/cosAgentLifecycle.js', () => ({
  getAgents: vi.fn(),
}));
vi.mock('../../services/cos/cosAgentIndex.js', () => ({
  getAgentDates: vi.fn(),
  selectArchivedCompletions: vi.fn(),
  readArchivedAgentMetadata: vi.fn(),
}));

import * as appsService from '../../services/apps.js';
import { getAgentDates, readArchivedAgentMetadata, selectArchivedCompletions } from '../../services/cos/cosAgentIndex.js';
import { getAgents } from '../../services/cos/cosAgentLifecycle.js';

const APP = { id: 'app-001', name: 'Widget' };

const agentFor = (id, overrides = {}) => ({
  id,
  status: 'completed',
  output: [{ line: 'a transcript line' }],
  metadata: { taskApp: APP.id, taskDescription: 'Fix the widget' },
  ...overrides,
});

describe('GET /api/apps/:id/agents', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use('/api/apps', agentRoutes);
    vi.clearAllMocks();
    appsService.getAppById.mockResolvedValue(APP);
    getAgents.mockResolvedValue([]);
    getAgentDates.mockResolvedValue([]);
    selectArchivedCompletions.mockResolvedValue([]);
    readArchivedAgentMetadata.mockImplementation(async () => null);
  });

  // Archived fixture: the projection selects ids, metadata is read per returned row only.
  const archive = (...agentList) => {
    selectArchivedCompletions.mockResolvedValue(agentList.map(a => ({ id: a.id, day: '2026-07-13', projection: {} })));
    readArchivedAgentMetadata.mockImplementation(async (_day, id) => agentList.find(a => a.id === id) || null);
  };

  // This response carries up to 500 records; shipping each one's transcript and
  // whole pasted-prompt description is the same payload problem the CoS Agents
  // tab had. The table here renders the description as a clamped link label and
  // never reuses the text, so the bounded copy is all it needs.
  it('projects the combined list: no transcripts, bounded descriptions', async () => {
    const long = 'Refactor the queue. '.repeat(5000);
    getAgents.mockResolvedValue([agentFor('agent-running', { status: 'running' })]);
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 1 }]);
    archive(agentFor('agent-done', { metadata: { taskApp: APP.id, taskDescription: long } }));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBe(200);
    expect(response.body.agents).toHaveLength(2);
    expect(response.body.agents.every(a => !('output' in a))).toBe(true);
    const archived = response.body.agents.find(a => a.id === 'agent-done');
    expect(archived.metadata.taskDescription.length).toBeLessThan(long.length);
    expect(archived.metadata.taskDescriptionTruncated).toBe(true);
    // The summary counts still read the real statuses, not the projection.
    expect(response.body.summary).toMatchObject({ total: 2, running: 1, succeeded: 1 });
  });

  it('reads metadata only for the rows needed to fill the limit, selecting by this app', async () => {
    const many = Array.from({ length: 6 }, (_, n) => agentFor(`agent-${n}`));
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 6 }]);
    archive(...many);

    const response = await request(app).get('/api/apps/app-001/agents?limit=2');

    expect(response.body.agents.map(a => a.id)).toEqual(['agent-0', 'agent-1']);
    expect(selectArchivedCompletions).toHaveBeenCalledWith(expect.objectContaining({ app: APP.id }));
    expect(readArchivedAgentMetadata).toHaveBeenCalledTimes(2);
  });

  it('reports a failed running-agent read as an error, not an empty 200', async () => {
    getAgents.mockRejectedValue(new Error('database unreachable'));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.agents).toBeUndefined();
  });

  it('reports a failed archive-day read as an error, not an empty 200', async () => {
    getAgentDates.mockRejectedValue(new Error('database unreachable'));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.agents).toBeUndefined();
  });

  it('reports a failed archive selection as an error, not an empty 200', async () => {
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 1 }]);
    selectArchivedCompletions.mockRejectedValue(new Error('database unreachable'));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.agents).toBeUndefined();
  });

  it('answers 200 with zero totals when the app has no agent runs', async () => {
    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ agents: [], summary: { total: 0, available: 0, running: 0, succeeded: 0, failed: 0 } });
  });

  it('skips one unreadable archived record and returns the rest', async () => {
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 2 }]);
    selectArchivedCompletions.mockResolvedValue([
      { id: 'broken', day: '2026-07-13', projection: {} },
      { id: 'good', day: '2026-07-13', projection: {} },
    ]);
    readArchivedAgentMetadata.mockImplementation(async (_day, id) => {
      if (id === 'broken') throw new Error('unreadable record');
      return agentFor('good', { completedAt: '2026-07-13T10:00:00Z', result: { success: true } });
    });

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.status).toBe(200);
    expect(response.body.agents.map(a => a.id)).toEqual(['good']);
    expect(response.body.summary).toMatchObject({ total: 1, succeeded: 1 });
  });

  it('counts a completed run by result.success, skips handoffs, and orders running first then newest', async () => {
    getAgents.mockResolvedValue([
      agentFor('old-ok', { completedAt: '2026-07-12T10:00:00Z', result: { success: true } }),
      agentFor('run', { status: 'running', startedAt: '2026-07-01T00:00:00Z' }),
    ]);
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 3 }]);
    archive(
      agentFor('new-bad', { completedAt: '2026-07-13T10:00:00Z', result: { success: false } }),
      agentFor('swap', { completedAt: '2026-07-13T11:00:00Z', result: { success: false, resumed: true } }),
      agentFor('parked', { completedAt: '2026-07-13T09:00:00Z', result: { success: false, awaitingGithubCi: true } }),
    );

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.body.agents.map(a => a.id)).toEqual(['run', 'swap', 'new-bad', 'parked', 'old-ok']);
    expect(response.body.summary).toMatchObject({ running: 1, succeeded: 1, failed: 1 });
  });

  it('returns every live agent past the limit and fills finished rows newest first', async () => {
    const done = (id, day) => agentFor(id, { completedAt: `2026-07-${day}T00:00:00Z` });
    const live = (id, status, day) => agentFor(id, { status, startedAt: `2026-07-${day}T00:00:00Z` });
    getAgents.mockResolvedValue([
      done('done-old', '01'),
      done('done-new', '03'),
      done('done-mid', '02'),
      live('run-old', 'running', '04'),
      live('spawn', 'spawning', '06'),
      live('run-new', 'running', '05'),
      live('run-new', 'running', '05'),
    ]);
    const ids = async (limit) => {
      const { body } = await request(app).get(`/api/apps/app-001/agents?limit=${limit}`);
      expect(body.summary.running).toBe(3);
      return body.agents.map(a => a.id);
    };

    expect(await ids(2)).toEqual(['spawn', 'run-new', 'run-old']);
    expect(await ids(5)).toEqual(['spawn', 'run-new', 'run-old', 'done-new', 'done-mid']);
  });

  it('reports every run in the window as available, beyond the rows shown', async () => {
    const many = Array.from({ length: 6 }, (_, n) => agentFor(`agent-${n}`));
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 6 }]);
    archive(...many);

    const response = await request(app).get('/api/apps/app-001/agents?limit=2');

    expect(response.body.agents).toHaveLength(2);
    expect(response.body.summary).toMatchObject({ total: 2, available: 6 });
  });

  it('reports available equal to total when every run fits under the limit', async () => {
    getAgents.mockResolvedValue([agentFor('agent-running', { status: 'running' })]);
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 1 }]);
    archive(agentFor('agent-done'));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.body.summary).toMatchObject({ total: 2, available: 2 });
  });

  it('counts an agent that is both live and archived once in available', async () => {
    getAgents.mockResolvedValue([agentFor('shared', { status: 'running' })]);
    getAgentDates.mockResolvedValue([{ date: '2026-07-13', count: 2 }]);
    selectArchivedCompletions.mockResolvedValue([
      { id: 'shared', day: '2026-07-13', projection: {} },
      { id: 'only-archived', day: '2026-07-13', projection: {} },
    ]);
    readArchivedAgentMetadata.mockImplementation(async (_day, id) => agentFor(id));

    const response = await request(app).get('/api/apps/app-001/agents');

    expect(response.body.agents.map(a => a.id).sort()).toEqual(['only-archived', 'shared']);
    expect(response.body.summary).toMatchObject({ total: 2, available: 2 });
  });
});
