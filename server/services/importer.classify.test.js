import { classifierRung, mockRunStagedLLM, settingsRead } from './importer.test.fixture.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
const importerSvc = await import('./importer.js');

describe('classifyImportContent', () => {
  it('passes valid contentType + confidence + reasoning through verbatim', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'screenplay', confidence: 'high', reasoning: 'has FADE IN markers' },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-classify-1',
    });
    const result = await importerSvc.classifyImportContent({ source: 'INT. ROOM - DAY' });
    expect(result.contentType).toBe('screenplay');
    expect(result.confidence).toBe('high');
    expect(result.reasoning).toBe('has FADE IN markers');
    expect(result.runId).toBe('run-classify-1');
  });

  it('forwards providerOverride + modelOverride to the classify stage call', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'novel', confidence: 'high', reasoning: 'chapters' },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-classify-override',
    });
    await importerSvc.classifyImportContent({
      source: 'some prose', providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7', effortOverride: 'high',
    });
    expect(mockRunStagedLLM).toHaveBeenCalledWith(
      'importer-classify',
      expect.any(Object),
      expect.objectContaining({ providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7', effortOverride: 'high' }),
    );
  });

  it('drops a hallucinated contentType not in IMPORTER_CONTENT_TYPES to null', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'manga', confidence: 'high', reasoning: 'panels' },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.contentType).toBeNull();
    // Confidence + reasoning are independent guards — they stay valid.
    expect(result.confidence).toBe('high');
    expect(result.reasoning).toBe('panels');
  });

  it('drops a hallucinated confidence not in {high|medium|low} to null', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'novel', confidence: 'extremely-high', reasoning: 'chapters' },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.contentType).toBe('novel');
    expect(result.confidence).toBeNull();
    expect(result.reasoning).toBe('chapters');
  });

  it('truncates reasoning to 500 chars', async () => {
    const longReasoning = 'a'.repeat(2_000);
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'short-story', confidence: 'medium', reasoning: longReasoning },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.reasoning).toHaveLength(500);
    expect(result.reasoning).toBe('a'.repeat(500));
  });

  it('coerces non-string reasoning to null', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'comic-script', confidence: 'low', reasoning: 42 },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.reasoning).toBeNull();
    expect(result.contentType).toBe('comic-script');
    expect(result.confidence).toBe('low');
  });

  it('treats a non-object run.content as empty — all fields land at null', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: 'I am a plain string, not JSON',
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.contentType).toBeNull();
    expect(result.confidence).toBeNull();
    expect(result.reasoning).toBeNull();
    expect(result.runId).toBe('run-x');
  });

  it('treats a null run.content as empty', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: null,
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const result = await importerSvc.classifyImportContent({ source: 'some prose' });
    expect(result.contentType).toBeNull();
    expect(result.confidence).toBeNull();
    expect(result.reasoning).toBeNull();
  });

  it('rejects missing source with ERR_VALIDATION before calling the LLM', async () => {
    await expect(importerSvc.classifyImportContent({ source: '' })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: 'source is required',
    });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });

  it('rejects oversized source with ERR_VALIDATION before calling the LLM', async () => {
    const oversized = 'x'.repeat(importerSvc.IMPORTER_SOURCE_CHAR_LIMIT + 1);
    await expect(importerSvc.classifyImportContent({ source: oversized })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringContaining('-char ceiling'),
    });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });

  it('only passes the first CLASSIFY_SOURCE_HEAD_CHARS to the LLM', async () => {
    mockRunStagedLLM.mockResolvedValueOnce({
      content: { contentType: 'novel', confidence: 'low', reasoning: 'r' },
      model: 'mock',
      providerId: 'mock',
      runId: 'run-x',
    });
    const big = 'a'.repeat(importerSvc.CLASSIFY_SOURCE_HEAD_CHARS + 5_000);
    await importerSvc.classifyImportContent({ source: big });
    expect(mockRunStagedLLM).toHaveBeenCalled();
    const vars = mockRunStagedLLM.mock.calls[0][1];
    expect(vars.sourceHead).toHaveLength(importerSvc.CLASSIFY_SOURCE_HEAD_CHARS);
  });
});

// ---------------------------------------------------------------------------
// classifyImportContent — the `importer-content-type` decision classifier
// beside the chat call (shadow by default, classifier-first in `prefer`).
// ---------------------------------------------------------------------------

describe('classifyImportContent with the decision classifier', () => {
  // Synthetic manuscript head. It must reach the engine and nothing else.
  const SOURCE = 'INT. SYNTHETIC ROOM - DAY\n\nA placeholder scene that no real manuscript contains.';
  const chatAnswer = { contentType: 'screenplay', confidence: 'medium', reasoning: 'scene heading' };
  const chatRun = (content = chatAnswer) => mockRunStagedLLM.mockResolvedValueOnce({
    content, model: 'mock', providerId: 'mock', runId: 'run-chat',
  });
  const jevSays = (value) => ({ ok: true, kind: 'decided', value, margin: 0.5, confidence: 0.8, engine: 'jev' });
  const setMode = (mode) => { settingsRead.stored = { decisionClassifiers: { modes: { 'importer-content-type': mode } } }; };
  const observations = () => classifierRung.recordJevObservations.mock.calls.map(([rows]) => rows);
  // Shadow measurement is deliberately not awaited by the service.
  const measured = () => vi.waitFor(() => expect(classifierRung.recordJevObservations).toHaveBeenCalled());

  beforeEach(() => {
    classifierRung.isJevFeatureEnabled.mockResolvedValue(true);
    settingsRead.stored = {};
  });

  it('makes no engine call with the feature off, and answers as before', async () => {
    classifierRung.isJevFeatureEnabled.mockResolvedValue(false);
    setMode('prefer');
    chatRun();

    const result = await importerSvc.classifyImportContent({ source: SOURCE });

    expect(result).toEqual({ ...chatAnswer, runId: 'run-chat', providerId: 'mock', model: 'mock' });
    expect(classifierRung.runJevDecision).not.toHaveBeenCalled();
    expect(classifierRung.recordJevObservations).not.toHaveBeenCalled();
  });

  it('ships in shadow: the chat model answers and the classifier is compared afterwards', async () => {
    chatRun();
    classifierRung.runJevDecision.mockResolvedValue(jevSays('novel'));

    const result = await importerSvc.classifyImportContent({ source: SOURCE, providerOverride: 'p', modelOverride: 'm' });

    // The classifier disagreed, and the answer is still the chat model's.
    expect(result).toEqual({ ...chatAnswer, runId: 'run-chat', providerId: 'mock', model: 'mock' });
    expect(mockRunStagedLLM).toHaveBeenCalledTimes(1);
    await measured();
    // A measuring run: its verdict changes no outcome.
    expect(classifierRung.runJevDecision.mock.calls).toEqual([[{ decisionId: 'importer-content-type', premise: SOURCE, measureOnly: true }]]);
    expect(observations()).toEqual([[{ decisionId: 'importer-content-type', kind: 'decided', engine: 'jev', agreed: false, bin: 5 }]]);
  });

  it('in prefer, returns a decided answer in the same shape with no provider call', async () => {
    setMode('prefer');
    classifierRung.runJevDecision.mockResolvedValue(jevSays('comic-script'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await importerSvc.classifyImportContent({ source: SOURCE });

    expect(result).toEqual({
      contentType: 'comic-script',
      confidence: 'high',
      reasoning: 'Answered by the local decision classifier; no chat model was called.',
      runId: null, providerId: null, model: null,
    });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
    // An acting run: Laya-MLX is not asked on this `accurate` decision.
    expect(classifierRung.runJevDecision.mock.calls).toEqual([[{ decisionId: 'importer-content-type', premise: SOURCE, measureOnly: false }]]);
    expect(observations()).toEqual([[{ decisionId: 'importer-content-type', kind: 'decided', engine: 'jev' }]]);
    // The manuscript reaches neither a log line nor a counter row.
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('SYNTHETIC ROOM');
    expect(JSON.stringify(observations())).not.toContain('SYNTHETIC ROOM');
    logSpy.mockRestore();
  });

  it.each([
    ['abstains', { ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' }, { kind: 'abstained', engine: 'jev' }],
    ['fails', { ok: false, kind: 'unavailable', code: 'jev-timeout' }, { kind: 'unavailable' }],
  ])('in prefer, runs the chat path when the classifier %s', async (_label, verdict, row) => {
    setMode('prefer');
    classifierRung.runJevDecision.mockResolvedValue(verdict);
    chatRun();

    const result = await importerSvc.classifyImportContent({ source: SOURCE });

    expect(result).toEqual({ ...chatAnswer, runId: 'run-chat', providerId: 'mock', model: 'mock' });
    await measured();
    // The acting outcome is counted as it is: never scored a second time.
    expect(classifierRung.runJevDecision).toHaveBeenCalledTimes(1);
    expect(observations()).toEqual([[{ decisionId: 'importer-content-type', ...row }]]);
  });

  it('in prefer, never returns the verdict of an engine that is only measured', async () => {
    setMode('prefer');
    classifierRung.runJevDecision
      .mockResolvedValueOnce({ ok: false, kind: 'unavailable', code: 'jev-not-installed', measurable: true })
      .mockResolvedValueOnce({ ok: true, kind: 'decided', value: 'novel', margin: 0.9, confidence: 0.95, engine: 'laya-mlx' });
    chatRun();

    const result = await importerSvc.classifyImportContent({ source: SOURCE });

    expect(result.contentType).toBe('screenplay');
    await measured();
    expect(classifierRung.runJevDecision.mock.calls.map(([call]) => call.measureOnly)).toEqual([false, true]);
    expect(observations()).toEqual([[{ decisionId: 'importer-content-type', kind: 'decided', engine: 'laya-mlx', agreed: false, bin: 9 }]]);
  });

  it.each([
    ['the decision is disabled', () => setMode('disabled')],
    ['no engine is ready to be asked', () => { setMode('prefer'); classifierRung.resolveJevMode.mockResolvedValueOnce('disabled'); }],
  ])('asks no engine and writes no counter row when %s', async (_label, arrange) => {
    arrange();
    chatRun();

    await importerSvc.classifyImportContent({ source: SOURCE });

    await new Promise((resolve) => setImmediate(resolve));
    expect(classifierRung.runJevDecision).not.toHaveBeenCalled();
    expect(classifierRung.recordJevObservations).not.toHaveBeenCalled();
  });

  it('counts but does not compare when the chat model gave no usable content type', async () => {
    chatRun({ contentType: 'manga', confidence: 'high', reasoning: 'panels' });
    classifierRung.runJevDecision.mockResolvedValue(jevSays('comic-script'));

    const result = await importerSvc.classifyImportContent({ source: SOURCE });

    expect(result.contentType).toBeNull();
    await measured();
    expect(observations()).toEqual([[{ decisionId: 'importer-content-type', kind: 'decided', engine: 'jev' }]]);
  });

  it('scores only the head of the source', async () => {
    setMode('prefer');
    classifierRung.runJevDecision.mockResolvedValue(jevSays('novel'));

    await importerSvc.classifyImportContent({ source: 'a'.repeat(importerSvc.CLASSIFY_SOURCE_HEAD_CHARS + 5_000) });

    expect(classifierRung.runJevDecision.mock.calls[0][0].premise).toHaveLength(importerSvc.CLASSIFY_SOURCE_HEAD_CHARS);
  });
});

// ---------------------------------------------------------------------------
// reformatSeededExcerpts (importer AI cleanup — issue #1335)
// ---------------------------------------------------------------------------

describe('reformatSeededExcerpts', () => {
  // Collect importer progress frames the helper emits so we can assert the
  // per-issue checklist is broadcast.
  function captureFrames() {
    const frames = [];
    const onFrame = (f) => frames.push(f);
    importerSvc.importerEvents.on('progress', onFrame);
    return { frames, stop: () => importerSvc.importerEvents.off('progress', onFrame) };
  }

  it('returns the input unchanged (no LLM call) when no issue has a proseExcerpt', async () => {
    const issues = [{ title: 'A', arcPosition: 1 }, { title: 'B', arcPosition: 2 }];
    const out = await importerSvc.reformatSeededExcerpts(issues, { contentType: 'short-story' });
    expect(out).toBe(issues); // same reference — nothing to do
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });

  it('replaces each excerpt with the cleaned text and emits per-issue progress frames', async () => {
    // Cleaned output must preserve the word skeleton or the integrity guard
    // rejects it — collapse the doubled space, nothing else.
    mockRunStagedLLM.mockResolvedValue({ content: 'The vault loomed in the dark.', runId: 'r1' });
    const { frames, stop } = captureFrames();
    const issues = [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault  loomed in the\ndark.' }];
    const out = await importerSvc.reformatSeededExcerpts(issues, { contentType: 'short-story' });
    stop();

    expect(out[0].proseExcerpt).toBe('The vault loomed in the dark.');
    expect(out).not.toBe(issues); // fresh array, input untouched
    expect(issues[0].proseExcerpt).toBe('The vault  loomed in the\ndark.');
    // start + (running, done) + done
    expect(frames.find((f) => f.type === 'start')?.stages).toHaveLength(1);
    expect(frames.some((f) => f.type === 'stage' && f.status === 'running')).toBe(true);
    expect(frames.some((f) => f.type === 'stage' && f.status === 'done')).toBe(true);
    expect(frames.some((f) => f.type === 'done')).toBe(true);
  });

  it('routes a comic-script import through the comicScript reformat format', async () => {
    mockRunStagedLLM.mockResolvedValue({ content: 'PAGE 1 PANEL 1 Giant descends.', runId: 'r1' });
    await importerSvc.reformatSeededExcerpts(
      [{ title: 'P', arcPosition: 1, proseExcerpt: 'PAGE 1\nPANEL 1\nGiant descends.' }],
      { contentType: 'comic-script' },
    );
    expect(mockRunStagedLLM).toHaveBeenCalledWith(
      'manuscript-reformat',
      expect.objectContaining({ format: 'Comic script' }),
      expect.anything(),
    );
  });

  it('falls back to the verbatim excerpt when the reformat fails (best-effort, never throws)', async () => {
    // Default reset mock resolves undefined → reformatManuscriptText throws
    // "model returned no text" → helper swallows and keeps the original.
    const { frames, stop } = captureFrames();
    const issues = [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault loomed.' }];
    const out = await importerSvc.reformatSeededExcerpts(issues, { contentType: 'short-story' });
    stop();
    expect(out[0].proseExcerpt).toBe('The vault loomed.');
    // A failed pass surfaces as 'error' in the checklist (warning icon).
    expect(frames.some((f) => f.type === 'stage' && f.status === 'error')).toBe(true);
  });

  it('falls back when the integrity guard rejects a word-altering reformat', async () => {
    mockRunStagedLLM.mockResolvedValue({ content: 'The castle loomed.', runId: 'r1' });
    const out = await importerSvc.reformatSeededExcerpts(
      [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault loomed.' }],
      { contentType: 'short-story' },
    );
    expect(out[0].proseExcerpt).toBe('The vault loomed.'); // guard tripped → verbatim kept
  });
});

// commitImport
// ---------------------------------------------------------------------------
