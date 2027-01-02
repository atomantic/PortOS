/**
 * Permission requests end to end with synthetic data: the real Claude hook process, the HTTP routes, the
 * file-backed store, a real Git checkout, and the finalization hold and resume brief built from them.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { markRemoteServer } from '../lib/requestOrigin.js';

const { agents, tasks, apps, hold, notify } = vi.hoisted(() => ({
  agents: new Map(),
  tasks: new Map(),
  apps: new Map([['example-app', { id: 'example-app', name: 'Example App' }]]),
  hold: vi.fn(),
  notify: { add: vi.fn(async () => ({})), remove: vi.fn(async () => ({})) },
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-permissions-') }));
vi.mock('../services/shell.js', () => ({ holdSessionInput: hold }));
vi.mock('../services/notifications.js', () => ({ addNotificationOnce: notify.add, removeByMetadata: notify.remove }));
vi.mock('../services/apps.js', () => ({ getAppById: async (id) => apps.get(id) ?? null }));
vi.mock('../services/cos/cosTaskStore.js', () => ({ getTaskById: async (id) => tasks.get(id) ?? null }));
vi.mock('../services/cos/cosAgentLifecycle.js', () => ({
  getAgentRecord: async (id) => agents.get(id) ?? null,
  updateAgent: async (id, { metadata }) => { Object.assign(agents.get(id).metadata, metadata); },
}));

const { default: permissionRoutes } = await import('./cosPermissionRoutes.js');
const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const service = await import('../services/cos/cosPermissionRequests.js');
const { updatePermissionRequest } = await import('../services/cos/cosPermissionRepository.js');
const { activeAgents } = await import('../services/agent/agentState.js');
const { buildImprovementDedupSets } = await import('../services/cos/cosImprovementTasks.js');
const { clearedRetryHoldMetadata } = await import('../lib/taskRetryHold.js');
const { buildNotificationMessage } = await import('../lib/telegramMessage.js');

const HOOK = join(import.meta.dirname, '../lib/agentPermissionHook/claude/permissionRequest.mjs');
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { encoding: 'utf8' }).trim();
let repo;
let server;
let base;
const OPERATOR = { enabled: false, method: 'none' };
const AGENT = { enabled: true, authenticated: true, method: 'session', sessionLabel: 'agent' };
let authContext = OPERATOR;
let count = 0;

beforeAll(async () => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'portos-permission-repo-')));
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'finished step');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.portosAuthContext = authContext; next(); });
  app.use('/api/cos', permissionRoutes);
  app.use(errorMiddleware);
  server = createServer(app);
  await new Promise(done => { server.listen(0, '127.0.0.1', done); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise(done => { server.close(done); });
  rmSync(repo, { recursive: true, force: true });
  await cleanupTempDataRoots();
});
beforeEach(() => { authContext = OPERATOR; activeAgents.clear(); });

async function startRun() {
  const agentId = `agent-example-${count += 1}`;
  const taskId = `sys-example-${count}`;
  agents.set(agentId, { id: agentId, taskId, status: 'running', metadata: { workspacePath: repo, tuiSessionId: `session-${count}`, app: 'example-app', runId: `run-${count}` } });
  const env = await service.issuePermissionChannel(agentId);
  const onPermissionRequest = vi.fn();
  activeAgents.set(agentId, { onPermissionRequest });
  return { agentId, taskId, env, onPermissionRequest };
}
const call = async (path, body) => {
  const response = await fetch(`${base}/api/cos/permission-requests${path}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};
const envelope = (run, overrides = {}) => ({
  agentId: run.agentId, channel: run.env.PORTOS_PERMISSION_CHANNEL, invocationId: crypto.randomUUID(), event: 'PermissionRequest',
  sessionId: 'session-example', promptId: 'prompt-1', cwd: repo, toolName: 'Bash', toolInput: { command: 'curl https://example.com/data' },
  inputHash: 'a'.repeat(64), ...overrides,
});
const poll = (run, id, { channel, invocationId }) => call(`/${id}/poll`, { agentId: run.agentId, channel, invocationId });
const listed = async (run) => (await call('')).body.requests.find(request => request.agentId === run.agentId);

function runHook(run, payload) {
  const child = spawn(process.execPath, [HOOK], { env: { PATH: process.env.PATH, ...run.env, PORTOS_PERMISSION_URL: base } });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'session-example', prompt_id: 'prompt-1', cwd: repo, ...payload }));
  return new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', () => done(JSON.parse(stdout).hookSpecificOutput.decision));
  });
}

describe('Claude permission hook', () => {
  it('waits for the operator and applies only their answer to that exact request', async () => {
    const [allowed, denied, planning] = [await startRun(), await startRun(), await startRun()];
    const answers = Promise.all([
      runHook(allowed, { tool_name: 'Bash', tool_input: { command: 'curl https://example.com/data', description: 'Fetch fixture' } }),
      runHook(denied, { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }),
      runHook(planning, { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Merge now?' }] } }),
    ]);
    await vi.waitFor(async () => { expect(await listed(allowed)).toBeTruthy(); expect(await listed(denied)).toBeTruthy(); }, { timeout: 10_000, interval: 50 });
    const first = await listed(allowed);
    expect(first).toMatchObject({ live: true, operation: 'curl https://example.com/data', taskId: allowed.taskId, operatorCanAllow: true });
    expect(first.advice.necessity).toContain('Fetch fixture');
    const second = await listed(denied);
    expect(second.advice.recommendation).toMatch(/^Deny/);
    expect((await call(`/${first.id}/decision`, { decision: 'allow-once', fingerprint: first.fingerprint })).status).toBe(200);
    expect((await call(`/${second.id}/decision`, { decision: 'deny', fingerprint: second.fingerprint })).status).toBe(200);

    const [allow, deny, choice] = await answers;
    expect(allow).toEqual({ behavior: 'allow' });
    expect(deny).toMatchObject({ behavior: 'deny', message: expect.stringContaining('operator denied') });
    // A planning choice is answered without the operator and grants nothing.
    expect(choice).toMatchObject({ behavior: 'deny', message: expect.stringContaining('not a permission grant') });
    expect(await listed(planning)).toBeUndefined();
  }, 20_000);

  it('declines when PortOS refuses the run', async () => {
    const run = await startRun();
    run.env.PORTOS_PERMISSION_CHANNEL = 'f'.repeat(64);
    expect(await runHook(run, { tool_name: 'Bash', tool_input: { command: 'curl https://example.com' } })).toMatchObject({ behavior: 'deny' });
  });
});

describe('permission decisions', () => {
  it('holds PortOS input while a request is open and releases it once the answer is delivered, once', async () => {
    const run = await startRun();
    const input = envelope(run);
    const { body: opened } = await call('', input);
    expect(opened).toMatchObject({ status: 'pending' });
    expect(hold).toHaveBeenLastCalledWith(agents.get(run.agentId).metadata.tuiSessionId, opened.id, true);
    expect(run.onPermissionRequest).toHaveBeenLastCalledWith(opened.id, true);
    expect((await call('', input)).body.id).toBe(opened.id);

    const request = await listed(run);
    await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint: request.fingerprint });
    expect((await poll(run, opened.id, input)).body.decision).toEqual({ behavior: 'allow' });
    expect(hold).toHaveBeenLastCalledWith(agents.get(run.agentId).metadata.tuiSessionId, opened.id, false);
    expect((await poll(run, opened.id, input)).body.decision.behavior).toBe('deny');
    expect((await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint: request.fingerprint })).body.code).toBe('PERMISSION_ALREADY_SETTLED');
  });

  it('accepts one of two simultaneous decisions', async () => {
    const run = await startRun();
    const { body: opened } = await call('', envelope(run));
    const { fingerprint } = await listed(run);
    const results = await Promise.all([
      call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint }), call(`/${opened.id}/decision`, { decision: 'deny', fingerprint }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  });

  it('refuses a decision for a changed, expired, abandoned or finished request', async () => {
    const run = await startRun();
    const { body: opened } = await call('', envelope(run));
    const { fingerprint } = await listed(run);
    const decide = (print = fingerprint) => call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint: print });
    expect((await decide('b'.repeat(64))).body.code).toBe('PERMISSION_SCOPE_CHANGED');
    const past = new Date(Date.now() - 60_000).toISOString();
    const fields = await updatePermissionRequest(opened.id, row => ({ ...row, lastSeenAt: past }));
    expect((await decide()).body.code).toBe('PERMISSION_NOT_LIVE');
    await updatePermissionRequest(opened.id, row => ({ ...row, lastSeenAt: new Date().toISOString(), expiresAt: past }));
    expect((await decide()).body.code).toBe('PERMISSION_NOT_LIVE');
    await updatePermissionRequest(opened.id, row => ({ ...row, lastSeenAt: new Date().toISOString(), expiresAt: fields.expiresAt }));
    agents.get(run.agentId).status = 'completed';
    expect((await decide()).body.code).toBe('PERMISSION_NOT_LIVE');
  });

  it('never lets a delegated agent session decide, or another run answer for this one', async () => {
    const run = await startRun();
    const other = await startRun();
    const input = envelope(run);
    const { body: opened } = await call('', input);
    const { fingerprint } = await listed(run);
    expect((await poll(other, opened.id, { ...input, channel: other.env.PORTOS_PERMISSION_CHANNEL })).status).toBe(404);
    expect((await call('', { ...input, channel: 'f'.repeat(64) })).body.code).toBe('PERMISSION_CHANNEL_UNVERIFIED');
    authContext = AGENT;
    expect((await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint })).body.code).toBe('OPERATOR_REQUIRED');
  });

  it('accepts only the structured request event, and declines a repeat of a refused operation', async () => {
    const run = await startRun();
    expect((await call('', envelope(run, { event: 'PostToolUseFailure' }))).status).toBe(400);
    const { body: opened } = await call('', envelope(run));
    const { fingerprint } = await listed(run);
    await call(`/${opened.id}/decision`, { decision: 'deny', fingerprint });
    const { body: again } = await call('', envelope(run, { promptId: 'prompt-2' }));
    expect(again).toMatchObject({ id: null, status: 'repeated', decision: { behavior: 'deny' } });
  });
  it('enriches live and held requests with task title and app name and sends contextual notifications', async () => {
    notify.add.mockClear();
    const run = await startRun();
    tasks.set(run.taskId, { id: run.taskId, status: 'in_progress', description: 'Deploy release artifacts\nVerify checksums after upload' });
    const { body: opened } = await call('', envelope(run));

    expect(notify.add).toHaveBeenCalledWith('permissionRequestId', opened.id, expect.objectContaining({
      title: 'Example App: Permission needed for Bash',
      description: expect.stringContaining('Deploy release artifacts'),
      link: `/cos/tasks?task=${encodeURIComponent(run.taskId)}&source=internal`,
      metadata: expect.objectContaining({ app: 'example-app', appName: 'Example App', taskId: run.taskId, agentId: run.agentId }),
    }));

    const liveView = await listed(run);
    expect(liveView).toMatchObject({
      live: true,
      app: 'example-app',
      appName: 'Example App',
      taskTitle: 'Deploy release artifacts',
    });

    // When taskId is absent, notification falls back cleanly to /cos/tasks.
    const orphanAgentId = `agent-example-${count += 1}`;
    agents.set(orphanAgentId, { id: orphanAgentId, taskId: null, status: 'running', metadata: { workspacePath: repo, app: 'example-app', runId: `run-${count}` } });
    const orphanEnv = await service.issuePermissionChannel(orphanAgentId);
    const orphanRun = { agentId: orphanAgentId, taskId: null, env: orphanEnv };
    notify.add.mockClear();
    const { body: orphanOpened } = await call('', envelope(orphanRun));
    expect(notify.add).toHaveBeenCalledWith('permissionRequestId', orphanOpened.id, expect.objectContaining({
      title: 'Example App: Permission needed for Bash',
      link: '/cos/tasks',
    }));
  });

  it('scrubs credential-shaped values from task titles and app names before truncation and Telegram forwarding', async () => {
    notify.add.mockClear();
    const run = await startRun();
    const syntheticGhToken = ['ghp', 'abcdefghijklmnopqrstuvwx'].join('_');
    const syntheticApiKey = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-');
    // Place the token across the 160-character truncation boundary so truncation-before-scrubbing would leak a prefix.
    const prefix = 'Deploy release '.padEnd(152, 'x');
    tasks.set(run.taskId, {
      id: run.taskId,
      status: 'in_progress',
      description: `${prefix} ${syntheticGhToken} and password=supersecretvalue\nSecond line ignored`,
    });
    agents.get(run.agentId).metadata.taskAppName = `Billing ${syntheticApiKey}`;

    const { body: opened } = await call('', envelope(run));
    expect(notify.add).toHaveBeenCalledTimes(1);
    const notification = notify.add.mock.calls[0][2];
    const telegram = buildNotificationMessage(notification);

    expect(notification.title).toContain('[REDACTED]');
    expect(notification.title).not.toContain(syntheticApiKey);
    expect(notification.description).not.toContain(syntheticGhToken);
    expect(notification.description).not.toContain('ghp_');
    expect(notification.description).not.toContain('supersecretvalue');
    expect(JSON.stringify(notification.metadata)).not.toContain(syntheticApiKey);
    expect(JSON.stringify(notification.metadata)).not.toContain(syntheticGhToken);
    expect(telegram.text).not.toContain(syntheticGhToken);
    expect(telegram.text).not.toContain('ghp_');
    expect(telegram.text).not.toContain(syntheticApiKey);
    expect(telegram.text).not.toContain('supersecretvalue');

    const liveView = await listed(run);
    expect(liveView.taskTitle).not.toContain(syntheticGhToken);
    expect(liveView.taskTitle).not.toContain('ghp_');
    expect(liveView.taskTitle).not.toContain('supersecretvalue');
    expect(liveView.taskTitle.length).toBeLessThanOrEqual(160);
    // Exact request authority remains intact.
    expect((await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint: liveView.fingerprint })).status).toBe(200);
  });
});

describe('a run that ends with a refused permission', () => {
  const retry = { status: 'in_progress', metadata: { analysisType: 'feature-ideas', app: 'example-app', failureCount: 1 } };
  const finish = (run, overrides) => service.resolvePermissionHold({ agentId: run.agentId, taskUpdate: retry, deliverySuccess: false, terminatedByUser: false, ...overrides });

  it('holds only its own task, then resumes from the verified checkpoint without reviving the request', async () => {
    const run = await startRun();
    writeFileSync(join(repo, 'unfinished.txt'), 'kept');
    const input = envelope(run, { toolInput: { command: 'curl -H "token=example-value" https://example.com/private' } });
    const { body: opened } = await call('', input);
    const { fingerprint } = await listed(run);
    const held = await finish(run);
    expect(held.taskUpdate).toMatchObject({ status: 'blocked', metadata: { blockedCategory: 'task-approval', deliveryDecisionAgentId: run.agentId, permissionRequestId: opened.id } });
    // Task metadata syncs to other machines; the operation must not.
    expect(JSON.stringify(held)).not.toContain('example.com');
    expect(held.taskUpdate.metadata).toMatchObject(clearedRetryHoldMetadata());

    const task = { id: run.taskId, description: 'Sync release metadata', ...held.taskUpdate };
    tasks.set(task.id, task);
    const sets = buildImprovementDedupSets([task]);
    expect(sets.existingTaskTypes.has('app:example-app:feature-ideas')).toBe(true);
    expect(sets.appsWithPendingImprovement.size).toBe(0);
    expect(sets.appsWithBlockedImprovement.size).toBe(0);

    expect(await listed(run)).toMatchObject({
      live: false,
      status: 'lapsed',
      redacted: true,
      appName: 'Example App',
      taskTitle: 'Sync release metadata',
      operation: expect.not.stringContaining('example-value'),
    });
    expect((await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint })).status).toBe(409);
    expect((await poll(run, opened.id, input)).body.decision.behavior).toBe('deny');

    const resumed = { id: run.taskId, metadata: { approvalRetrySourceAgentId: run.agentId } };
    const head = git('rev-parse', 'HEAD');
    const brief = await service.buildPermissionCheckpointSection(resumed, repo);
    expect(brief).toContain(`contains commit ${head}`);
    expect(brief).toContain('1 uncommitted file');
    expect(brief).toContain('no longer valid');
    expect(await service.buildPermissionCheckpointSection(resumed, tmpdir())).toContain('could not verify');
    expect(await service.buildPermissionCheckpointSection({ ...resumed, id: 'sys-other' }, repo)).toBe('');
  });

  it('leaves a delivered, stopped, or separately diagnosed run alone, and keeps its own explanation', async () => {
    const run = await startRun();
    await call('', envelope(run));
    expect(await finish(run, { deliverySuccess: true })).toBeNull();
    expect(await finish(run, { terminatedByUser: true })).toBeNull();
    expect(await finish(run, { taskUpdate: { status: 'blocked', metadata: { blockedCategory: 'content-refusal' } } })).toBeNull();
    const reported = { status: 'blocked', reason: 'Needs the fixture.', recovery: { mode: 'approval', options: ['Provide it.'] } };
    expect(await finish(run, { taskOutcome: reported, taskUpdate: { status: 'blocked', metadata: { blockedCategory: 'task-approval', blockedReason: 'Needs the fixture.' } } }))
      .toMatchObject({ taskOutcome: reported, taskUpdate: { metadata: { blockedReason: 'Needs the fixture.', permissionRequestId: expect.any(String) } } });
    const allowed = await startRun();
    const input = envelope(allowed);
    const { body: opened } = await call('', input);
    await call(`/${opened.id}/decision`, { decision: 'allow-once', fingerprint: (await listed(allowed)).fingerprint });
    await poll(allowed, opened.id, input);
    expect(await finish(allowed)).toBeNull();
  });
});

describe('host-control gate on GET /api/cos/permission-requests', () => {
  it('blocks remote callers on password-free installs while allowing local loopback callers', async () => {
    const run = await startRun();
    await call('', envelope(run, { toolInput: { command: 'curl https://example.com/sensitive-check' } }));

    const buildApp = () => {
      const app = express();
      app.use(authGate);
      app.use(hostControlRouteGate);
      app.use(express.json());
      app.use('/api/cos', permissionRoutes);
      app.use(errorMiddleware);
      return app;
    };

    const remoteServer = markRemoteServer(createServer(buildApp()));
    const localServer = createServer(buildApp());
    await Promise.all([
      new Promise(done => { remoteServer.listen(0, '127.0.0.1', done); }),
      new Promise(done => { localServer.listen(0, '127.0.0.1', done); }),
    ]);

    try {
      const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}/api/cos/permission-requests`;
      const localUrl = `http://127.0.0.1:${localServer.address().port}/api/cos/permission-requests`;

      const remoteGet = await fetch(remoteUrl);
      expect(remoteGet.status).toBe(403);
      expect(await remoteGet.json()).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });

      const remoteHead = await fetch(remoteUrl, { method: 'HEAD' });
      expect(remoteHead.status).toBe(403);

      const localGet = await fetch(localUrl);
      expect(localGet.status).toBe(200);
      const localBody = await localGet.json();
      expect(localBody.requests.find(request => request.agentId === run.agentId)).toMatchObject({
        live: true,
        operation: 'curl https://example.com/sensitive-check',
      });
    } finally {
      remoteServer.closeAllConnections?.();
      localServer.closeAllConnections?.();
      await Promise.all([
        new Promise(done => { remoteServer.close(done); }),
        new Promise(done => { localServer.close(done); }),
      ]);
    }
  });
});
