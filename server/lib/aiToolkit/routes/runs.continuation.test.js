import { describe, it, expect, vi } from 'vitest';
import express from '../../http/index.js';
import { toolkitRouteOptions } from '../../../test/helpers/testRouteOptions.js';
import { request } from '../../testHelper.js';
import { errorMiddleware } from '../../errorHandler.js';
import { createRunsRoutes } from './runs.js';
import { resolve } from 'node:path';

// Resume/continue on the Code Runner (#22995): the client sends the run id and
// its new instructions; the server builds the prompt once, for the preview and
// for the run, and refuses a continuation over the selected model's window.

const STORED = {
  'run-failed': {
    meta: { id: 'run-failed', success: false, error: 'Tool exited 1', errorAnalysis: { suggestedFix: 'Install the tool' } },
    prompt: 'Build the widget',
    output: 'partial output\nline two',
  },
  'run-ok': { meta: { id: 'run-ok', success: true }, prompt: 'Summarize the repo', output: null },
};

function makeApp({ providers = {}, activeProvider = null } = {}) {
  const runnerService = {
    getRun: vi.fn(async id => STORED[id]?.meta ?? null),
    getRunPrompt: vi.fn(async id => STORED[id]?.prompt ?? null),
    getRunOutput: vi.fn(async (id) => {
      if (!STORED[id]) return null;
      if (STORED[id].output === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return STORED[id].output;
    }),
    createRun: vi.fn(async () => ({
      runId: 'run-new', provider: { id: 'p-cli', type: 'cli', defaultModel: 'model-a' }, metadata: { id: 'run-new' }, timeout: 60_000,
    })),
    executeCliRun: vi.fn(async () => {}),
  };
  const providerService = {
    getProviderById: vi.fn(async id => providers[id] ?? null),
    getActiveProvider: vi.fn(async () => activeProvider),
  };
  const app = express();
  app.use(express.json());
  app.use('/api/runs', createRunsRoutes(runnerService, { ...toolkitRouteOptions, providerService, screenshotsDir: '/srv/shots' }));
  app.use(errorMiddleware);
  return { app, runnerService };
}

describe('Code Runner continuation (#22995)', () => {
  it('previews exactly the prompt a continued run executes, with every part counted', async () => {
    const { app, runnerService } = makeApp({ providers: { 'p-cli': { id: 'p-cli', type: 'cli', defaultModel: 'model-a' } } });
    const preview = await request(app).post('/api/runs/run-failed/continuation-preview')
      .send({ prompt: 'Try again with the tool installed', providerId: 'p-cli', model: 'model-a' });
    expect(preview.status).toBe(200);
    expect(preview.body.parts.map(p => [p.id, p.chars])).toEqual([
      ['previous-prompt', 'Build the widget'.length],
      ['previous-output', 'partial output\nline two'.length],
      ['error', 'Tool exited 1'.length],
      ['suggested-fix', 'Install the tool'.length],
      ['instructions', 'Try again with the tool installed'.length],
    ]);
    for (const part of preview.body.parts) expect(preview.body.prompt).toContain(part.text);
    expect(preview.body.chars).toBe(preview.body.prompt.length);
    expect(preview.body.limit).toBeNull();
    expect(preview.body.overLimit).toBe(false);

    const run = await request(app).post('/api/runs')
      .send({ prompt: 'Try again with the tool installed', providerId: 'p-cli', model: 'model-a', continueFromRunId: 'run-failed' });
    expect(run.status).toBe(202);
    expect(runnerService.createRun.mock.calls[0][0].prompt).toBe(preview.body.prompt);
    expect(runnerService.executeCliRun.mock.calls[0][0].prompt).toBe(preview.body.prompt);
  });

  it('previews, counts and sends the screenshots block with a continuation', async () => {
    const { app, runnerService } = makeApp({ providers: { 'p-cli': { id: 'p-cli', type: 'cli', defaultModel: 'model-a' } } });
    // The real createRun applies the finalizer; this stand-in does the same.
    runnerService.createRun.mockImplementation(async ({ prompt, finalizePrompt }) => {
      const provider = { id: 'p-cli', type: 'cli', defaultModel: 'model-a' };
      return { runId: 'run-new', provider, prompt: finalizePrompt(provider, 'model-a'), metadata: {}, timeout: 60_000 };
    });
    const body = { prompt: 'Look again', providerId: 'p-cli', screenshots: ['grab.png'] };
    const preview = await request(app).post('/api/runs/run-failed/continuation-preview').send(body);
    expect(preview.body.parts.at(-1)).toMatchObject({ id: 'screenshots' });
    expect(preview.body.prompt).toContain(resolve('/srv/shots', 'grab.png'));
    expect(preview.body.chars).toBe(preview.body.prompt.length);
    await request(app).post('/api/runs').send({ ...body, continueFromRunId: 'run-failed' });
    expect(runnerService.executeCliRun.mock.calls[0][0].prompt).toBe(preview.body.prompt);
  });

  it('continues a run that wrote no output with an empty output part', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/api/runs/run-ok/continuation-preview').send({ prompt: 'Now list the tests' });
    expect(res.status).toBe(200);
    expect(res.body.parts.map(p => p.id)).toEqual(['previous-prompt', 'previous-output', 'instructions']);
    expect(res.body.parts[1].chars).toBe(0);
  });

  it('refuses an over-limit continuation with its count and the limit, and runs nothing', async () => {
    const small = { id: 'p-small', type: 'api', defaultModel: 'small-model', contextWindow: 1_000 };
    const { app, runnerService } = makeApp({ providers: { 'p-small': small } });
    const instructions = 'x'.repeat(5_000);
    const preview = await request(app).post('/api/runs/run-failed/continuation-preview')
      .send({ prompt: instructions, providerId: 'p-small' });
    expect(preview.status).toBe(200);
    expect(preview.body.overLimit).toBe(true);
    expect(preview.body.limit).toMatchObject({ providerId: 'p-small', model: 'small-model', contextWindow: 1_000 });
    expect(preview.body.chars).toBeGreaterThan(preview.body.limit.maxChars);

    const run = await request(app).post('/api/runs')
      .send({ prompt: instructions, providerId: 'p-small', continueFromRunId: 'run-failed' });
    expect(run.status).toBe(422);
    expect(run.body.error).toContain(`${preview.body.chars} characters`);
    expect(run.body.error).toContain(`${preview.body.limit.maxChars}-character budget`);
    expect(run.body.error).toContain('small-model');
    expect(runnerService.createRun).not.toHaveBeenCalled();
  });

  it('measures the limit against the active provider when none is selected', async () => {
    const active = { id: 'p-active', type: 'api', defaultModel: 'active-model', contextWindow: 200_000 };
    const { app } = makeApp({ activeProvider: active });
    const res = await request(app).post('/api/runs/run-ok/continuation-preview').send({ prompt: 'Next' });
    expect(res.body.limit).toMatchObject({ providerId: 'p-active', model: 'active-model' });
    expect(res.body.overLimit).toBe(false);
  });

  it('answers 404 for a run that does not exist', async () => {
    const { app, runnerService } = makeApp();
    expect((await request(app).post('/api/runs/run-missing/continuation-preview').send({ prompt: 'x' })).status).toBe(404);
    const run = await request(app).post('/api/runs').send({ prompt: 'x', continueFromRunId: 'run-missing' });
    expect(run.status).toBe(404);
    expect(runnerService.createRun).not.toHaveBeenCalled();
  });
});
