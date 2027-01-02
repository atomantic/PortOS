import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';

vi.mock('../lib/fileCore.js', () => ({
  pathExists: vi.fn(),
}));

vi.mock('./cos/cosTaskStore.js', () => ({
  addTask: vi.fn(),
  getTaskView: vi.fn(),
}));

import { pathExists } from '../lib/fileCore.js';
import { addTask, getTaskView } from './cos/cosTaskStore.js';
import {
  PROJECT_SETUP_TASK_KIND,
  buildProjectSetupPrompt,
  findActiveProjectSetupTask,
  queueAppProjectSetup,
} from './appProjectSetup.js';

const BASE_APP = {
  id: 'app-sample',
  name: 'Sample App',
  repoPath: '/srv/sample-app',
  type: 'vite+express',
  contributionMode: 'origin',
  uiPort: 3000,
  apiPort: 3001,
  processes: [
    { name: 'sample-api', port: 3001, cwd: 'server', command: 'npm run dev', env: { SECRET_KEY: 'do-not-echo' } },
  ],
};

describe('buildProjectSetupPrompt', () => {
  it('covers repo docs, local Docker DB on 127.0.0.1, gitignored .env without external keys, PortOS launch specs, and start/verify', () => {
    const prompt = buildProjectSetupPrompt(BASE_APP, {
      notes: 'Use Docker MariaDB and skip Stripe',
      startAfterSetup: true,
    });

    expect(prompt).toContain('README.md');
    expect(prompt).toContain('INSTALL.md');
    expect(prompt).toContain('.env.example');
    expect(prompt).toContain('docker-compose*.yml');
    expect(prompt).toContain('127.0.0.1');
    expect(prompt).toContain('0600');
    expect(prompt).toContain('external third-party API keys');
    expect(prompt).toContain('PUT /api/apps/app-sample');
    expect(prompt).toContain('POST /api/apps/app-sample/start');
    expect(prompt).toContain('Use Docker MariaDB and skip Stripe');
    // Never echo raw env values into the prompt
    expect(prompt).not.toContain('do-not-echo');
  });

  it('enforces strict no-repo-mutation wording for collaborator and upstream repos', () => {
    for (const contributionMode of ['collaborator', 'upstream']) {
      const prompt = buildProjectSetupPrompt({ ...BASE_APP, contributionMode });
      expect(prompt).toContain('NEVER modify tracked repository files');
      expect(prompt).toContain('NEVER write `ecosystem.config.cjs`');
    }
  });

  it('omits the start/verify step when startAfterSetup is false or app is non-runnable', () => {
    const disabledPrompt = buildProjectSetupPrompt(BASE_APP, { startAfterSetup: false });
    expect(disabledPrompt).toContain('Do not start the app');
    expect(disabledPrompt).not.toContain('POST /api/apps/app-sample/start');

    const toolingPrompt = buildProjectSetupPrompt({ ...BASE_APP, type: 'tooling' }, { startAfterSetup: true });
    expect(toolingPrompt).toContain('Do not start the app');
    expect(toolingPrompt).not.toContain('POST /api/apps/app-sample/start');

    const iosPrompt = buildProjectSetupPrompt({ ...BASE_APP, type: 'ios-native' }, { startAfterSetup: true });
    expect(iosPrompt).toContain('Do not start the app');
  });
});

describe('queueAppProjectSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pathExists.mockResolvedValue(true);
    getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
    addTask.mockResolvedValue({
      id: 'task-setup-1',
      description: 'Project setup for Sample App',
      status: 'pending',
      metadata: { taskKind: PROJECT_SETUP_TASK_KIND, setupMode: 'basic', startAfterSetup: true },
    });
  });

  it('rejects PORTOS_APP_ID, archived apps, and missing repoPath', async () => {
    await expect(queueAppProjectSetup({ ...BASE_APP, id: PORTOS_APP_ID }))
      .rejects.toMatchObject({ status: 400, code: 'PORTOS_SELF_SETUP_NOT_SUPPORTED' });

    await expect(queueAppProjectSetup({ ...BASE_APP, archived: true }))
      .rejects.toMatchObject({ status: 400, code: 'APP_ARCHIVED' });

    pathExists.mockResolvedValueOnce(false);
    await expect(queueAppProjectSetup(BASE_APP))
      .rejects.toMatchObject({ status: 400, code: 'PATH_NOT_FOUND' });

    expect(addTask).not.toHaveBeenCalled();
  });

  it('rejects with 409 when a project-setup task is already pending or in_progress for the app', async () => {
    getTaskView.mockResolvedValueOnce({
      user: {
        tasks: [{
          id: 'existing-setup',
          status: 'in_progress',
          metadata: { app: BASE_APP.id, taskKind: PROJECT_SETUP_TASK_KIND },
        }],
      },
      cos: { tasks: [] },
    });

    await expect(queueAppProjectSetup(BASE_APP))
      .rejects.toMatchObject({ status: 409, code: 'PROJECT_SETUP_IN_FLIGHT' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('ignores completed setup tasks and tasks for other apps', async () => {
    getTaskView.mockResolvedValueOnce({
      user: {
        tasks: [
          { id: 'done-setup', status: 'completed', metadata: { app: BASE_APP.id, taskKind: PROJECT_SETUP_TASK_KIND } },
          { id: 'other-app', status: 'pending', metadata: { app: 'other-app', taskKind: PROJECT_SETUP_TASK_KIND } },
        ],
      },
      cos: { tasks: [] },
    });

    expect(await findActiveProjectSetupTask(BASE_APP.id)).toBeNull();
  });

  it('rejects with 409 when addTask reports a concurrent duplicate', async () => {
    addTask.mockResolvedValueOnce({ id: 'race-task', duplicate: true });

    await expect(queueAppProjectSetup(BASE_APP))
      .rejects.toMatchObject({ status: 409, code: 'PROJECT_SETUP_IN_FLIGHT' });
  });

  it('queues a user CoS task with non-worktree host flags and optional provider/model/notes', async () => {
    const task = await queueAppProjectSetup(BASE_APP, {
      notes: '  no API keys  ',
      providerId: 'claude-code',
      model: 'claude-sonnet-4-6',
      startAfterSetup: true,
    });

    expect(task.id).toBe('task-setup-1');
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      description: 'Project setup for Sample App',
      app: 'app-sample',
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      useWorktree: false,
      openPR: false,
      worktreeChangesExpected: false,
      reviewLoop: false,
      metadata: {
        taskKind: PROJECT_SETUP_TASK_KIND,
        setupMode: 'basic',
        startAfterSetup: true,
        setupNotes: 'no API keys',
      },
    }), 'user');
  });

  it('forces startAfterSetup to false for non-runnable app types', async () => {
    await queueAppProjectSetup({ ...BASE_APP, type: 'tooling' }, { startAfterSetup: true });

    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ startAfterSetup: false }),
    }), 'user');
  });
});
