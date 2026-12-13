import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The classifier's only send path is the hub's runPromptThroughProvider through
// the provider assigned in Settings → AI assignments (#21504).
describe('memoryClassifier', () => {
  let tempDir;
  const getSettings = vi.fn();
  const getProviderById = vi.fn();
  const runPromptThroughProvider = vi.fn();
  const getStageTemplate = vi.fn();
  const getMemories = vi.fn();
  const provider = { id: 'lmstudio', name: 'LM Studio', type: 'api', enabled: true, endpoint: 'http://192.0.2.10:1234/v1', defaultModel: 'example-model' };
  const accepted = {
    type: 'fact',
    content: 'The reading group meets on the first Monday of each month.',
    confidence: 0.7
  };
  const task = { id: 'task-1', description: 'Record reading group notes', metadata: { app: 'reading' } };
  const output = 'The reading group discussed the next meeting and agreed to keep the recurring schedule throughout the year.';
  const rejected = [{ reason: 'Unrelated to the meeting' }];
  let classifier;

  const respondWith = (content) => runPromptThroughProvider.mockImplementation(async ({ prompt }) => (
    { text: typeof content === 'function' ? content(prompt) : content }
  ));

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'memory-classifier-test-'));
    vi.resetModules();
    vi.doMock('../../lib/fileUtils.js', async () => {
      const actual = await vi.importActual('../../lib/fileUtils.js');
      return { ...actual, PATHS: { ...actual.PATHS, data: tempDir } };
    });
    getSettings.mockReset().mockResolvedValue({ memoryClassifier: { providerId: 'lmstudio', model: 'example-model' } });
    getProviderById.mockReset().mockResolvedValue(provider);
    runPromptThroughProvider.mockReset();
    getMemories.mockReset().mockResolvedValue({ memories: [] });
    getStageTemplate.mockReset().mockResolvedValue('Existing memories:\n{{existingMemories}}\nNotes: {{agentOutput}}');
    vi.doMock('../settings.js', () => ({ getSettings }));
    vi.doMock('../provider/providers.js', () => ({ getProviderById }));
    vi.doMock('../promptRunner.js', () => ({ runPromptThroughProvider }));
    vi.doMock('../promptService.js', () => ({ getStageTemplate }));
    vi.doMock('./memoryBackend.js', () => ({ getMemories }));
    classifier = await import('./memoryClassifier.js');
  });

  afterEach(() => {
    for (const m of ['../../lib/fileUtils.js', '../settings.js', '../provider/providers.js', '../promptRunner.js', '../promptService.js', './memoryBackend.js']) vi.doUnmock(m);
    vi.resetModules();
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('sends agent output verbatim, without expanding patterns or placeholders inside it', async () => {
    getStageTemplate.mockResolvedValue('Out: {{agentOutput}} | Known: {{existingMemories}} | {{unknown}}');
    respondWith('{"memories":[],"rejected":[]}');
    const verbatim = `printf $'a' && echo $& $$ {{existingMemories}} ${'x'.repeat(100)}`;

    await classifier.classifyMemories({ id: 'task-1', description: 'd' }, verbatim);

    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toBe(`Out: ${verbatim} | Known: No existing memories yet. | {{unknown}}`);
  });

  it('sends only through the assigned provider, tool-free and without fallback', async () => {
    respondWith('{"memories":[],"rejected":[]}');
    await classifier.classifyMemories(task, output);
    expect(runPromptThroughProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider, model: 'example-model', source: 'memory-classifier', toolFree: true, allowFallback: false
    }));
  });

  it('sends an output longer than 10,000 characters whole when it fits', async () => {
    respondWith('{"memories":[],"rejected":[]}');
    const long = `START ${'x'.repeat(12000)} CLOSING SUMMARY`;
    await classifier.classifyMemories(task, long);
    const { prompt } = runPromptThroughProvider.mock.calls[0][0];
    expect(prompt).toContain(long);
  });

  it('skips with output-over-limit and no provider call when the prompt exceeds the model window', async () => {
    getProviderById.mockResolvedValue({ ...provider, contextWindow: 1000 });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await classifier.classifyMemories(task, 'y'.repeat(40000));
    expect(result).toMatchObject({ usedLLM: false, skipped: 'output-over-limit', memories: [] });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.map(a => a.join(' ')).join('\n')).toMatch(/Memory classifier skipped/);
  });

  it('skips the same way when only the daemon reports the window', async () => {
    const localProvider = { ...provider, endpoint: 'http://127.0.0.1:1234/v1' };
    getProviderById.mockResolvedValue(localProvider);
    const observe = vi.fn(async (served) => ({ ...served, modelContextWindows: { 'example-model': 1000 } }));
    vi.doMock('../observedContextWindows.js', () => ({ withObservedContextWindows: observe }));
    vi.resetModules();
    classifier = await import('./memoryClassifier.js');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await classifier.classifyMemories(task, 'y'.repeat(40000));
    vi.doUnmock('../observedContextWindows.js');

    expect(observe).toHaveBeenCalledWith(localProvider);
    expect(result).toMatchObject({ usedLLM: false, skipped: 'output-over-limit', memories: [] });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('skips with classifier-unassigned and makes no network or provider call when nothing is assigned', async () => {
    getSettings.mockResolvedValue({});
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(classifier.classifyMemories(task, output)).resolves.toEqual({
      memories: [], rejected: [], usedLLM: false, skipped: 'classifier-unassigned'
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getProviderById).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    await expect(classifier.getClassifierAvailability()).resolves.toEqual({
      available: false, disabled: false, unassigned: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('honors a legacy enabled:false opt-out when nothing is assigned, but not over an assignment', async () => {
    await classifier.updateConfig({ enabled: false });
    getSettings.mockResolvedValue({});
    await expect(classifier.classifyMemories(task, output)).resolves.toMatchObject({ skipped: 'classifier-disabled' });
    await expect(classifier.getClassifierAvailability()).resolves.toEqual({ available: false, disabled: true });
    getSettings.mockResolvedValue({ memoryClassifier: { providerId: 'lmstudio', model: 'example-model' } });
    respondWith('{"memories":[],"rejected":[]}');
    await expect(classifier.classifyMemories(task, output)).resolves.toMatchObject({ usedLLM: true });
  });

  it('skips when the assignment is none', async () => {
    getSettings.mockResolvedValue({ memoryClassifier: { providerId: 'none' } });
    await expect(classifier.classifyMemories(task, output)).resolves.toMatchObject({ skipped: 'classifier-disabled' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('skips when the assigned provider is not tool-free eligible', async () => {
    getProviderById.mockResolvedValue({ id: 'cli', type: 'cli', command: 'codex', enabled: true });
    await expect(classifier.classifyMemories(task, output)).resolves.toMatchObject({ skipped: 'classifier-unavailable' });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('omits raw model response text from parse-failure logs (#17199)', async () => {
    const fixtureSentence = 'Personal note about a private appointment';
    const rawResponse = `Not valid JSON: ${fixtureSentence}`;
    respondWith(rawResponse);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await classifier.classifyMemories({ id: 'task-1', description: 'Check logs' }, 'x'.repeat(120));

    expect(result).toEqual({
      memories: [], rejected: [], usedLLM: true, error: 'Failed to parse LLM response', fallbackAvailable: true
    });
    const logged = logSpy.mock.calls.map(args => args.join(' '));
    const parseFailLog = logged.find(line => line.includes('Failed to parse LLM response'));
    expect(parseFailLog).toBeDefined();
    expect(parseFailLog).toContain(`${rawResponse.length} chars`);
    expect(logged.join('\n')).not.toContain(fixtureSentence);
  });

  describe('classification', () => {
    it.each([
      ['null', null],
      ['number', 42],
      ['string', 'Unstructured memory candidate'],
      ['boolean', false],
      ['array', [accepted]],
      ['missing type', { ...accepted, type: undefined }],
      ['missing content', { ...accepted, content: undefined }],
      ['non-numeric confidence', { ...accepted, confidence: '0.9' }],
      ['low confidence', { ...accepted, confidence: 0.69 }],
      ['short content', { ...accepted, content: 'Too brief' }],
      ['quoted task echo', { ...accepted, content: 'Task "Read the notes": A recurring meeting schedule.' }],
      ['short completion echo', { ...accepted, content: 'The reading group task was completed yesterday.' }],
      ['file path', { ...accepted, content: 'The notes were recorded in examples/meeting.json.' }],
      ['CSS dimensions', { ...accepted, content: 'The meeting banner is 250px wide.' }],
      ['CSS color', { ...accepted, content: 'The meeting banner color is #aabbcc.' }],
      ['port', { ...accepted, content: 'The meeting dashboard runs on port 1234.' }],
      ['architecture fact', { ...accepted, content: 'The meeting dashboard uses React for rendering.' }],
      ['positive status assessment', { ...accepted, content: 'The audit reported no changes needed for the dashboard.' }],
      ['one-time code observation', { ...accepted, content: 'The dashboard module has 250 lines.' }]
    ])('filters %s while retaining valid memories and model rejections', async (_label, candidate) => {
      const preference = {
        type: 'preference',
        content: 'The group prefers meeting.md with the heading color #aabbcc.',
        confidence: 0.9
      };
      respondWith(JSON.stringify({ memories: [accepted, candidate, preference], rejected }));
      await expect(classifier.classifyMemories(task, output)).resolves.toEqual({
        memories: [accepted, preference],
        rejected,
        usedLLM: true
      });
    });

    it('ignores a matching schema example in the echoed prompt', async () => {
      getStageTemplate.mockResolvedValue('Example output: {"memories":[],"rejected":[]}\nNotes: {{agentOutput}}');
      respondWith(prompt => `${prompt}\n${JSON.stringify({ memories: [accepted], rejected })}`);

      await expect(classifier.classifyMemories(task, output)).resolves.toEqual({
        memories: [accepted], rejected, usedLLM: true
      });
    });

    it('only injects shared content and summaries from active and pending memory', async () => {
      getMemories
        .mockResolvedValueOnce({
          memories: [
            { type: 'fact', content: 'Private recall.', sourceAgentId: 'cos-persistent-mind' },
            { type: 'fact', content: 'The group meets monthly.', summary: 'Unused summary.' }
          ]
        })
        .mockResolvedValueOnce({
          memories: [
            { type: 'fact', summary: 'Private continuation.', tags: ['mind:continuation-note'] },
            { type: 'preference', summary: 'The group prefers evening meetings.' }
          ]
        });
      respondWith(JSON.stringify({ memories: [], rejected: [] }));

      await classifier.classifyMemories(task, output);

      expect(getMemories).toHaveBeenNthCalledWith(1, {
        status: 'active', sortBy: 'importance', sortOrder: 'desc', limit: 30, appId: 'reading', includeCount: false, excludePersistentMind: true
      });
      expect(getMemories).toHaveBeenNthCalledWith(2, { status: 'pending_approval', limit: 30, appId: 'reading', includeCount: false, excludePersistentMind: true });
      expect(runPromptThroughProvider.mock.lastCall[0].prompt).toBe(
        `Existing memories:\n- [fact] The group meets monthly.\n- [preference] The group prefers evening meetings.\nNotes: ${output}`
      );
    });

    it('skips the health probe when disabled', async () => {
      getSettings.mockResolvedValue({ memoryClassifier: { providerId: 'none' } });
      await expect(classifier.getClassifierAvailability()).resolves.toEqual({ available: false, disabled: true });
      expect(getProviderById).not.toHaveBeenCalled();
    });

    it('reports offline (not unassigned) when an assigned provider cannot be resolved', async () => {
      getSettings.mockResolvedValue({ memoryClassifier: { providerId: 'missing-provider' } });
      getProviderById.mockResolvedValue(null);
      await expect(classifier.getClassifierAvailability()).resolves.toEqual({
        available: false, disabled: false,
      });
    });
  });
});
