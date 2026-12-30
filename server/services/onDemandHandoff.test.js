import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'on-demand-handoff-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
const world = vi.hoisted(() => ({ tasks: [], fail: false }));
vi.mock('./cos/cosTaskStore.js', () => ({ getAllTasks: async () => {
  if (world.fail) throw new Error('unreadable tasks');
  return { cos: { tasks: world.tasks }, user: { tasks: [] } };
} }));
const { updateSchedule, loadSchedule } = await import('./taskScheduleStore.js');
const { claimOnDemandRequest, settleOnDemandRequest, getOnDemandHandoffs, requeueStitchOnDemandRequest } = await import('./onDemandHandoff.js');
const request = { id: 'demand-one', taskType: 'security', burn: { maintenanceRunId: 'maint-one', stepId: 'step-one' } };
beforeEach(async () => {
  world.tasks = []; world.fail = false;
  await updateSchedule(async schedule => {
    schedule.onDemandRequests = [request]; schedule.onDemandHandoffs = {};
    return { changed: true };
  });
});
afterAll(cleanup);
afterEach(() => vi.restoreAllMocks());

it('durably claims once across competing engines and keeps a slow live claim pending until exact-owner settlement', async () => {
  const claims = await Promise.all([claimOnDemandRequest(request.id), claimOnDemandRequest(request.id)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const claim = claims.find(Boolean);
  expect((await loadSchedule()).onDemandRequests).toEqual([]);
  await updateSchedule(async schedule => { schedule.onDemandHandoffs[request.id].claimedAt = '2000-01-01T00:00:00Z'; return { changed: true }; });
  expect((await getOnDemandHandoffs())[request.id].status).toBe('preparing');
  expect(await settleOnDemandRequest({ ...claim, token: 'stale' })).toBe(false);
  expect(await settleOnDemandRequest(claim, { taskId: 'task-one' })).toBe(true);
  expect(await settleOnDemandRequest(claim)).toBe(false);
  expect((await getOnDemandHandoffs())[request.id]).toMatchObject({ status: 'accepted', taskId: 'task-one' });
});

it('reconciles restart after task persistence and parks interrupted preparation without requeueing', async () => {
  await claimOnDemandRequest(request.id);
  await updateSchedule(async schedule => {
    schedule.onDemandHandoffs[request.id].owner = 'previous-process';
    schedule.onDemandHandoffs[request.id].ownerPid = 2147483647;
    schedule.onDemandHandoffs['demand-two'] = { ...schedule.onDemandHandoffs[request.id], request: { ...request, id: 'demand-two' } };
    return { changed: true };
  });
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  world.tasks = [{ id: 'task-one', metadata: { quotaBurnRequestId: request.id, quotaBurnMaintenanceRunId: 'maint-one', quotaBurnStepId: 'step-one' } }];
  world.fail = true;
  await expect(getOnDemandHandoffs()).rejects.toThrow('unreadable tasks');
  expect((await loadSchedule()).onDemandHandoffs[request.id].status).toBe('preparing');
  world.fail = false;
  const outcomes = await getOnDemandHandoffs();
  expect(outcomes[request.id]).toMatchObject({ status: 'accepted', taskId: 'task-one' });
  expect(outcomes['demand-two'].status).toBe('interrupted');
  expect((await loadSchedule()).onDemandRequests).toEqual([]);
  expect(await getOnDemandHandoffs()).toEqual(outcomes);
});


it('preserves another live owner, ambiguous liveness and missing identity despite a different nonce', async () => {
  await claimOnDemandRequest(request.id);
  await updateSchedule(async schedule => {
    schedule.onDemandHandoffs[request.id].owner = 'another-live-process';
    return { changed: true };
  });
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  expect((await getOnDemandHandoffs())[request.id].status).toBe('preparing');
  expect(kill).toHaveBeenCalledWith(process.pid, 0);
  kill.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  expect((await getOnDemandHandoffs())[request.id].status).toBe('preparing');
  await updateSchedule(async schedule => { delete schedule.onDemandHandoffs[request.id].ownerPid; return { changed: true }; });
  kill.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect((await getOnDemandHandoffs())[request.id].status).toBe('preparing');
});

it('never overwrites an existing receipt even if the same request is queued again', async () => {
  const claim = await claimOnDemandRequest(request.id);
  await settleOnDemandRequest(claim, { taskId: 'accepted-task' });
  const receipt = (await getOnDemandHandoffs())[request.id];
  await updateSchedule(async schedule => { schedule.onDemandRequests.push(request); return { changed: true }; });
  expect(await claimOnDemandRequest(request.id)).toBeNull();
  expect((await getOnDemandHandoffs())[request.id]).toEqual(receipt);
  expect((await loadSchedule()).onDemandRequests).toEqual([request]);
});

it('prunes expired settlements while keeping live claims and recent receipts', async () => {
  const claim = await claimOnDemandRequest(request.id);
  const receipt = (id, status, dates) => ({ ...claim, request: { ...request, id }, status, ...dates });
  const expired = '2000-01-01T00:00:00Z';
  await updateSchedule(async schedule => {
    schedule.onDemandRequests.push({ ...request, id: 'recent' });
    schedule.onDemandHandoffs.expired = receipt('expired', 'accepted', { settledAt: expired });
    schedule.onDemandHandoffs.recent = receipt('recent', 'refused', { settledAt: new Date().toISOString() });
    schedule.onDemandHandoffs.preparing = receipt('preparing', 'preparing', { claimedAt: expired, settledAt: expired });
    return { changed: true };
  });

  expect(await settleOnDemandRequest(claim)).toBe(true);
  const handoffs = await getOnDemandHandoffs();
  expect(handoffs).not.toHaveProperty('expired');
  expect(handoffs).toMatchObject({
    [request.id]: { status: 'refused' },
    recent: { status: 'refused' },
    preparing: { status: 'preparing' },
  });
  expect(await claimOnDemandRequest('recent')).toBeNull();
});

it.each([
  ['before its task was stored', []],
  ['after its task was stored', [{ id: 'sys-swarm-refill-agent-one', metadata: { cleanupRefillSource: 'agent-one' } }]],
])('requeues a drain refill an older version was preparing when it stopped %s', async (_when, tasks) => {
  const refill = { id: 'refill-one', taskType: 'claim-issue', appId: 'app-one', origin: 'refill', cleanupSourceAgentId: 'agent-one' };
  world.tasks = tasks;
  await updateSchedule(async schedule => {
    schedule.onDemandRequests = []; schedule.swarmCleanupRefillPending = { 'agent-one': refill };
    schedule.onDemandHandoffs[refill.id] = { request: refill, owner: 'previous-process', ownerPid: 2147483647, token: 'old', status: 'preparing' };
    return { changed: true };
  });
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect((await getOnDemandHandoffs())[refill.id]).toBeUndefined();
  expect((await loadSchedule()).onDemandRequests).toEqual([refill]);
});

it('requeues only an explicit Stitch claim with a verified dead owner and no accepted model task, preserving every request field', async () => {
  const stitch = { id: 'demand-stitch', appId: 'portos', taskType: 'stitch-evaluation', origin: 'user',
    providerOverride: { provider: 'splash', model: 'inkling2-mini' }, requestedAt: '2026-10-10T10:10:10Z' };
  const accepted = { ...stitch, id: 'demand-accepted' };
  const finished = { ...stitch, id: 'demand-finished' };
  await updateSchedule(async schedule => {
    schedule.onDemandRequests = [stitch, accepted, finished];
    return { changed: true };
  });
  for (const request of [stitch, accepted, finished]) await claimOnDemandRequest(request.id);
  await updateSchedule(async schedule => {
    for (const claim of Object.values(schedule.onDemandHandoffs)) {
      claim.owner = 'previous-process'; claim.ownerPid = 2147483647;
    }
    return { changed: true };
  });
  world.tasks = [
    { id: 'wrong-app', metadata: { stitchOnDemandRequestId: stitch.id, app: 'another', analysisType: 'stitch-evaluation', stitchEvaluationId: 'wrong' } },
    { id: 'accepted-model', metadata: { stitchOnDemandRequestId: accepted.id, app: accepted.appId, analysisType: 'stitch-evaluation', stitchEvaluationId: 'owned' } },
    { id: `preflight-${finished.id}`, status: 'completed', metadata: { preflight: { requestId: finished.id, appId: finished.appId, taskType: finished.taskType, phase: 'done' } } },
  ];
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  world.fail = true;
  await expect(getOnDemandHandoffs()).rejects.toThrow('unreadable tasks');
  expect((await loadSchedule()).onDemandRequests).toEqual([]);
  world.fail = false;
  const results = await getOnDemandHandoffs();
  expect(results[stitch.id]).toBeUndefined();
  expect(results[accepted.id]).toMatchObject({ status: 'accepted', taskId: 'accepted-model' });
  expect(results[finished.id]).toMatchObject({ status: 'refused' });
  expect((await loadSchedule()).onDemandRequests).toEqual([stitch]);
  await getOnDemandHandoffs();
  expect((await loadSchedule()).onDemandRequests).toEqual([stitch]);
});

it('requeues a temporary held live Stitch claim only by exact owner and token', async () => {
  const stitch = { id: 'demand-stitch', appId: 'portos', taskType: 'stitch-evaluation', origin: 'user' };
  await updateSchedule(async schedule => { schedule.onDemandRequests = [stitch]; return { changed: true }; });
  const claim = await claimOnDemandRequest(stitch.id);
  expect(await requeueStitchOnDemandRequest({ ...claim, token: 'wrong' })).toBe(false);
  expect(await requeueStitchOnDemandRequest(claim)).toBe(true);
  expect(await requeueStitchOnDemandRequest(claim)).toBe(false);
  expect((await loadSchedule()).onDemandRequests).toEqual([stitch]);
});
