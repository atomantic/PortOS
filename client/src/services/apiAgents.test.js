// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import toast from '../components/ui/Toast';
import { startMaintenanceRun, hydrateCosAgentDescription, getCosJobs, triggerCosJob, getFeatureAgents, updateCosTaskInterval, generateCosDigest, getCosTasks, enhanceCosTaskPrompt } from './apiAgents';

vi.mock('../components/ui/Toast');

// Exercise the real API wrapper through HTTP serialization: mocking the wrapper
// in the form test cannot catch a selected mode being dropped before POST.
afterEach(() => vi.unstubAllGlobals());
it.each([
  { mode: 'fix', claimBetweenAudits: true, claimHandler: { providerId: 'claude', model: 'sonnet', effort: 'low' } },
  { mode: 'file-issues', claimBetweenAudits: false },
  { mode: 'fix', claimBetweenAudits: true, executionOptions: { serviceTier: 'fast' } },
  { mode: 'fix', prCompletion: 'draft', claimBetweenAudits: false, taskTypes: ['security'], effort: 'medium' },
  { mode: 'fix', prCompletion: 'inherit', claimBetweenAudits: false, taskTypes: ['security'] },
])('sends maintenance choices to the server: %j', async choices => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({ run: { id: 'example' } }) });
  vi.stubGlobal('fetch', fetchMock);
  await startMaintenanceRun({ appId: 'example', providerId: 'codex', model: 'example-model', ...choices });
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toContain('/cos/schedule/maintenance-runs');
  expect(options.method).toBe('POST');
  expect(JSON.parse(options.body)).toEqual({ appId: 'example', providerId: 'codex', model: 'example-model', effort: null, ...choices });
});

// Listing responses bound `metadata.taskDescription` (server/lib/cos/cosAgentListProjection.js).
// Anything that REUSES that text — Resume, Relaunch — has to get the whole thing.
const okJson = (body) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });

it('requests the summary job list only when asked and keeps request options', async () => {
  const fetchMock = okJson({ jobs: [] });
  vi.stubGlobal('fetch', fetchMock);
  await getCosJobs({ silent: true, view: 'summary' });
  await getCosJobs();
  expect(fetchMock.mock.calls.map(([url]) => url.slice(url.indexOf('/cos/')))).toEqual(['/cos/jobs?view=summary', '/cos/jobs']);
});

it('sends saved schedule choices without echoing server grant provenance', async () => {
  const fetchMock = okJson({});
  vi.stubGlobal('fetch', fetchMock);
  const standingGrant = { authorizedBy: { kind: 'local' }, authorizedAt: '2026-11-29T00:00:00.000Z' };
  const choices = { autoApprove: ['art'], orchestrator: { providerId: 'fixture-reviewer' } };
  const settings = { taskMetadata: { stallNudge: false, musicVideoAutopilot: { ...choices, standingGrant } } };
  await updateCosTaskInterval('music-video-autopilot', settings);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    taskMetadata: { stallNudge: false, musicVideoAutopilot: choices },
  });
  expect(settings.taskMetadata.musicVideoAutopilot.standingGrant).toBe(standingGrant);
});

it('hydrates a clipped description from the agent record, clearing the flag', async () => {
  const fetchMock = okJson({ id: 'agent-1', metadata: { taskDescription: 'the whole thing' } });
  vi.stubGlobal('fetch', fetchMock);

  const hydrated = await hydrateCosAgentDescription({
    id: 'agent-1',
    metadata: { taskDescription: 'the whol', taskDescriptionTruncated: true, model: 'opus' },
  });

  // `lines=1`: the default hydrates a 1000-line transcript tail this read has no
  // use for, which would cost more than the description it came for.
  expect(fetchMock.mock.calls[0][0]).toContain('/cos/agents/agent-1?lines=1');
  expect(hydrated.metadata.taskDescription).toBe('the whole thing');
  expect(hydrated.metadata.taskDescriptionTruncated).toBe(false);
  expect(hydrated.metadata.model).toBe('opus');
});

it('never fetches for a description the listing carried whole', async () => {
  const fetchMock = okJson({});
  vi.stubGlobal('fetch', fetchMock);

  const agent = { id: 'agent-1', metadata: { taskDescription: 'short' } };
  expect(await hydrateCosAgentDescription(agent)).toBe(agent);
  expect(fetchMock).not.toHaveBeenCalled();
});

// A blip must not block the action — the caller gets the preview it already had
// rather than an exception in a click handler.
it('falls back to the clipped record when the hydration read fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

  const agent = { id: 'agent-1', metadata: { taskDescription: 'preview', taskDescriptionTruncated: true } };
  expect(await hydrateCosAgentDescription(agent)).toBe(agent);
});

// The one place a card's ad-hoc values become a request body. Every component
// suite mocks this module, so a regression that let `formValues` fall through
// into the fetch init instead of the body would leave all of those green while
// no run was ever actually re-aimed.
it('puts a one-off run configuration in the trigger body, and sends none without one', async () => {
  const fetchMock = okJson({ success: true });
  vi.stubGlobal('fetch', fetchMock);

  await triggerCosJob('job-1', { formValues: { subject: 'x' } });
  const [url, withValues] = fetchMock.mock.calls[0];
  expect(url).toContain('/cos/jobs/job-1/trigger');
  expect(withValues.method).toBe('POST');
  expect(JSON.parse(withValues.body)).toEqual({ formValues: { subject: 'x' } });

  await triggerCosJob('job-1', { silent: true });
  const [, asSaved] = fetchMock.mock.calls[1];
  expect(asSaved.body).toBeUndefined();
});

it('passes silent options through for Feature Agents list reads', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) });
  vi.stubGlobal('fetch', fetchMock);

  await expect(getFeatureAgents({ silent: true })).rejects.toThrow('unavailable');

  expect(fetchMock.mock.calls[0][0]).toContain('/feature-agents');
  expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('silent');
  expect(toast.error).not.toHaveBeenCalled();
});

it('lets the prompt form own enhancement errors', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) });
  vi.stubGlobal('fetch', fetchMock);
  toast.error.mockClear();

  await expect(enhanceCosTaskPrompt({ description: 'Example' }, { silent: true })).rejects.toThrow('unavailable');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ description: 'Example' });
  expect(toast.error).not.toHaveBeenCalled();
});

it('omits nullish weekId when generating a digest and preserves explicit weekId', async () => {
  const fetchMock = okJson({ weekId: '2026-W14' });
  vi.stubGlobal('fetch', fetchMock);

  await generateCosDigest();
  expect(fetchMock.mock.calls[0][0]).toContain('/cos/digest/generate');
  expect(fetchMock.mock.calls[0][1].method).toBe('POST');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({});

  await generateCosDigest('2026-W14');
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ weekId: '2026-W14' });
});

it('forwards limit and offset in getCosTasks query string without leaking them to fetch options', async () => {
  const fetchMock = okJson({ user: { tasks: [] }, cos: { tasks: [] } });
  vi.stubGlobal('fetch', fetchMock);

  await getCosTasks({ limit: 25, offset: 50, silent: true });

  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toContain('/cos/tasks?limit=25&offset=50');
  expect(options).not.toHaveProperty('limit');
  expect(options).not.toHaveProperty('offset');
  expect(options).not.toHaveProperty('silent');
});
