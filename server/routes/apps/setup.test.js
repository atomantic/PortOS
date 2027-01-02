import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { isHostControlRoute } from '../../lib/hostControlRoutes.js';
import setupRoutes from './setup.js';
import { getAppById } from '../../services/apps.js';
import { queueAppProjectSetup } from '../../services/appProjectSetup.js';
import { logAction } from '../../services/history.js';

vi.mock('../../services/apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../../services/appProjectSetup.js', () => ({ queueAppProjectSetup: vi.fn() }));
vi.mock('../../services/history.js', () => ({ logAction: vi.fn() }));

const APP_FIXTURE = {
  id: 'app-1',
  name: 'Example App',
  repoPath: '/srv/example-app',
  type: 'express',
};

describe('POST /api/apps/:id/setup', () => {
  let app;

  beforeEach(() => {
    vi.resetAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/apps', setupRoutes);
    app.use(errorMiddleware);

    getAppById.mockResolvedValue(APP_FIXTURE);
    logAction.mockResolvedValue(undefined);
    queueAppProjectSetup.mockResolvedValue({
      id: 'task-setup-42',
      description: 'Project setup for Example App',
      status: 'pending',
      metadata: { taskKind: 'project-setup', setupMode: 'basic', startAfterSetup: true },
    });
  });

  it('is covered by host-control route policy for operator/delegated auth', () => {
    expect(isHostControlRoute('POST', '/api/apps/app-1/setup')).toBe(true);
  });

  it('queues project setup with defaults and returns 201', async () => {
    const res = await request(app).post('/api/apps/app-1/setup').send({});

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      success: true,
      task: { id: 'task-setup-42' },
    });
    expect(queueAppProjectSetup).toHaveBeenCalledWith(APP_FIXTURE, {
      notes: undefined,
      providerId: undefined,
      model: undefined,
      startAfterSetup: true,
    });
    expect(logAction).toHaveBeenCalledWith('project-setup', 'app-1', 'Example App', {
      taskId: 'task-setup-42',
      startAfterSetup: true,
    }, true);
  });

  it('accepts trimmed notes, providerId, model, and startAfterSetup=false', async () => {
    const res = await request(app).post('/api/apps/app-1/setup').send({
      notes: '  use Docker MariaDB  ',
      providerId: 'claude-code',
      model: 'claude-sonnet-4-6',
      startAfterSetup: false,
    });

    expect(res.status).toBe(201);
    expect(queueAppProjectSetup).toHaveBeenCalledWith(APP_FIXTURE, {
      notes: 'use Docker MariaDB',
      providerId: 'claude-code',
      model: 'claude-sonnet-4-6',
      startAfterSetup: false,
    });
  });

  it('rejects notes longer than 1000 characters or invalid providerId with 400', async () => {
    const longNotes = await request(app).post('/api/apps/app-1/setup').send({
      notes: 'a'.repeat(1001),
    });
    expect(longNotes.status).toBe(400);

    const badProvider = await request(app).post('/api/apps/app-1/setup').send({
      providerId: 'claude.cli@anthropic',
    });
    expect(badProvider.status).toBe(400);
    expect(queueAppProjectSetup).not.toHaveBeenCalled();
  });

  it('returns 404 when app does not exist', async () => {
    getAppById.mockResolvedValueOnce(null);

    const res = await request(app).post('/api/apps/missing-app/setup').send({});
    expect(res.status).toBe(404);
    expect(queueAppProjectSetup).not.toHaveBeenCalled();
  });

  it('propagates 409 conflict when a setup task is already in flight', async () => {
    queueAppProjectSetup.mockRejectedValueOnce(new ServerError('Already running', {
      status: 409,
      code: 'PROJECT_SETUP_IN_FLIGHT',
    }));

    const res = await request(app).post('/api/apps/app-1/setup').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROJECT_SETUP_IN_FLIGHT');
  });
});
