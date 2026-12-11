import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  getActiveProvider: vi.fn(), getProviderById: vi.fn(), getStage: vi.fn(), getStageTemplate: vi.fn(), run: vi.fn(),
}));
vi.mock('./provider/providers.js', () => ({ getActiveProvider: deps.getActiveProvider, getProviderById: deps.getProviderById }));
vi.mock('../lib/aiToolkitState.js', () => ({
  setAIToolkitInstance: vi.fn(),
  requireToolkit: () => ({ services: { prompts: {
    getStage: deps.getStage, getStageTemplate: deps.getStageTemplate, getVariables: () => ({}),
  } } }),
}));
vi.mock('./promptRunner.js', async (importOriginal) => ({ ...(await importOriginal()), runPromptThroughProvider: deps.run }));

import { enhanceTaskPrompt } from './taskEnhancer.js';

const ACTIVE = { id: 'active', name: 'Active', type: 'api', defaultModel: 'active-default' };
const STAGED = { id: 'staged', name: 'Staged', type: 'cli', defaultModel: 'staged-default', heavyModel: 'staged-heavy' };
const SHIPPED_TEMPLATE = readFileSync(new URL('../../data.reference/prompts/stages/cos-task-enhance.md', import.meta.url), 'utf8');
const sent = () => deps.run.mock.calls[0][0];

describe('enhanceTaskPrompt', () => {
  beforeEach(() => {
    deps.getActiveProvider.mockResolvedValue(ACTIVE);
    deps.getProviderById.mockImplementation(async id => (id === 'staged' ? STAGED : null));
    deps.getStage.mockReturnValue({ provider: 'staged', model: 'heavy' });
    deps.getStageTemplate.mockResolvedValue('stage prompt');
    deps.run.mockResolvedValue({ text: 'Enhanced text', model: null });
  });

  it('runs the stage provider with its tier resolved to a model id', async () => {
    const result = await enhanceTaskPrompt('Fix it');

    expect(sent()).toMatchObject({ provider: STAGED, model: 'staged-heavy', prompt: 'stage prompt' });
    expect(result).toEqual({ enhancedDescription: 'Enhanced text', originalDescription: 'Fix it', model: 'staged-heavy', provider: 'staged' });
  });

  it('falls back to the active provider when the pinned stage provider is gone', async () => {
    deps.getStage.mockReturnValue({ provider: 'removed', model: 'default' });

    const result = await enhanceTaskPrompt('Fix it');

    expect(sent()).toMatchObject({ provider: ACTIVE, model: 'active-default', callerPolicy: 'direct-api' });
    expect(result.provider).toBe('active');
  });

  it('uses the enabled active provider when the pinned stage provider is disabled', async () => {
    deps.getProviderById.mockResolvedValue({ ...STAGED, enabled: false });

    const result = await enhanceTaskPrompt('Fix it');

    expect(sent()).toMatchObject({ provider: ACTIVE, model: 'active-default' });
    expect(result.provider).toBe('active');
  });

  it.each([
    ['both providers are disabled', { ...STAGED, enabled: false }, { ...ACTIVE, enabled: false }],
    ['the active provider is disabled with no pinned provider', null, { ...ACTIVE, enabled: false }],
  ])('refuses when %s', async (_case, staged, active) => {
    deps.getStage.mockReturnValue(staged ? { provider: 'staged', model: 'heavy' } : null);
    deps.getProviderById.mockResolvedValue(staged);
    deps.getActiveProvider.mockResolvedValue(active);

    await expect(enhanceTaskPrompt('Fix it')).rejects.toThrow('No AI provider available for enhancement');
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('logs the description length without logging its contents', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const description = 'private task details that must not appear in logs';

    await enhanceTaskPrompt(description);

    expect(log.mock.calls.flat().join(' ')).not.toContain(description);
    expect(log.mock.calls.flat().join(' ')).toContain(`(${description.length} chars)`);
    log.mockRestore();
  });

  describe.each([
    ['shipped', SHIPPED_TEMPLATE],
    ['built-in', null],
  ])('%s template', (_name, template) => {
    it.each(['api', 'cli', 'tui'])('matches the prompt to the %s provider', async (type) => {
      deps.getProviderById.mockResolvedValue({ ...STAGED, type });
      deps.getStageTemplate.mockResolvedValue(template);

      await enhanceTaskPrompt('Fix the save flow', 'Retry is already supported');

      const { prompt, callerPolicy } = sent();
      expect(prompt).toContain('Fix the save flow');
      expect(prompt).toContain('Retry is already supported');
      if (type === 'api') {
        expect(prompt).toContain('Use only the supplied task description and context');
        expect(prompt).toContain('Do not invent file paths');
        expect(prompt).not.toMatch(/search for files|research the codebase|discovered during research/i);
        expect(callerPolicy).toBe('direct-api');
      } else {
        expect(prompt).toContain('Use your tools to search for files');
        expect(prompt).toContain('file paths discovered during research');
        expect(prompt).not.toContain('Use only the supplied task description and context');
        expect(callerPolicy).toBe('agent-harness');
      }
    });
  });

  it('sends the description and context verbatim through the built-in template', async () => {
    deps.getStageTemplate.mockRejectedValue(new Error('no template'));

    await enhanceTaskPrompt("Match $& and $' and {contextSection} for $$5", 'Costs $$10 in {description}');

    expect(sent().prompt).toContain("## Original Task Description\nMatch $& and $' and {contextSection} for $$5\n");
    expect(sent().prompt).toContain('## Additional Context\nCosts $$10 in {description}\n');
  });

  it('strips a conversational preamble and keeps the original when nothing is left', async () => {
    deps.run.mockResolvedValueOnce({ text: "Certainly! Here's the enhanced version:\nDo the work", model: 'm' })
      .mockResolvedValueOnce({ text: ' Sure! ', model: 'm' });

    expect((await enhanceTaskPrompt('Fix it')).enhancedDescription).toBe("Here's the enhanced version:\nDo the work");
    expect(await enhanceTaskPrompt('Fix it')).toMatchObject({ enhancedDescription: 'Fix it', fallback: true });
  });

  it('refuses when no provider is available', async () => {
    deps.getStage.mockReturnValue(null);
    deps.getActiveProvider.mockResolvedValue(null);

    await expect(enhanceTaskPrompt('Fix it')).rejects.toThrow('No AI provider available');
    expect(deps.run).not.toHaveBeenCalled();
  });
});
