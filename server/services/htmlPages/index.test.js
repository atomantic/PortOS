import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map();
vi.mock('./db.js', () => ({
  listRuns: vi.fn(async () => [...store.values()].filter((r) => !r.deleted)),
  getRun: vi.fn(async (id) => store.get(id) ?? null),
  createRun: vi.fn(async (fields) => {
    const run = {
      id: `run-${store.size + 1}`, status: 'queued',
      progress: { done: 0, total: fields.pageCount }, pages: [], detail: null, error: null, deleted: false,
      ...fields,
    };
    store.set(run.id, run);
    return run;
  }),
  mutateRun: vi.fn(async (id, mutate) => {
    const next = mutate(store.get(id));
    if (next) store.set(id, next);
    return store.get(id);
  }),
  deleteRun: vi.fn(async (id) => {
    store.set(id, { ...store.get(id), deleted: true });
    return { id, deleted: true };
  }),
}));
vi.mock('../localModelAssessments.js', () => ({
  listRuntimeModels: vi.fn(async (runtime) => (runtime === 'ollama'
    ? { models: [{ id: 'example-coder:7b' }, { id: 'nomic-embed-text' }], error: null }
    : { models: null, error: 'not reachable', offline: true })),
}));
const customTasks = vi.hoisted(() => ({ getCustomChallenge: vi.fn(async () => null), listCustomChallenges: vi.fn(async () => []) }));
vi.mock('./customTasks.js', () => customTasks);
vi.mock('../modelCapabilityTests.js', () => ({ generate: vi.fn() }));
vi.mock('./pageFiles.js', () => ({
  writePageFile: vi.fn(async (id, index) => `/files/${id}/${index + 1}.html`),
  ensurePageFile: vi.fn(async (run, index) => (run.pages[index]?.html ? `/files/${run.id}/${index + 1}.html` : null)),
  pageFileName: vi.fn((index) => `${index + 1}-page.html`),
  removeRunFiles: vi.fn(async () => {}),
}));
vi.mock('../../lib/heavyJobClaim.js', () => ({
  claimHeavyLocalJob: vi.fn(async () => ({ ok: true, release: vi.fn(async () => {}) })),
}));
vi.mock('../../lib/processEnv.js', async (original) => ({ ...await original(), findCommandOnPath: vi.fn(() => process.execPath) }));
vi.mock('../../lib/bufferedSpawn.js', async (original) => ({ ...await original(), bufferedSpawn: vi.fn() }));

vi.mock('../mtplxServerManager.js', () => ({
  getMtplxServerStatus: vi.fn(async () => ({ running: true, config: { model: 'Example/Served-MTPLX' }, cachedModels: ['Example/Served-MTPLX', 'Example/Other-MTPLX'] })),
  runOnMtplxCheckpoint: vi.fn(async (_model, fn) => fn('mtplx-example-other')),
  isMtplxProvider: vi.fn(() => false),
}));
const providers = {
  'example-api': { name: 'Example API', type: 'api', endpoint: 'http://127.0.0.1:8000/v1' },
  'example-cli': { name: 'Example CLI', type: 'cli', command: 'claude' },
  'example-splash': {
    name: 'Example Splash', type: 'cli', command: 'claude', splashBacked: true, defaultModel: 'inkling2-mini',
    envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
  },
  'example-tui': { name: 'Example TUI', type: 'tui', command: 'claude' },
  'example-loopback': { name: 'Example Loopback', type: 'api', endpoint: 'http://127.0.0.1:8899/v1' },
  'example-sandbox': { name: 'Example Sandbox', type: 'cli', command: 'codex' },
  'antigravity-cli': { name: 'Antigravity CLI', type: 'cli', command: 'agy' },
  'antigravity-tui': { name: 'Antigravity TUI', type: 'tui', command: 'agy' },
  'disabled-provider': { name: 'Disabled Provider', type: 'api', enabled: false },
  'opencode-mtplx': {
    name: 'Example OpenCode MTPLX', type: 'cli', command: 'opencode', mtplxBacked: true,
    endpoint: 'http://127.0.0.1:8000/v1', models: ['mtplx-inkling-2-mini-optimized-speed'],
    args: ['run', '--model', 'some-other-model', '--variant', 'low'],
  },
};
vi.mock('../provider/providers.js', () => ({
  getProviderById: vi.fn(async (id) => (Object.hasOwn(providers, id) ? { id, enabled: true, defaultModel: 'example-default', ...providers[id] } : null)),
  getSelectableProviders: vi.fn(async () => ({ providers: [] })),
}));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('../runner.js', () => ({
  stopRun: vi.fn(async () => {}),
  listRuns: vi.fn(async () => ({ runs: [], total: 0 })),
  getRunOutput: vi.fn(async () => null),
}));

import { claimHeavyLocalJob } from '../../lib/heavyJobClaim.js';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { generate } from '../modelCapabilityTests.js';
import { getRunOutput, listRuns as listProviderRuns } from '../runner.js';
import { listActiveRenders } from '../renderActivity.js';
import { ensurePageFile, removeRunFiles, writePageFile } from './pageFiles.js';
import { getMtplxServerStatus, isMtplxProvider, runOnMtplxCheckpoint } from '../mtplxServerManager.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { getProviderById } from '../provider/providers.js';
import { HTML_STORY_BASELINE, HTML_STORY_BASELINE_V1, HTML_STORY_BASELINE_V2, HTML_STORY_BASELINE_V3, HTML_STORY_CHALLENGES, HTML_STORY_DIRECTOR, HTML_STORY_LAST_RESORT_VARIATIONS, htmlStoryChallenge, htmlStoryCustomChallenge, htmlStoryMusicChoice, htmlStoryRequests, htmlStoryDirectedRenderPrompt, htmlStoryRunLabel } from '../../lib/htmlStoryBench.js';
import { HTML_BRIEF_MAX_CHARS, htmlPagePromptParts, htmlPagePrompt } from '../../lib/htmlPageBench.js';
import { createRun, mutateRun } from './db.js';
import { listRuns, listSelectableModels, pageFile, readRun, removeRun, resumeRun, startRuns, summarizeRun } from './index.js';

const goodPage = `<!doctype html><html><head><style>body{margin:0}</style></head><body><canvas></canvas><script>${'let a=1;'.repeat(200)}</script></body></html>`;
const model = { backend: 'ollama', modelId: 'example-coder:7b' };
const PAGES = ['A lighthouse at dusk with a sweeping beam', 'A tide-pool you can poke'];
const PLAN = 'A detailed plan for the page.';
const compatibleHelp = { success: true, stdout: '', stderr: 'opencode run [message..]\nOptions:\n      --pure       run without external plugins\n      --variant    model variant' };
const incompatibleHelp = { success: true, stdout: 'USAGE\n  opencode run [flags]\nFLAGS\n  --standalone    Run with a private server', stderr: '' };
const { planBefore } = htmlPagePromptParts();
const isPlanRequest = (prompt) => String(prompt).startsWith(planBefore);
// Every planning request answers with PLAN; page requests take the given replies in order, the last one repeating.
const replyWith = (...replies) => {
  let n = 0;
  generate.mockImplementation(async ({ prompt }) => (isPlanRequest(prompt) ? { text: PLAN } : replies[Math.min(n++, replies.length - 1)]));
};
const pagePrompts = () => generate.mock.calls.map(([args]) => args.prompt).filter((prompt) => !isPlanRequest(prompt));
const settled = (id) => vi.waitFor(async () => {
  const run = await readRun(id);
  expect(['complete', 'failed']).toContain(run.status);
  return run;
}, { timeout: 10_000 });

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  bufferedSpawn.mockResolvedValue(compatibleHelp);
  claimHeavyLocalJob.mockImplementation(async () => ({ ok: true, release: vi.fn(async () => {}) }));
  runOnMtplxCheckpoint.mockImplementation(async (_model, fn) => fn('mtplx-example-other'));
});

describe('listSelectableModels', () => {
  it('offers installed chat models, hides embeddings, and reports a runtime it could not read', async () => {
    const result = await listSelectableModels();
    expect(result.models).toEqual([
      expect.objectContaining({ backend: 'ollama', modelId: 'example-coder:7b' }),
      // A downloaded MTPLX pack that is not serving is offered too; the serving one is not listed twice.
      expect.objectContaining({ backend: 'mtplx', modelId: 'Example/Other-MTPLX', switchesCheckpoint: true }),
    ]);
    expect(result.listErrors.some((e) => e.id === 'lmstudio')).toBe(true);
    expect(result.defaultPages).toHaveLength(result.pageCountMax);
    expect(result.defaultPages[0]).toBe('- look stunning\n- original\n- go full creative mode');
    // The fixed text around a brief ships with the picker so the form can show the exact prompt.
    expect(result.promptParts.before + result.defaultPages[0] + result.promptParts.after).toContain(result.defaultPages[0]);
  });

  it.each([
    [[{ repo: 'Example/Valid-MTPLX', valid: true }, { repo: 'Example/Partial-MTPLX', valid: false }], ['Example/Valid-MTPLX']],
    [[], []],
  ])('uses cache rows as authoritative when they are present (%j)', async (cachedModelRows, expected) => {
    getMtplxServerStatus.mockResolvedValueOnce({ cachedModelRows, cachedModels: ['Example/Partial-MTPLX'] });

    const result = await listSelectableModels();
    expect(result.models.filter(({ backend }) => backend === 'mtplx').map(({ modelId }) => modelId)).toEqual(expected);
  });
});

describe('startRuns', () => {
  it('refuses a model that is not installed before queueing anything', async () => {
    await expect(startRuns({ models: [{ backend: 'ollama', modelId: 'missing:1b' }], pages: PAGES }))
      .rejects.toMatchObject({ status: 409, code: 'HTML_PAGES_MODEL_UNAVAILABLE' });
    expect(store.size).toBe(0);
    expect(generate).not.toHaveBeenCalled();
  });

  it('plans each page from its brief first, then sends the brief and that plan, records every prompt, and stores a scored complete run', async () => {
    replyWith({ text: `Here you go:\n\`\`\`html\n${goodPage}\n\`\`\``, timings: { tokensPerSecond: 40, completionTokens: 5200 } });
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    expect(queued.themes).toEqual(PAGES);
    expect(queued.planPrompts[0]).toContain(PAGES[0]);

    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual([
      queued.planPrompts[0], htmlPagePrompt(PAGES[0], PLAN), queued.planPrompts[1], htmlPagePrompt(PAGES[1], PLAN),
    ]);
    expect(generate.mock.calls[0][0]).toMatchObject({ timeoutMs: 12 * 60 * 60 * 1000, progressBound: true });
    expect(run.pages[1]).toMatchObject({ planPrompt: queued.planPrompts[1], plan: PLAN, planError: null, prompt: htmlPagePrompt(PAGES[1], PLAN) });
    expect(run.pages.map((p) => p.html)).toEqual([goodPage, goodPage]);
    expect(run.detail).toMatchObject({ verdict: 'passed', complete: 2, pageCount: 2 });
    expect(run.progress).toEqual({ done: 2, total: 2 });
    // What the gallery shows per page: when it finished, how fast, and how much the model wrote.
    expect(run.pages[0]).toMatchObject({ tokensPerSecond: 40, completionTokens: 5200, finishedAt: expect.any(String) });
    expect(Number.isNaN(Date.parse(run.pages[0].finishedAt))).toBe(false);
    // Each page is also a file, written as it is saved.
    expect(writePageFile.mock.calls).toEqual([[queued.id, 0, PAGES[0], goodPage], [queued.id, 1, PAGES[1], goodPage]]);
  });

  it('keeps a page in the record when its file cannot be written', async () => {
    replyWith({ text: goodPage, timings: null });
    writePageFile.mockRejectedValueOnce(new Error('disk full'));
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(run.pages.map((p) => p.html)).toEqual([goodPage, goodPage]);
  });

  it('does not store a truncated reply as a page and scores the run partial', async () => {
    replyWith({ text: goodPage }, { text: goodPage.replace('</html>', '') });
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(run.pages[1]).toMatchObject({ html: '', error: expect.stringContaining('did not return a complete HTML document') });
    expect(run.detail.verdict).toBe('partial');
  });

  it('flags a page the runtime cut off at the token limit, and does not call reasoning prose a page', async () => {
    generate.mockResolvedValue({ text: 'Let me think about the <svg> and the <div> first. Then I will write the code.', timings: { completionTokens: 48_000 } });
    const [queued] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    const run = await settled(queued.id);
    expect(run.pages[0]).toMatchObject({ html: '', error: expect.stringContaining('did not return a complete HTML document'), hitTokenLimit: true });
    expect(run.detail.verdict).toBe('failed');
  });

  it('builds the page from the brief alone when the plan step fails, and records why', async () => {
    generate.mockImplementation(async ({ prompt }) => (isPlanRequest(prompt) ? { text: 'A partial pl', error: 'plan timed out' } : { text: goodPage }));
    const [queued] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    const run = await settled(queued.id);
    expect(run.pages[0]).toMatchObject({ html: goodPage, plan: null, planError: 'plan timed out', prompt: htmlPagePrompt(PAGES[0]) });
    expect(pagePrompts()).toEqual([htmlPagePrompt(PAGES[0])]);
  });

  it('marks the run failed with the runtime error when no page ever came back', async () => {
    generate.mockResolvedValue({ text: '', error: 'model server went away' });
    const [queued] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    const run = await settled(queued.id);
    expect(run).toMatchObject({ status: 'failed', error: 'model server went away' });
  });

  it('queues several models and runs them one at a time', async () => {
    let concurrent = 0;
    let peak = 0;
    generate.mockImplementation(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 5));
      concurrent -= 1;
      return { text: goodPage };
    });
    const runs = await startRuns({ models: [model, { ...model, modelId: 'example-coder:7b' }], pages: PAGES.slice(0, 1) });
    await Promise.all(runs.map((r) => settled(r.id)));
    expect(peak).toBe(1);
  });

  it('runs a hosted provider route alongside local-model runs, which still share the accelerator one at a time', async () => {
    let releaseAccelerator;
    const acceleratorFree = new Promise((resolve) => { releaseAccelerator = resolve; });
    // The first local run holds the accelerator until the hosted run has finished.
    claimHeavyLocalJob.mockImplementationOnce(async () => {
      await acceleratorFree;
      return { ok: true, release: vi.fn(async () => {}) };
    });
    generate.mockResolvedValue({ text: goodPage });
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : goodPage }));

    const [local, splash, loopback, hosted] = await startRuns({
      models: [model],
      routes: [{ providerId: 'example-splash' }, { providerId: 'example-loopback' }, { providerId: 'example-tui' }],
      pages: PAGES.slice(0, 1),
    });
    expect(await settled(hosted.id)).toMatchObject({ status: 'complete' });
    expect((await readRun(local.id)).status).toBe('queued');
    expect((await readRun(splash.id)).status).toBe('queued');
    expect((await readRun(loopback.id)).status).toBe('queued');

    releaseAccelerator();
    await Promise.all([settled(local.id), settled(splash.id), settled(loopback.id)]);
    // The local model, the Splash-backed route and an unmarked provider on a loopback port ask for the accelerator; the hosted route never does.
    expect(claimHeavyLocalJob.mock.calls.map(([args]) => args.id)).toEqual(['ollama/example-coder:7b', 'provider/inkling2-mini', 'provider/example-default']);
  });

  it('drains runs already created when a later createRun fails, then clears live activity', async () => {
    generate.mockResolvedValue({ text: goodPage });
    const persist = createRun.getMockImplementation();
    createRun.mockImplementationOnce(persist).mockRejectedValueOnce(new Error('db write failed'));
    await expect(startRuns({
      models: [model, { ...model, modelId: 'example-coder:7b' }],
      pages: PAGES.slice(0, 1),
    })).rejects.toThrow('db write failed');
    expect(store.size).toBe(1);
    const [id] = [...store.keys()];
    await settled(id);
    await vi.waitFor(() => expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0));
  });
});

describe('other targets', () => {
  it('switches MTPLX to a downloaded pack for the run and names the served id in each request', async () => {
    generate.mockResolvedValue({ text: goodPage });
    const [queued] = await startRuns({ models: [{ backend: 'mtplx', modelId: 'Example/Other-MTPLX' }], pages: PAGES.slice(0, 1) });
    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(runOnMtplxCheckpoint).toHaveBeenCalledWith('Example/Other-MTPLX', expect.any(Function), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(generate.mock.calls[0][0]).toMatchObject({ backend: 'mtplx', modelId: 'mtplx-example-other' });
  });

  it.each(['example-cli', 'example-api'])('runs %s with its model and effort, no fallback, and the prompts exactly as recorded', async (providerId) => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: `${prompt}\n${isPlanRequest(prompt) ? PLAN : goodPage}` }));
    const [queued] = await startRuns({ routes: [{ providerId, model: null, effort: 'high' }], pages: PAGES.slice(0, 1) });
    expect(queued).toMatchObject({ backend: 'provider', modelId: 'example-default', route: { providerId, providerName: providers[providerId].name, model: 'example-default', effort: 'high' } });
    const run = await settled(queued.id);
    expect(run.pages[0]).toMatchObject({ html: goodPage, plan: PLAN });
    expect(run).toMatchObject({ status: 'complete', error: null, detail: { verdict: 'passed', rendered: 1 } });
    // A provider route reports no token count; null, never a made-up zero.
    expect(run.pages[0]).toMatchObject({ completionTokens: null, tokensPerSecond: null });
    const calls = runPromptThroughProvider.mock.calls.map(([args]) => args);
    expect(calls[0].prompt).toBe(queued.planPrompts[0]);
    expect(calls.at(-1).prompt).toBe(run.pages[0].prompt);
    expect(calls.at(-1).prompt).toContain(htmlPagePrompt(PAGES[0], PLAN));
    expect(calls.at(-1)).toMatchObject({
      provider: expect.objectContaining({ id: providerId, type: providers[providerId].type }),
      model: 'example-default', effort: 'high', allowFallback: false, reportFailure: false, toolFree: false,
      absoluteTimeoutMs: 0, stallTimeoutMs: 12 * 60 * 60 * 1000, source: 'html-pages-bench',
    });
    expect(calls.at(-1).timeout({ type: 'cli', timeout: 300000 })).toBe(0);
    expect(calls.at(-1).timeout({ type: 'api', timeout: 0 })).toBe(12 * 60 * 60 * 1000);
    if (providerId === 'example-cli') {
      expect(calls.at(-1).prompt).toContain('Agent delivery');
      expect(calls.at(-1).prompt).toContain('page.html');
      expect(calls.at(-1).provider.args).toContain('--dangerously-skip-permissions');
      expect(calls.at(-1).provider.args.join(' ')).not.toContain('--permission-mode plan');
      expect(calls.at(-1).provider.args).not.toContain('--no-subagents');
    } else {
      expect(calls.at(-1).prompt).toBe(htmlPagePrompt(PAGES[0], PLAN));
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['', 'I cannot generate that page.'])('fails a provider run whose page reply has no HTML (%j)', async (reply) => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : reply }));
    const [queued] = await startRuns({ routes: [{ providerId: 'example-api' }], pages: [PAGES[0]] });
    const run = await settled(queued.id);
    const failure = {
      error: reply.trim() ? expect.stringContaining('did not return a complete HTML document') : 'Model returned no HTML',
      passed: 0, total: 6, bytes: 0,
    };
    expect(run).toMatchObject({
      status: 'failed',
      error: failure.error,
      pages: [{ ...failure, html: '' }],
      detail: { verdict: 'failed', rendered: 0, pages: [failure] },
    });
    expect(writePageFile).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'an exhausted first turn explains the missing page', reply: 'No page was generated.', matched: true },
    { name: 'valid HTML wins after an exhausted first turn', reply: goodPage, matched: true },
    { name: 'an unsupported response keeps the generic error', reply: 'I reached the token limit while thinking.', matched: false },
  ])('uses the selected Splash route and preserves prompts when $name', async ({ reply, matched }) => {
    const reasoningOutputLimit = matched ? { stopReason: 'max_tokens', outputTokens: 48000, thinkingTokens: 47998 } : undefined;
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => (
      isPlanRequest(prompt) ? { text: PLAN } : { text: reply, reasoningOutputLimit }
    ));
    const [queued] = await startRuns({ routes: [{ providerId: 'example-splash', effort: 'xhigh' }], pages: [PAGES[0]] });
    const run = await settled(queued.id);
    const recovered = reply === goodPage;
    const error = recovered ? null : matched
      ? 'Model returned no HTML. The first turn reached the 48000-token output limit, using 47998 tokens on thinking and returning no answer text.'
      : expect.stringContaining('did not return a complete HTML document');
    expect(run).toMatchObject({
      status: recovered ? 'complete' : 'failed',
      error,
      pages: [{
        html: recovered ? goodPage : '', plan: PLAN, error,
        hitTokenLimit: matched && !recovered ? true : null,
        completionTokens: matched && !recovered ? 48000 : null,
      }],
    });
    const [[plan], [page]] = runPromptThroughProvider.mock.calls;
    const routeOptions = {
      provider: expect.objectContaining({ id: 'example-splash' }),
      model: 'inkling2-mini', effort: 'xhigh', maxTokens: 128_000, toolFree: true, allowFallback: false,
      absoluteTimeoutMs: 0, stallTimeoutMs: 12 * 60 * 60 * 1000,
    };
    expect(plan).toMatchObject({ ...routeOptions, prompt: queued.planPrompts[0] });
    expect(plan).not.toHaveProperty('captureClaudeOutputLimit');
    expect(page).toMatchObject({ ...routeOptions, captureClaudeOutputLimit: true });
    expect(page.prompt).toContain(htmlPagePrompt(PAGES[0], PLAN));
    expect(page.prompt).not.toContain('page.html');
    expect(writePageFile).toHaveBeenCalledTimes(recovered ? 1 : 0);
  });

  it('keeps the successful page when another provider reply contains no HTML', async () => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({
      text: isPlanRequest(prompt) ? PLAN : prompt === htmlPagePrompt(PAGES[1], PLAN) ? goodPage : 'No page today.',
    }));
    const [queued] = await startRuns({ routes: [{ providerId: 'example-api' }], pages: PAGES });
    const run = await settled(queued.id);
    expect(run).toMatchObject({
      status: 'complete',
      error: null,
      pages: [{ html: '', error: expect.stringContaining('did not return a complete HTML document'), passed: 0 }, { html: goodPage, error: null, passed: 6 }],
      detail: { verdict: 'partial', rendered: 1, complete: 1 },
    });
    expect(writePageFile.mock.calls).toEqual([[queued.id, 1, PAGES[1], goodPage]]);
  });

  it.each([
    'CLI run timed out',
    'Model reached its output limit',
    'Process exited with code 2',
  ])('stores the provider failure on the page: %s', async (error) => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => {
      if (isPlanRequest(prompt)) return { text: PLAN };
      throw new Error(error);
    });
    const [queued] = await startRuns({
      routes: [{ providerId: 'opencode-mtplx', model: providers['opencode-mtplx'].models[0], effort: 'xhigh' }],
      pages: [PAGES[0]],
    });
    expect(await settled(queued.id)).toMatchObject({ status: 'failed', pages: [{ error, passed: 0 }] });
    expect(runPromptThroughProvider).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'html-pages-bench', reportFailure: false,
    }));
  });

  it('starts and resumes the restricted OpenCode route with the recorded selection', async () => {
    const route = { providerId: 'opencode-mtplx', model: providers['opencode-mtplx'].models[0], effort: 'xhigh' };
    runPromptThroughProvider.mockRejectedValue(new Error('CLI run timed out'));
    const [queued] = await startRuns({ routes: [route], pages: [PAGES[0]] });
    expect(await settled(queued.id)).toMatchObject({ status: 'failed', error: 'CLI run timed out', pages: [{ error: 'CLI run timed out', passed: 0 }] });
    expect(queued.route).toMatchObject(route);
    runPromptThroughProvider.mockImplementation(async ({ beforeExecute, prompt }) => {
      await beforeExecute();
      return { text: isPlanRequest(prompt) ? PLAN : goodPage };
    });
    await resumeRun(queued.id);
    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(run.pages[0]).toMatchObject({ html: goodPage, plan: PLAN });
    expect(runPromptThroughProvider.mock.lastCall[0]).toMatchObject({
      provider: expect.objectContaining({ id: route.providerId, args: [] }),
      model: route.model, effort: route.effort, prompt: htmlPagePrompt(PAGES[0], PLAN),
      toolFree: true, allowFallback: false, isolateMtplxOpenCode: true,
    });
  });

  it('falls back to direct execution when the OpenCode CLI lacks --pure support', async () => {
    const route = { providerId: 'opencode-mtplx', model: providers['opencode-mtplx'].models[0] };
    bufferedSpawn.mockResolvedValue(incompatibleHelp);
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : goodPage }));
    const [queued] = await startRuns({ routes: [route], pages: [PAGES[0]] });
    const run = await settled(queued.id);
    expect(run.status).toBe('complete');
    expect(run.pages[0]).toMatchObject({ html: goodPage, plan: PLAN });
    expect(runPromptThroughProvider.mock.lastCall[0]).toMatchObject({
      provider: expect.objectContaining({ id: route.providerId, args: providers['opencode-mtplx'].args }),
      model: route.model, toolFree: true, allowFallback: false,
    });
    expect(runPromptThroughProvider.mock.lastCall[0]).not.toHaveProperty('isolateMtplxOpenCode');
  });

  it.each([
    [{ enabled: false }, 'is unavailable'],
    [{ endpoint: 'http://127.0.0.1:8001/v1' }, 'provider changed during dispatch'],
  ])('rechecks the route when the provider changes during preparation (%j)', async (change, message) => {
    const spawnHarness = vi.fn();
    runPromptThroughProvider.mockImplementation(async ({ beforeExecute }) => {
      getProviderById.mockResolvedValueOnce({ ...providers['opencode-mtplx'], enabled: true, defaultModel: 'example-default', id: 'opencode-mtplx', ...change });
      await beforeExecute();
      spawnHarness();
    });
    const [queued] = await startRuns({ routes: [{ providerId: 'opencode-mtplx', model: providers['opencode-mtplx'].models[0] }], pages: [PAGES[0]] });
    const run = await settled(queued.id);
    expect(run.status).toBe('failed');
    expect(run.pages[0].error).toContain(message);
    expect(spawnHarness).not.toHaveBeenCalled();
  });

  describe('a local MTPLX route that times out', () => {
    let home;
    const timeoutError = () => runPromptThroughProvider.mockRejectedValue(new Error('CLI run timed out after 1200s'));
    const logLine = (offsetMs, extra = {}) => JSON.stringify({ request_id: `req-${offsetMs}`, logged_at_s: (Date.now() + offsetMs) / 1000, request_model: 'example-default', request_cancelled: true, request_elapsed_s: 5, completion_tokens: 52256, request_last_user_preview: 'PRIVATE-PROMPT', ...extra });
    const runRoute = async (route = { providerId: 'example-api' }) => {
      const [queued] = await startRuns({ routes: [{ ...route, effort: 'xhigh' }], pages: PAGES.slice(0, 1) });
      return (await settled(queued.id)).pages[0];
    };
    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'mtplx-home-'));
      await mkdir(join(home, 'logs'));
      vi.stubEnv('MTPLX_HOME', home);
      isMtplxProvider.mockReturnValue(true);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      isMtplxProvider.mockReturnValue(false);
      await rm(home, { recursive: true, force: true });
    });

    it('reports reasoning with no answer when one logged request is attributable to the run', async () => {
      timeoutError();
      await writeFile(join(home, 'logs', 'request-log-8000.jsonl'), `${logLine(-3_600_000)}\n${logLine(10_000)}\n`);
      const page = await runRoute();
      expect(page.error).toBe('CLI run timed out after 1200s The run ended reasoning-only: MTPLX generated 52256 completion tokens before the deadline and no answer text was received.');
      expect(page.html).toBe('');
      expect(JSON.stringify(page)).not.toContain('PRIVATE-PROMPT');
      expect(runPromptThroughProvider.mock.calls[0][0]).toMatchObject({ model: 'example-default', effort: 'xhigh', allowFallback: false });
    });

    it('matches the served model in an OpenCode timeout even when the route model is prefixed', async () => {
      timeoutError();
      isMtplxProvider.mockReturnValue(false);
      const model = providers['opencode-mtplx'].models[0];
      await writeFile(join(home, 'logs', 'request-log-8000.jsonl'), `${logLine(10_000, { request_model: model })}\n`);
      const page = await runRoute({ providerId: 'opencode-mtplx', model: `mtplx/${model}` });
      expect(page.error).toContain('MTPLX generated 52256 completion tokens');
      expect(page.html).toBe('');
    });

    it('attributes one OpenCode request that MTPLX logs as both a cancellation and a final summary', async () => {
      timeoutError();
      const model = providers['opencode-mtplx'].models[0];
      const shared = { request_id: 'chatcmpl-cancelled', request_model: model };
      await writeFile(join(home, 'logs', 'request-log-8000.jsonl'), [
        // The just-finished plan's end timestamp is inside the clock slack,
        // but its earlier start proves it isn't the timed-out page.
        logLine(0, { request_model: model, request_cancelled: undefined, request_elapsed_s: 240 }),
        logLine(10_000, { ...shared, stream_cancelled_by_client: true, completion_tokens: 52738 }),
        logLine(10_050, { ...shared, request_cancelled: undefined, completion_tokens: 52738 }),
      ].join('\n'));
      const page = await runRoute({ providerId: 'opencode-mtplx', model });
      expect(page.error).toContain('MTPLX generated 52738 completion tokens');
      expect(page.html).toBe('');
    });

    it.each([
      ['concurrent requests', (l) => `${l(10_000)}\n${l(20_000, { request_id: 'other' })}\n`],
      ['a request another client finished normally', (l) => `${l(10_000, { request_cancelled: false })}\n`],
      ['a request that began before the run', (l) => `${l(10_000, { request_elapsed_s: 7_200 })}\n`],
      ['another model', (l) => `${l(10_000, { request_model: 'someone-else' })}\n`],
      ['no request in the window', (l) => `${l(-3_600_000)}\n`],
      ['a request that produced no tokens', (l) => `${l(10_000, { completion_tokens: 0 })}\n`],
    ])('keeps the generic timeout for %s', async (_name, log) => {
      timeoutError();
      await writeFile(join(home, 'logs', 'request-log-8000.jsonl'), log(logLine));
      expect((await runRoute()).error).toBe('CLI run timed out after 1200s');
    });

    it('keeps the generic timeout when the log is missing or the failure is not a timeout', async () => {
      timeoutError();
      expect((await runRoute()).error).toBe('CLI run timed out after 1200s');
      runPromptThroughProvider.mockRejectedValue(new Error('boom'));
      await writeFile(join(home, 'logs', 'request-log-8000.jsonl'), `${logLine(10_000)}\n`);
      expect((await runRoute()).error).toBe('boom');
    });
  });

  it.each(['gone', 'disabled-provider'])('refuses an unavailable provider (%s) before queueing anything', async (providerId) => {
    await expect(startRuns({ routes: [{ providerId }], pages: PAGES })).rejects.toMatchObject({ status: 409, code: 'HTML_PAGES_PROVIDER_UNAVAILABLE' });
    expect(store.size).toBe(0);
  });

  it('stores a restricted CLI as chat-only and resumes it that way', async () => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : 'a written plan, not a document' }));
    const [queued] = await startRuns({ routes: [{ providerId: 'example-cli', allowTools: false }], pages: [PAGES[0]] });
    expect(queued).toMatchObject({ allowTools: false, toolAccess: 'restricted' });
    expect((await settled(queued.id)).pages[0].html).toBe('');
    expect(runPromptThroughProvider.mock.calls.at(-1)[0]).toMatchObject({ toolFree: true });
    expect(runPromptThroughProvider.mock.calls.at(-1)[0].prompt).not.toContain('page.html');
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : goodPage }));
    await resumeRun(queued.id);
    expect((await settled(queued.id)).pages[0].html).toBe(goodPage);
    expect(runPromptThroughProvider.mock.calls.at(-1)[0].toolFree).toBe(true);
    expect((await readRun(queued.id)).allowTools).toBe(false);
  });

  it('defaults local models and gateways to restricted, known CLIs to full access, and keeps MTPLX OpenCode tool-free', async () => {
    generate.mockResolvedValue({ text: goodPage });
    runPromptThroughProvider.mockResolvedValue({ text: goodPage });
    const [local] = await startRuns({ models: [{ backend: 'ollama', modelId: 'example-coder:7b' }], pages: [PAGES[0]] });
    const [overridden] = await startRuns({ models: [{ backend: 'ollama', modelId: 'example-coder:7b', allowTools: true }], pages: [PAGES[0]] });
    const [cli] = await startRuns({ routes: [{ providerId: 'example-cli' }], pages: [PAGES[0]] });
    providers.openrouter = { name: 'OpenRouter', type: 'api' };
    const [gateway] = await startRuns({ routes: [{ providerId: 'openrouter' }], pages: [PAGES[0]] });
    const [forced] = await startRuns({
      routes: [{ providerId: 'opencode-mtplx', model: providers['opencode-mtplx'].models[0], allowTools: true }],
      pages: [PAGES[0]],
    });
    expect(local).toMatchObject({ allowTools: false, toolAccess: 'restricted' });
    expect(overridden).toMatchObject({ allowTools: true, toolAccess: 'full' });
    expect(cli).toMatchObject({ allowTools: true, toolAccess: 'full' });
    expect(gateway).toMatchObject({ allowTools: false, toolAccess: 'restricted' });
    expect(forced).toMatchObject({ allowTools: false, toolAccess: 'forced' });
    // A run left queued would execute under the next case's mock, which writes into the cwd it is given.
    await Promise.all([local, overridden, cli, gateway, forced].map((run) => settled(run.id)));
    delete providers.openrouter;
  });

  it('keeps a written HTML file when the CLI reply is only a plan that mentions the doctype', async () => {
    const prose = 'Nothing is committed. After you approve this plan, the reply is only the document, starting at `<!doctype html>`.';
    runPromptThroughProvider.mockImplementation(async ({ prompt, cwd }) => {
      if (isPlanRequest(prompt)) return { text: PLAN };
      await writeFile(join(cwd, 'page.html'), goodPage);
      return { text: prose };
    });
    const [queued] = await startRuns({ routes: [{ providerId: 'example-cli' }], pages: [PAGES[0]] });
    const run = await settled(queued.id);
    expect(run.pages[0]).toMatchObject({ html: goodPage, error: null });
    expect(run.pages[0].html).not.toContain('Nothing is committed');
    expect(run.status).toBe('complete');
  });

  it.each(['antigravity-cli', 'antigravity-tui', 'example-tui', 'example-sandbox'])('runs %s directly through the shared prompt runner with toolFree disabled', async (providerId) => {
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : goodPage }));
    const [queued] = await startRuns({ routes: [{ providerId, model: 'custom-model', effort: 'high' }], pages: PAGES.slice(0, 1) });
    const run = await settled(queued.id);
    expect(run).toMatchObject({ status: 'complete', error: null, detail: { verdict: 'passed', rendered: 1 } });
    expect(runPromptThroughProvider.mock.lastCall[0]).toMatchObject({
      provider: expect.objectContaining({ id: providerId, type: providers[providerId].type }),
      model: 'custom-model', effort: 'high', allowFallback: false, reportFailure: false, toolFree: false, source: 'html-pages-bench',
    });
  });

  it('fails the saved route before dispatch if the provider is disabled after admission', async () => {
    getProviderById.mockResolvedValueOnce({ id: 'antigravity-tui', enabled: true, defaultModel: 'example-default', ...providers['antigravity-tui'] });
    getProviderById.mockResolvedValueOnce({ id: 'antigravity-tui', enabled: false, defaultModel: 'example-default', ...providers['antigravity-tui'] });
    const [queued] = await startRuns({ routes: [{ providerId: 'antigravity-tui' }], pages: PAGES });
    await expect(settled(queued.id)).resolves.toMatchObject({
      status: 'failed', pages: [], error: expect.stringContaining('is unavailable'),
    });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});

describe('pageFile', () => {
  it('answers a page file and its download name, written from the record if missing, and 404s a page with no HTML', async () => {
    replyWith({ text: goodPage, timings: null }, { text: 'sorry, no page', timings: null });
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    await settled(queued.id);
    await expect(pageFile(queued.id, 0)).resolves.toEqual({ path: `/files/${queued.id}/1.html`, fileName: '1-page.html' });
    expect(ensurePageFile).toHaveBeenCalledWith(expect.objectContaining({ id: queued.id }), 0);
    await expect(pageFile(queued.id, 1)).rejects.toMatchObject({ status: 404, code: 'HTML_PAGES_PAGE_NOT_FOUND' });
    await expect(pageFile('htmlpages-missing', 0)).rejects.toMatchObject({ status: 404 });
  });

  it('removes a deleted run\'s page files', async () => {
    generate.mockResolvedValue({ text: goodPage, timings: null });
    const [queued] = await startRuns({ models: [model], pages: [PAGES[0]] });
    await settled(queued.id);
    await removeRun(queued.id);
    expect(removeRunFiles).toHaveBeenCalledWith(queued.id);
  });
});

describe('listRuns', () => {
  it('returns summaries without the generated HTML, plans or prompts, while a single run read keeps them', async () => {
    replyWith({ text: goodPage });
    const [queued] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    await settled(queued.id);
    const [summary] = await listRuns();
    for (const key of ['html', 'plan', 'planPrompt', 'prompt']) expect(summary.pages[0]).not.toHaveProperty(key);
    expect(summary).not.toHaveProperty('planPrompts');
    expect(summary.pages[0]).toMatchObject({ theme: PAGES[0], passed: 6, total: 6 });
    expect((await readRun(queued.id)).pages[0]).toMatchObject({ html: goodPage, plan: PLAN });
  });

  it('keeps summarizeRun idempotent when a page already has musicChoice and lacks html', async () => {
    const htmlWithMusic = goodPage.replace('<script>', "<script>window.__MUSIC_CHOICE__ = ['web-audio', 'portos-music'];");
    const fullRun = {
      id: 'music-run',
      status: 'complete',
      deleted: false,
      prompts: ['render prompt'],
      planPrompts: ['plan prompt'],
      pages: [
        { theme: PAGES[0], html: htmlWithMusic, plan: PLAN, planPrompt: 'p1', prompt: 'r1', passed: 6, total: 6 },
        { theme: PAGES[1], html: goodPage, plan: PLAN, planPrompt: 'p2', prompt: 'r2', passed: 6, total: 6 },
      ],
    };

    const firstPass = summarizeRun(fullRun);
    expect(firstPass.pages[0].musicChoice).toEqual([
      { id: 'web-audio', label: 'In-document Web Audio', available: true },
      { id: 'portos-music', label: 'PortOS music tools', available: true },
    ]);
    expect(firstPass.pages[1]).not.toHaveProperty('musicChoice');

    // Re-running summarizeRun on an already-summarized row (no html) produces the exact same shape.
    expect(summarizeRun(firstPass)).toEqual(firstPass);

    // When db.listRuns returns precomputed summaries (no html), listRuns preserves musicChoice verbatim.
    store.set('music-run', firstPass);
    const [listed] = await listRuns();
    expect(listed).toEqual(firstPass);
  });
});

describe('interrupted and deleted runs', () => {
  it('reports a run left active by a previous process as failed, not as still running', async () => {
    store.set('stale', { id: 'stale', status: 'generating', deleted: false, pages: [] });
    const runs = await listRuns();
    expect(runs.find((r) => r.id === 'stale')).toMatchObject({ status: 'failed', error: expect.stringContaining('restart') });
    expect(generate).not.toHaveBeenCalled();
  });

  it('omits a cut-off run deleted before markInterrupted and still returns the rest', async () => {
    store.set('gone', { id: 'gone', status: 'queued', deleted: false, pages: [] });
    store.set('kept', { id: 'kept', status: 'complete', deleted: false, pages: [{ theme: 'kept theme', passed: 1, total: 1 }] });
    mutateRun.mockImplementationOnce(async () => {
      const err = new Error('HTML pages run not found');
      err.status = 404;
      err.code = 'NOT_FOUND';
      throw err;
    });
    const runs = await listRuns();
    expect(runs.map((r) => r.id)).toEqual(['kept']);
  });

  it('stops a generating run when it is deleted and never stores its late page', async () => {
    let release;
    generate.mockImplementation(({ signal }) => new Promise((resolve) => {
      release = () => resolve({ text: goodPage });
      signal.addEventListener('abort', release);
    }));
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    await removeRun(queued.id);
    release();
    await vi.waitFor(() => expect(store.get(queued.id).deleted).toBe(true));
    expect(store.get(queued.id).pages).toHaveLength(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('drops a deleted run that is waiting on the accelerator and lets the next queued run start', async () => {
    let calls = 0;
    claimHeavyLocalJob.mockImplementation(({ signal }) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          const finish = () => resolve({ ok: false, aborted: true, message: 'cancelled', release: vi.fn(async () => {}) });
          if (signal?.aborted) finish();
          else signal.addEventListener('abort', finish, { once: true });
        });
      }
      return { ok: true, release: vi.fn(async () => {}) };
    });
    generate.mockResolvedValue({ text: goodPage });
    const [waiting, next] = await startRuns({ models: [model, { backend: 'ollama', modelId: 'example-coder:7b' }], pages: [PAGES[0]] });
    await vi.waitFor(() => expect(claimHeavyLocalJob).toHaveBeenCalled());
    expect(claimHeavyLocalJob.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    await removeRun(waiting.id);
    const run = await settled(next.id);
    expect(run.status).toBe('complete');
    expect(store.get(waiting.id).deleted).toBe(true);
    expect(store.get(waiting.id).status).not.toBe('failed');
    await vi.waitFor(() => expect(listActiveRenders().filter((item) => item.kind === 'html-pages')).toHaveLength(0));
  });

  it('forwards the run abort signal into an MTPLX checkpoint switch so a delete unblocks the queue', async () => {
    runOnMtplxCheckpoint.mockImplementation((_model, _fn, options) => new Promise((_resolve, reject) => {
      const fail = () => reject(Object.assign(new Error('The MTPLX checkpoint switch was aborted'), { name: 'AbortError' }));
      if (options?.signal?.aborted) fail();
      else options?.signal?.addEventListener('abort', fail, { once: true });
    }));
    generate.mockResolvedValue({ text: goodPage });
    const [switching, next] = await startRuns({
      models: [{ backend: 'mtplx', modelId: 'Example/Other-MTPLX' }, model],
      pages: [PAGES[0]],
    });
    await vi.waitFor(() => expect(runOnMtplxCheckpoint).toHaveBeenCalled());
    expect(runOnMtplxCheckpoint.mock.calls[0][2]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await removeRun(switching.id);
    expect((await settled(next.id)).status).toBe('complete');
    await vi.waitFor(() => expect(listActiveRenders().filter((item) => item.kind === 'html-pages')).toHaveLength(0));
  });

  it('shows a queued or generating run in Live activity until it settles, so the updater waits for it', async () => {
    let release;
    generate.mockImplementation(({ prompt }) => (isPlanRequest(prompt)
      ? Promise.resolve({ text: PLAN })
      : new Promise((resolve) => { release = () => resolve({ text: goodPage }); })));
    const [queued] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'html-pages', noun: 'HTML pages run', to: '/html-pages' })]);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    expect((await readRun(queued.id)).status).toBe('generating');
    release();
    await settled(queued.id);
    await vi.waitFor(() => expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0));
  });
});

describe('resumeRun', () => {
  const cutOff = (pages) => store.set('cut', {
    id: 'cut', ...model, pageCount: 2, themes: PAGES, prompts: ['first prompt', 'second prompt'], status: 'generating',
    progress: { done: pages.length, total: 2 }, pages, detail: null, error: null, deleted: false,
  });

  it('resumes a saved TUI route directly through the shared prompt runner', async () => {
    cutOff([{ theme: PAGES[0], html: goodPage }]);
    const saved = { ...store.get('cut'), status: 'failed', route: { providerId: 'antigravity-tui', model: 'example-default', effort: 'high' } };
    store.set('cut', saved);
    runPromptThroughProvider.mockResolvedValue({ text: goodPage });
    await expect(resumeRun('cut')).resolves.toMatchObject({ status: 'queued', progress: { done: 1, total: 2 } });
    const run = await settled('cut');
    expect(run.status).toBe('complete');
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: expect.objectContaining({ id: 'antigravity-tui', type: 'tui' }),
      model: 'example-default', effort: 'high', toolFree: false, allowFallback: false,
    }));
  });

  it('re-queues a run a restart cut off from its first unfinished page, with the prompts it recorded', async () => {
    cutOff([{ theme: PAGES[0], html: goodPage }]);
    expect((await readRun('cut')).status).toBe('failed');
    generate.mockResolvedValue({ text: goodPage });
    const resumed = await resumeRun('cut');
    expect(resumed).toMatchObject({ status: 'queued', error: null, progress: { done: 1, total: 2 } });
    const run = await settled('cut');
    expect(run.status).toBe('complete');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].prompt).toBe('second prompt');
    expect(run.pages.map((p) => p.theme)).toEqual(PAGES);
  });

  it('redoes only a page that came back without HTML, keeping a passing page after it in place', async () => {
    cutOff([{ theme: PAGES[0], html: '', error: 'model server went away' }, { theme: PAGES[1], html: goodPage, passed: 6, total: 6 }]);
    generate.mockResolvedValue({ text: goodPage });
    await expect(resumeRun('cut')).resolves.toMatchObject({ status: 'queued', progress: { done: 1, total: 2 } });
    const run = await settled('cut');
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual(['first prompt']);
    expect(run.pages.map((p) => p.theme)).toEqual(PAGES);
    expect(run.pages.every((p) => p.html === goodPage)).toBe(true);
  });

  it('retries a finished run from its first page that failed a check, keeping the passing pages before it', async () => {
    replyWith({ text: goodPage }, { text: goodPage.replace('</html>', '') });
    const [queued] = await startRuns({ models: [model], pages: PAGES });
    expect((await settled(queued.id)).detail.verdict).toBe('partial');
    await vi.waitFor(() => expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0));
    generate.mockClear();
    replyWith({ text: goodPage });
    await expect(resumeRun(queued.id)).resolves.toMatchObject({ status: 'queued', progress: { done: 1, total: 2 } });
    const run = await vi.waitFor(async () => {
      const current = await readRun(queued.id);
      expect(current.detail?.verdict).toBe('passed');
      return current;
    });
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual([queued.planPrompts[1], htmlPagePrompt(PAGES[1], PLAN)]);
    expect(run.pages.map((p) => p.html)).toEqual([goodPage, goodPage]);
  });

  describe('a page the store cut short', () => {
    const route = { providerId: 'example-tui', providerName: 'Example TUI', model: 'example-default', effort: 'high' };
    const cutPage = goodPage.slice(0, goodPage.indexOf('</html>'));
    afterEach(() => {
      listProviderRuns.mockReset().mockResolvedValue({ runs: [], total: 0 });
      getRunOutput.mockReset().mockResolvedValue(null);
    });
    const storeCut = (page) => store.set('cut', {
      id: 'cut', backend: 'provider', modelId: 'example-default', route, pageCount: 1, themes: PAGES.slice(0, 1), prompts: ['first prompt'],
      status: 'complete', progress: { done: 1, total: 1 }, pages: [{ theme: PAGES[0], html: cutPage, passed: 5, total: 6, finishedAt: '2026-01-02T03:04:05.000Z', ...page }],
      detail: null, error: null, deleted: false,
    });

    it('restores the whole page from the provider run that wrote it, without calling a model', async () => {
      storeCut({});
      listProviderRuns.mockResolvedValue({ runs: [
        { id: 'other-model', providerId: 'example-tui', model: 'another-model', endTime: '2026-01-02T03:04:00.000Z' },
        { id: 'too-early', providerId: 'example-tui', model: 'example-default', endTime: '2026-01-01T03:04:00.000Z' },
        { id: 'writer', providerId: 'example-tui', model: 'example-default', endTime: '2026-01-02T03:03:58.000Z' },
      ] });
      getRunOutput.mockImplementation(async (id) => (id === 'writer' ? `Wrote the page.\n${goodPage}\n` : `\n${goodPage.replace('<body>', '<body>other')}`));
      await expect(resumeRun('cut')).resolves.toMatchObject({ status: 'complete', detail: { verdict: 'passed' } });
      expect(store.get('cut').pages[0]).toMatchObject({ html: goodPage, passed: 6, total: 6, error: null });
      expect(getRunOutput.mock.calls.map(([id]) => id)).toEqual(['writer']);
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
      expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0);
    });

    it('reads only the run a newer page recorded, and regenerates when its output holds a different page', async () => {
      storeCut({ agentRunId: 'recorded' });
      getRunOutput.mockResolvedValue(goodPage.replace('<head>', '<head><meta name="x">'));
      runPromptThroughProvider.mockResolvedValue({ text: goodPage });
      await expect(resumeRun('cut')).resolves.toMatchObject({ status: 'queued' });
      expect(listProviderRuns).not.toHaveBeenCalled();
      expect(getRunOutput).toHaveBeenCalledWith('recorded');
      expect((await settled('cut')).pages[0].html).toBe(goodPage);
    });
  });

  it('keeps a recovered later page while regenerating an earlier one that cannot be recovered', async () => {
    const route = { providerId: 'example-tui', providerName: 'Example TUI', model: 'example-default', effort: 'high' };
    const cutPage = goodPage.slice(0, goodPage.indexOf('</html>'));
    store.set('cut', {
      id: 'cut', backend: 'provider', modelId: 'example-default', route, pageCount: 2, themes: PAGES, prompts: ['first prompt', 'second prompt'],
      status: 'complete', progress: { done: 2, total: 2 }, detail: null, error: null, deleted: false,
      pages: [
        { theme: PAGES[0], html: cutPage, passed: 5, total: 6, agentRunId: 'gone' },
        { theme: PAGES[1], html: cutPage, passed: 5, total: 6, agentRunId: 'kept' },
      ],
    });
    const recoveredPage = goodPage.replace('<body>', '<body><p>recovered</p>');
    const freshPage = goodPage.replace('<body>', '<body><p>fresh</p>');
    store.get('cut').pages[1].html = recoveredPage.slice(0, recoveredPage.indexOf('</html>'));
    getRunOutput.mockImplementation(async (id) => (id === 'kept' ? recoveredPage : null));
    runPromptThroughProvider.mockResolvedValue({ text: freshPage });
    await expect(resumeRun('cut')).resolves.toMatchObject({ status: 'queued', progress: { done: 1, total: 2 } });
    const run = await settled('cut');
    expect(runPromptThroughProvider).toHaveBeenCalledTimes(1);
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain('first prompt');
    expect(run.pages.map((p) => p.html)).toEqual([freshPage, recoveredPage]);
    getRunOutput.mockReset().mockResolvedValue(null);
  });

  it('records the provider run that wrote each page', async () => {
    runPromptThroughProvider.mockImplementation(async ({ prompt, onRunCreated }) => {
      onRunCreated?.('provider-run-1');
      return { text: isPlanRequest(prompt) ? PLAN : goodPage };
    });
    const [queued] = await startRuns({ routes: [{ providerId: 'example-tui', model: 'example-default' }], pages: PAGES.slice(0, 1) });
    expect((await settled(queued.id)).pages[0].agentRunId).toBe('provider-run-1');
  });

  it('refuses a document over the page limit instead of storing a cut copy', async () => {
    const huge = goodPage.replace('</script>', `${'x'.repeat(8_000_001)}</script>`);
    runPromptThroughProvider.mockImplementation(async ({ prompt }) => ({ text: isPlanRequest(prompt) ? PLAN : huge }));
    const [queued] = await startRuns({ routes: [{ providerId: 'example-tui', model: 'example-default' }], pages: PAGES.slice(0, 1) });
    const [page] = (await settled(queued.id)).pages;
    expect(page.html).toBe('');
    expect(page.error).toMatch(/^The document is 8\.0 MB, over the 8\.0 MB page limit\.$/);
  });

  it('refuses a run whose every page passed and a run that is still live', async () => {
    generate.mockResolvedValue({ text: goodPage });
    const [done] = await startRuns({ models: [model], pages: PAGES.slice(0, 1) });
    await expect(resumeRun(done.id)).rejects.toMatchObject({ status: 409, code: 'HTML_PAGES_RUN_ACTIVE' });
    await settled(done.id);
    await vi.waitFor(() => expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0));
    await expect(resumeRun(done.id)).rejects.toMatchObject({ status: 409, code: 'HTML_PAGES_RUN_NOT_RESUMABLE' });
    expect(listActiveRenders().filter((r) => r.kind === 'html-pages')).toHaveLength(0);
  });
});


describe('animated story challenges', () => {
  it('offers The Last Resort, keeps Relay Nine labeled, and fits the variation seed in the brief cap', () => {
    expect(HTML_STORY_CHALLENGES.map((c) => c.id)).toEqual([
      ...[30, 60, 90, 150].map((d) => `story-baseline-v7-${d}s`),
      ...[30, 60, 90, 150].map((d) => `story-last-resort-variations-v6-${d}s`),
      'story-beat-video-v2-75s',
      HTML_STORY_DIRECTOR,
    ]);
    expect(HTML_STORY_BASELINE).toBe('story-baseline-v7-30s');
    expect(HTML_STORY_LAST_RESORT_VARIATIONS).toBe('story-last-resort-variations-v6-30s');
    expect(htmlStoryRunLabel('story-baseline-v5-60s')).toBe('The Last Resort (60 s)');
    expect(htmlStoryRunLabel('story-last-resort-variations-v4-60s')).toBe('The Last Resort variations (60 s)');
    expect(htmlStoryRunLabel('story-baseline-v4-60s')).toBe('The Last Resort v4 (60 s)');
    expect(htmlStoryChallenge('story-baseline-v4-60s').brief).toContain('tilt-shift miniature');
    expect(htmlStoryRunLabel('story-last-resort-variations-v3-90s')).toBe('The Last Resort v4 variations (90 s)');
    expect(htmlStoryRunLabel(HTML_STORY_BASELINE_V1)).toBe('Story baseline v1');
    expect(htmlStoryRunLabel(HTML_STORY_BASELINE_V2)).toBe('The Last Resort (50 s)');
    expect(htmlStoryRunLabel(HTML_STORY_BASELINE_V3)).toBe('The Last Resort v3 (150 s)');
    expect(htmlStoryRunLabel(HTML_STORY_BASELINE)).toBe('The Last Resort (30 s)');
    expect(htmlStoryRunLabel(HTML_STORY_LAST_RESORT_VARIATIONS)).toBe('The Last Resort variations (30 s)');
    for (const challenge of HTML_STORY_CHALLENGES.filter((c) => c.mode === 'director')) {
      expect(challenge.brief.length).toBeLessThanOrEqual(HTML_BRIEF_MAX_CHARS);
    }
    expect(htmlStoryRunLabel(HTML_STORY_DIRECTOR)).toBe('Story director v1');
    expect(htmlStoryChallenge(HTML_STORY_BASELINE_V1).brief).toContain('Last Light at Relay Nine');
    const seed = HTML_STORY_CHALLENGES.find((c) => c.id === HTML_STORY_LAST_RESORT_VARIATIONS).brief;
    expect(seed.length).toBeLessThanOrEqual(HTML_BRIEF_MAX_CHARS);
    expect(seed).toContain('EXECUTE LAST_RESORT');
    expect(htmlStoryRequests(HTML_STORY_BASELINE_V1).render).toContain('Last Light at Relay Nine');
  });

  it.each([30, 60, 90, 150])('stages the reveal, contact and response separately in the %i s cut', (duration) => {
    const previous = htmlStoryChallenge(`story-baseline-v6-${duration}s`);
    expect(previous.brief).toContain('The children watch the flowers come down');
    expect(htmlStoryChallenge(`story-last-resort-variations-v5-${duration}s`).brief).toContain('the first flowers in the film');

    const fixed = htmlStoryChallenge(`story-baseline-v7-${duration}s`);
    const beats = [...fixed.brief.matchAll(/^(\d+\.\d)–(\d+\.\d) \| (.+)$/gm)];
    expect(beats).toHaveLength(7);
    let cursor = 0;
    for (const [, start, end, direction] of beats) {
      expect(Number(start)).toBe(cursor);
      expect(Number(end)).toBeGreaterThan(cursor);
      for (const [, cue] of direction.matchAll(/(\d+\.\d) s\b/g)) {
        expect(Number(cue)).toBeGreaterThanOrEqual(cursor);
        expect(Number(cue)).toBeLessThanOrEqual(Number(end));
      }
      cursor = Number(end);
    }
    expect(cursor).toBe(duration);
    const [, reveal, , gift] = beats.at(-1);
    expect(fixed.brief).toContain(`cargo until ${reveal} s`);
    expect(gift).toContain(`At ${reveal} s flowers release`);
    const contact = Number(gift.match(/At (\d+\.\d) s the flower lands/)[1]);
    const offer = Number(gift.match(/At (\d+\.\d) s the older child offers/)[1]);
    expect(contact).toBeGreaterThan(Number(reveal));
    expect(offer).toBeGreaterThan(contact);
    expect(offer).toBeLessThanOrEqual(duration - 2);

    const variation = htmlStoryChallenge(`story-last-resort-variations-v6-${duration}s`);
    const { plan, render } = htmlStoryRequests(variation, variation.brief);
    expect(plan).toContain("release, first contact and the child's response");
    expect(render).toContain('Turn the protective gesture into an act of giving');
    expect(render).not.toContain('blue bowl');
  });

  it('keeps the original music video run readable at 150 seconds', () => {
    const { render } = htmlStoryRequests('story-beat-video-v1');
    expect(htmlStoryRunLabel('story-beat-video-v1')).toBe('Beat-aware music video (150 s)');
    expect(render).toContain('Compose and direct an original 150-second music video.');
    expect(render).toContain('4,500 frames');
    expect(render).toContain('7,200,000 sample frames');
  });

  it.each([
    [45, '1,350', '2,160,000'],
    [63, '1,890', '3,024,000'],
    [75, '2,250', '3,600,000'],
    [90, '2,700', '4,320,000'],
  ])('sends one pure-code music video brief with the exact %i s contract', async (seconds, frames, samples) => {
    const storyChallenge = `story-beat-video-v2-${seconds}s`;
    generate.mockResolvedValue({ text: goodPage });
    const [queued] = await startRuns({ models: [model], storyChallenge });
    const done = await settled(queued.id);
    const { render } = htmlStoryRequests(storyChallenge);
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual([render]);
    expect(done.pages[0]).toMatchObject({ prompt: render, planPrompt: null });
    expect(htmlStoryRunLabel(storyChallenge)).toBe(`Beat-aware music video (${seconds} s)`);
    expect(render).toContain('between 45 and 90 seconds');
    expect(render).toContain(`make it exactly ${seconds} seconds`);
    expect(render).toContain('one deterministic event timeline shared by renderAudio() and renderAt(t)');
    expect(render).toContain('six named sync cues');
    expect(render).toContain(`${frames} frames`);
    expect(render).toContain(`${samples} sample frames`);
    expect(render).toContain(`[0, ${seconds}]`);
    expect(render).toContain('OfflineAudioContext');
    expect(htmlStoryMusicChoice(render)).toEqual([{ id: 'web-audio', label: 'In-document Web Audio', available: true }]);
    expect(render).not.toMatch(/The Last Resort|portos-music|supercollider|music_create/);
  });

  it('sends the shipped, full baseline once per model with no planning request', async () => {
    generate.mockResolvedValue({ text: goodPage });
    const requests = htmlStoryRequests(HTML_STORY_BASELINE);
    const [first, second] = await startRuns({
      models: [model, { backend: 'mtplx', modelId: 'Example/Other-MTPLX' }],
      storyChallenge: HTML_STORY_BASELINE,
    });
    const [one, two] = await Promise.all([settled(first.id), settled(second.id)]);
    expect(requests.render).toContain('The Last Resort');
    expect(requests.render).toContain('EXECUTE LAST_RESORT');
    expect(requests.render).toContain('One look for the whole film');
    expect(requests.render).toContain("drone's chevron and serial are part of the world");
    expect(requests.render).toContain('No people until the village');
    expect(requests.render).not.toMatch(/HUMAN CHILD|DEER 0\.91|point-cloud|tilt-shift|toy/);
    expect(requests.render).not.toContain('Last Light at Relay Nine');
    expect(requests.render).toContain('window.renderAudio()');
    expect(requests.render).toContain('1,440,000 sample frames');
    expect(requests.render).toContain('[0, 30]');
    expect(requests.render).toContain('flowers release and fall');
    const long = htmlStoryRequests('story-baseline-v7-150s').render;
    expect(long).toContain('7,200,000 sample frames');
    expect(long).toContain('before 100.0 s');
    expect(htmlStoryRequests(HTML_STORY_BASELINE_V3).render).toContain('7,200,000 sample frames');
    expect(htmlStoryRequests(HTML_STORY_BASELINE_V3).render).toContain('[0, 150]');
    expect(requests.render).toContain('__MUSIC_CHOICE__');
    expect(requests.render).not.toMatch(/walzer/i);
    expect(htmlStoryRequests(HTML_STORY_LAST_RESORT_VARIATIONS, 'A seed.').plan).not.toMatch(/walzer/i);
    expect(htmlStoryRequests(HTML_STORY_BASELINE_V2).render).toContain('2,400,000 sample frames');
    expect(htmlStoryRequests(HTML_STORY_BASELINE_V2).render).toContain('[0, 50]');
    expect(htmlStoryMusicChoice("window.__MUSIC_CHOICE__ = ['web-audio', 'portos-music'];")).toEqual([
      { id: 'web-audio', label: 'In-document Web Audio', available: true },
      { id: 'portos-music', label: 'PortOS music tools', available: true },
    ]);
    expect(htmlStoryMusicChoice('window.__MUSIC_CHOICE__ = ["walzer"];')[0].available).toBe(false);
    expect(requests.render.length).toBeGreaterThan(4000);
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual([requests.render, requests.render]);
    for (const run of [one, two]) {
      expect(run.storyChallenge).toBe(HTML_STORY_BASELINE);
      expect(run.pages[0]).toMatchObject({ theme: expect.stringContaining('The Last Resort'), prompt: requests.render, planPrompt: null });
    }
  });

  it.each([HTML_STORY_DIRECTOR, HTML_STORY_LAST_RESORT_VARIATIONS])('makes the Director and render independent requests for %s and records the exact handoff', async (storyChallenge) => {
    const seed = '  A carousel moves once a year.\n Show why.  ';
    const plan = 'The Still Point\n0–9 s: a carousel animal notices its shadow move.';
    const { plan: planning, render } = htmlStoryRequests(storyChallenge, seed);
    const production = htmlStoryDirectedRenderPrompt(plan, render);
    generate.mockResolvedValueOnce({ text: plan }).mockResolvedValueOnce({ text: goodPage });
    const [queued] = await startRuns({ models: [model], storyChallenge, pages: [seed] });
    const done = await settled(queued.id);
    expect(generate.mock.calls.map(([args]) => [args.modelId, args.prompt])).toEqual([[model.modelId, planning], [model.modelId, production]]);
    expect(planning).toContain(seed);
    expect(production).toContain(seed);
    expect(done.pages[0]).toMatchObject({ planPrompt: planning, plan, prompt: production, html: goodPage });
  });

  it('runs a saved custom task from its brief or seed, and copies the task onto the run', async () => {
    const id = 'custom-0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const locked = htmlStoryCustomChallenge({ id, title: 'Paper Boats', mode: 'fixed', durationSec: 45, brief: 'Paper boats cross a flooded street at dusk.' });
    customTasks.getCustomChallenge.mockImplementation(async (taskId) => (taskId === id ? locked : null));
    generate.mockResolvedValue({ text: goodPage });
    const [queued] = await startRuns({ models: [model], storyChallenge: id });
    const done = await settled(queued.id);
    const { render } = htmlStoryRequests(locked);
    expect(render).toContain('Paper boats cross a flooded street at dusk.');
    expect(render).toContain('[0, 45]');
    expect(render).toContain('2,160,000 sample frames');
    expect(generate.mock.calls.map(([args]) => args.prompt)).toEqual([render]);
    expect(done).toMatchObject({ storyChallenge: id, storyTask: { id, mode: 'fixed', durationSec: 45, runLabel: 'Paper Boats' } });
    await expect(startRuns({ models: [model], storyChallenge: id, pages: ['a seed'] })).rejects.toMatchObject({ status: 400 });

    const seeded = htmlStoryCustomChallenge({ id, title: 'Paper Boats', mode: 'director', durationSec: 45, brief: 'Paper boats.' });
    customTasks.getCustomChallenge.mockResolvedValue(seeded);
    generate.mockReset().mockResolvedValueOnce({ text: PLAN }).mockResolvedValueOnce({ text: goodPage });
    const [directed] = await startRuns({ models: [model], storyChallenge: id, pages: ['Paper boats, at night.'] });
    const planned = await settled(directed.id);
    expect(generate.mock.calls[0][0].prompt).toContain('Paper boats, at night.');
    expect(generate.mock.calls[0][0].prompt).toContain('0.0–45.0 s');
    expect(planned.pages[0].prompt).toBe(htmlStoryDirectedRenderPrompt(PLAN, htmlStoryRequests(seeded, 'Paper boats, at night.').render));

    customTasks.getCustomChallenge.mockResolvedValue(null);
    await expect(startRuns({ models: [model], storyChallenge: id })).rejects.toMatchObject({ status: 404 });
  });

  it('uses the Last Resort variation seed when the request does not replace it', async () => {
    const plan = 'The Last Resort, night variant\n0.0–50.0 s: the same drone, a different sky.';
    const seed = HTML_STORY_CHALLENGES.find((c) => c.id === HTML_STORY_LAST_RESORT_VARIATIONS).brief;
    const { plan: planning, render } = htmlStoryRequests(HTML_STORY_LAST_RESORT_VARIATIONS, seed);
    generate.mockResolvedValueOnce({ text: plan }).mockResolvedValueOnce({ text: goodPage });
    const [queued] = await startRuns({ models: [model], storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS });
    const done = await settled(queued.id);
    expect(done.storyChallenge).toBe(HTML_STORY_LAST_RESORT_VARIATIONS);
    expect(done.pages[0].planPrompt).toBe(planning);
    expect(done.pages[0].prompt).toBe(htmlStoryDirectedRenderPrompt(plan, render));
    expect(planning).toContain('EXECUTE LAST_RESORT');
  });

  it.each([HTML_STORY_DIRECTOR, HTML_STORY_LAST_RESORT_VARIATIONS])('does not send an unplanned render if %s fails, and can retry explicitly', async (storyChallenge) => {
    generate.mockResolvedValueOnce({ text: '', error: 'Model stopped' }).mockResolvedValueOnce({ text: PLAN }).mockResolvedValueOnce({ text: goodPage });
    const [queued] = await startRuns({ models: [model], storyChallenge });
    const failed = await settled(queued.id);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(failed.pages[0]).toMatchObject({ planError: 'Model stopped', error: 'Director stage failed: Model stopped', prompt: null, html: '' });
    expect(failed.detail.verdict).toBe('failed');
    await resumeRun(queued.id);
    const done = await settled(queued.id);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(done.pages[0].planPrompt).toBe(failed.pages[0].planPrompt);
    expect(done.pages[0].html).toBe(goodPage);
  });
});
