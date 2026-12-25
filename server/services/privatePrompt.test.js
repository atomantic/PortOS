import { describe, it, expect, vi, beforeEach } from 'vitest';

const { startAIOp, statusOp, callProviderAISimple, runPromptThroughProvider } = vi.hoisted(() => {
  const statusOp = { update: vi.fn(), complete: vi.fn(), error: vi.fn() };
  return {
    statusOp,
    startAIOp: vi.fn(() => statusOp),
    callProviderAISimple: vi.fn(async () => ({ text: 'api answer' })),
    runPromptThroughProvider: vi.fn(async () => ({ text: 'cli answer' })),
  };
});

vi.mock('./aiStatusEvents.js', () => ({ startAIOp }));
vi.mock('./aiProvider.js', () => ({ callProviderAISimple }));
vi.mock('./promptRunner.js', () => ({ runPromptThroughProvider }));

const { runPrivatePrompt } = await import('./privatePrompt.js');

describe('runPrivatePrompt ai:status visibility flags', () => {
  const apiProvider = { id: 'api-1', name: 'Example API', type: 'api' };
  const cliProvider = { id: 'cli-1', name: 'Example CLI', type: 'cli' };

  beforeEach(() => {
    startAIOp.mockClear();
    statusOp.complete.mockClear();
    statusOp.error.mockClear();
    callProviderAISimple.mockClear();
    runPromptThroughProvider.mockClear();
  });

  it('forwards op, opLabel, and localOnly to callProviderAISimple for API providers', async () => {
    const result = await runPrivatePrompt({
      provider: apiProvider,
      model: 'model-1',
      prompt: 'hello',
      source: 'autobiography-weave',
      op: 'autobiography-weave',
      opLabel: 'Weaving your story…',
      localOnly: true,
    });

    expect(result).toEqual({ text: 'api answer' });
    expect(callProviderAISimple).toHaveBeenCalledWith(apiProvider, 'model-1', 'hello', expect.objectContaining({
      op: 'autobiography-weave',
      opLabel: 'Weaving your story…',
      localOnly: true,
    }));
  });

  it.each([
    ['omits both op and opLabel', {}],
    ['omits opLabel', { op: 'goal-phases' }],
    ['omits op', { opLabel: 'Generating phases…' }],
  ])('marks non-API calls silent: true when caller %s', async (_label, opts) => {
    await runPrivatePrompt({
      provider: cliProvider,
      model: 'model-1',
      prompt: 'hello',
      source: 'goal-phases',
      ...opts,
    });

    expect(startAIOp).toHaveBeenCalledWith(expect.objectContaining({
      silent: true,
      localOnly: false,
    }));
  });

  it('marks non-API calls silent: false when both op and opLabel are provided and forwards localOnly', async () => {
    await runPrivatePrompt({
      provider: cliProvider,
      model: 'model-1',
      prompt: 'hello',
      source: 'autobiography-weave',
      op: 'autobiography-weave',
      opLabel: 'Weaving your story…',
      localOnly: true,
    });

    expect(startAIOp).toHaveBeenCalledWith(expect.objectContaining({
      op: 'autobiography-weave',
      label: 'Weaving your story…',
      silent: false,
      localOnly: true,
    }));
  });
});
