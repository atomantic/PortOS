// #28167: how one research question runs, with a fake provider runner and an in-memory store.
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: new Map(), enabled: true, shuttingDown: false, stopped: [], checked: [], checksStopped: 0, after: [] }));
vi.mock('./sourceChecks.js', () => ({
  startSourceCheck: async (id) => { state.checked.push(id); },
  cancelSourceChecks: () => { state.checksStopped += 1; },
}));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => state.enabled }));
vi.mock('../../lib/hostShutdown.js', () => ({ isHostShuttingDown: () => state.shuttingDown }));
vi.mock('../runner.js', () => ({ stopRun: async (runId) => { state.stopped.push(runId); state.end?.(runId); return true; } }));
vi.mock('./scheduledNotice.js', () => ({ notifyScheduledVersion: async (id) => { state.after.push(`notify ${id} ${state.rows.get(id).status}`); } }));
vi.mock('./store.js', () => ({
  researchQuestionKey: (question) => question.trim().toLowerCase(),
  insertRunningReport: async (report) => { const row = { ...report, seriesId: report.seriesId ?? report.id, status: 'running' }; state.rows.set(report.id, row); return row; },
  setReportRun: async (id, runId) => { state.rows.get(id).runId = runId; },
  settleReport: async (id, patch) => Object.assign(state.rows.get(id), patch),
  readReport: async (id) => state.rows.get(id),
  pruneVersions: async (seriesId) => { state.after.push(`prune ${seriesId}`); },
  interruptUnfinishedReports: async (live) => {
    const ids = [...state.rows.values()].filter((row) => row.status === 'running' && !live.includes(row.id)).map((row) => row.id);
    for (const id of ids) state.rows.get(id).status = 'interrupted';
    return ids;
  },
}));

const { deps, startResearch, refreshResearch, cancelResearch, reconcileResearch } = await import('./runs.js');
const { buildResearchPrompt } = await import('./prompt.js');

const CLAUDE = { id: 'claude-code', type: 'cli', command: 'claude' };
const REPORT = 'They do [1].\n\n## Sources\n\n[1] Example page\nAddress: https://example.com/a\nQuote: They do.';
const input = { question: '  Do otters hold hands?  ', depth: 'quick', providerId: 'claude-code', effort: 'high' };
const operator = { hasHostControl: true };
const settled = (id, status) => vi.waitFor(() => expect(state.rows.get(id).status).toBe(status));

// A provider run that answers when told to, and that `stopRun` can end.
function pendingRuns() {
  const calls = [];
  deps.run = vi.fn((args) => new Promise((resolve, reject) => {
    const runId = `run-${calls.length + 1}`;
    calls.push({ args, runId, resolve: (text) => resolve({ text, runId, model: 'claude-example-1' }), reject });
    args.onRunCreated(runId);
  }));
  state.end = (runId) => calls.find((call) => call.runId === runId).reject(Object.assign(new Error('stopped'), { canceled: true }));
  return calls;
}

beforeEach(async () => {
  Object.assign(state, { enabled: true, shuttingDown: false, stopped: [] });
  await reconcileResearch({ enabled: false });
  await vi.waitFor(() => expect([...state.rows.values()].every((row) => row.status !== 'running')).toBe(true));
  state.rows.clear();
  state.stopped = [];
  state.after = [];
  deps.resolve = vi.fn(async () => ({ provider: CLAUDE, selectedModel: 'claude-example-1' }));
});

describe('startResearch', () => {
  it('sends exactly the previewed prompt to a pinned web-only run in an empty folder, and saves the cited report', async () => {
    const calls = pendingRuns();
    const report = await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const { args } = calls[0];
    const preview = buildResearchPrompt(input);
    expect(args).toMatchObject({
      provider: CLAUDE, model: 'claude-example-1', effort: 'high', source: 'brain-research',
      webOnly: true, allowFallback: false, reportFailure: false, timeout: 8 * 60_000,
    });
    expect(args.prompt).toBe(preview.sentPrompt);
    expect(args.prompt).toBe(`${input.question}\n\n${preview.promptAdditions.map((addition) => addition.text).join('')}`);
    expect(report).toMatchObject({ status: 'running', sentPrompt: preview.sentPrompt });
    expect(await readdir(args.cwd)).toEqual([]);
    calls[0].resolve(REPORT);
    await settled(report.id, 'complete');
    expect(state.rows.get(report.id)).toMatchObject({ body: 'They do [1].', sources: [{ number: 1, url: 'https://example.com/a' }], runId: 'run-1', model: 'claude-example-1' });
    expect(existsSync(args.cwd)).toBe(false);
    await vi.waitFor(() => expect(state.checked).toContain(report.id));
  });

  it('keeps an unreadable answer as a partial report, and an empty one as a failure', async () => {
    const calls = pendingRuns();
    const partial = await startResearch(input, operator);
    const empty = await startResearch({ ...input, question: 'Another?' }, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[0].resolve('They do, I think.');
    calls[1].resolve('  \n');
    await settled(partial.id, 'partial');
    await settled(empty.id, 'failed');
    expect(state.rows.get(partial.id)).toMatchObject({ rawText: 'They do, I think.', problem: expect.stringContaining('no source list') });
    expect(state.rows.get(partial.id)).not.toHaveProperty('sources');
    expect(state.rows.get(empty.id).problem).toMatch(/without an answer/);
    expect(state.checked).not.toContain(partial.id);
    expect(state.checked).not.toContain(empty.id);
  });

  it('runs a question once at a time, and at most two questions together', async () => {
    const calls = pendingRuns();
    await startResearch(input, operator);
    await expect(startResearch({ ...input, question: 'do OTTERS hold hands?' }, operator)).rejects.toMatchObject({ code: 'RESEARCH_RUNNING' });
    await startResearch({ ...input, question: 'Second?' }, operator);
    await expect(startResearch({ ...input, question: 'Third?' }, operator)).rejects.toMatchObject({ code: 'RESEARCH_BUSY' });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  it.each([
    ['a direct API provider', { id: 'example-api', type: 'api' }, operator, { status: 422, code: 'RESEARCH_NEEDS_WEB_SEARCH' }],
    ['a CLI without a web-only mode', { id: 'codex', type: 'cli', command: 'codex' }, operator, { status: 422, code: 'RESEARCH_NEEDS_WEB_ONLY' }],
    ['a TUI record', { ...CLAUDE, type: 'tui' }, operator, { status: 422, code: 'RESEARCH_NEEDS_WEB_ONLY' }],
    ['a caller without host control', CLAUDE, {}, { status: 403, code: 'HOST_CONTROL_FORBIDDEN' }],
    ['a provider that is gone', null, operator, { code: 'NO_PROVIDER' }],
  ])('refuses %s and starts nothing', async (_name, provider, authority, refusal) => {
    pendingRuns();
    deps.resolve = async () => ({ provider, selectedModel: null });
    await expect(startResearch(input, authority)).rejects.toMatchObject(refusal);
    expect(deps.run).not.toHaveBeenCalled();
    expect(state.rows.size).toBe(0);
  });

  it('refuses while the feature is off, and frees the question', async () => {
    const calls = pendingRuns();
    state.enabled = false;
    await expect(startResearch(input, operator)).rejects.toMatchObject({ code: 'RESEARCH_FEATURE_OFF' });
    expect(deps.run).not.toHaveBeenCalled();
    state.enabled = true;
    await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
  });

  it('records a provider failure, and leaves a run that a restart ended for the next boot', async () => {
    const calls = pendingRuns();
    const failed = await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].reject(new Error('Example usage limit'));
    await settled(failed.id, 'failed');
    expect(state.rows.get(failed.id).problem).toBe('Example usage limit');

    const cut = await startResearch({ ...input, question: 'Cut short?' }, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    state.shuttingDown = true;
    calls[1].reject(new Error('exit code null'));
    // The run has ended and its row is untouched, so clearing it marks it interrupted.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(state.rows.get(cut.id).status).toBe('running');
    expect(await cancelResearch(cut.id)).toMatchObject({ ok: true });
    expect(state.rows.get(cut.id).status).toBe('interrupted');
  });
});

describe('refreshResearch', () => {
  it('asks the same question with the same settings as a new version, and keeps the earlier one', async () => {
    const calls = pendingRuns();
    const first = await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].resolve(REPORT);
    await settled(first.id, 'complete');
    await vi.waitFor(() => expect(state.after).toEqual([`notify ${first.id} complete`, `prune ${first.id}`]));

    const second = await refreshResearch(first.id, { ...operator, scheduled: true });
    expect(second).toMatchObject({ seriesId: first.id, scheduled: true, question: input.question, depth: 'quick', providerId: 'claude-code', model: 'claude-example-1', effort: 'high' });
    expect(deps.resolve).toHaveBeenLastCalledWith({ providerId: 'claude-code', model: 'claude-example-1' });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].args).toMatchObject({ prompt: calls[0].args.prompt, effort: 'high', webOnly: true, allowFallback: false });
    calls[1].reject(new Error('Example usage limit'));
    await settled(second.id, 'failed');
    expect(state.rows.get(first.id)).toMatchObject({ status: 'complete', body: 'They do [1].' });
    await vi.waitFor(() => expect(state.after.slice(2)).toEqual([`notify ${second.id} failed`, `prune ${first.id}`]));
  });

  it('needs host control', async () => {
    pendingRuns();
    state.rows.set('saved', { ...input, id: 'saved', seriesId: 'saved', status: 'complete' });
    await expect(refreshResearch('saved')).rejects.toMatchObject({ status: 403 });
    expect(deps.run).not.toHaveBeenCalled();
  });
});

describe('stopping research', () => {
  it('stops the provider run and records the report as cancelled', async () => {
    const calls = pendingRuns();
    const report = await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(await cancelResearch(report.id)).toEqual({ ok: true, id: report.id });
    await settled(report.id, 'cancelled');
    expect(state.stopped).toEqual(['run-1']);
    expect(await cancelResearch(report.id)).toBe(false);
  });

  it('stops every run when the feature is turned off', async () => {
    const calls = pendingRuns();
    const report = await startResearch(input, operator);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await reconcileResearch({ enabled: false });
    expect(state.checksStopped).toBeGreaterThan(0);
    await settled(report.id, 'cancelled');
    expect(state.rows.get(report.id).problem).toBe('Web research was turned off.');
  });
});
