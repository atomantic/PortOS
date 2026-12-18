import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, unlinkSync, existsSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { mockNoPeerSync, mockNoPeers } from '../lib/mockPathsDataRoot.js';

// Create the tempRoot at top-level so PATHS.data resolves before any
// service module runs its `const STATE_PATH = join(PATHS.data, ...)` at
// import time. universeBuilder.js reads PATHS.data eagerly at module init,
// so a per-test `let tempRoot = mkdtempSync()` would land too late.
//
// Vitest module-scoping caveat: this mock is sticky for the entire worker
// — every service this file imports (universeBuilder, series, issues)
// captures the redirected PATHS at THEIR module init. Any other test file
// loaded by the same Vitest worker that imports those same services will
// inherit our redirected PATHS through the shared module cache. Vitest's
// default `pool: 'forks'` isolates by-file so this is safe today; if the
// project ever switches to `pool: 'threads'` with shared module caches,
// this file should be wrapped in `vi.isolate()` or moved into its own
// project to avoid cross-test PATHS leakage.
const tempRoot = mkdtempSync(join(tmpdir(), 'importer-test-'));

// Mock fileUtils.js so every PATHS member points under tempRoot — not
// just `data`. The importer's transitive imports (universeBuilder,
// series, issues, runner) only touch PATHS.data today, but if a future
// change starts writing under PATHS.logs / PATHS.runs / PATHS.cache,
// those writes would leak into the developer's working tree under the
// previous "override data only" pattern. Redirecting every key keeps
// tests hermetic regardless of which PATHS member the SUT picks up.
//
// Spread the actual exports into a plain object — matches the pattern
// used by bibleExtractor.test.js + sceneExtractor.test.js. A Proxy over
// the ESM namespace exotic object that `vi.importActual` returns is
// brittle: it intercepts only `get`, can bypass `[[Module]]` invariants
// Vitest's transform expects, and behaves unpredictably for
// `Symbol.toStringTag` / re-exports.
vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  const redirectedPaths = Object.fromEntries(
    Object.keys(actual.PATHS).map((k) => [k, join(tempRoot, k)]),
  );
  return {
    ...actual,
    PATHS: redirectedPaths,
  };
});

// Stub instances.js so non-ephemeral createSeries/createUniverse paths
// don't fan out to real peers via peerSync's autoSubscribeRecordToAllPeers
// (instances.js uses `dataPath` whose closure points at the REAL PATHS,
// bypassing our PATHS mock above). Defense-in-depth: even with explicit
// ephemeral:true on the direct fixtures, downstream production code may
// still create non-ephemeral records.
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());

// Mock runStagedLLM so tests never hit a real provider — every importer
// LLM call resolves to a canned JSON shape we control per-test.
const mockRunStagedLLM = vi.fn();
vi.mock('./stageRunner.js', () => ({
  runStagedLLM: (...args) => mockRunStagedLLM(...args),
}));

// Mock `./pipeline/issues.js` so a single test can force `ensureIssueWithId`
// (the importer's create boundary) to throw mid-loop and exercise the
// ERR_PARTIAL_COMMIT_ISSUES rollback path.
// `vi.hoisted` keeps the mock fn ref reachable from both the mock factory
// (hoisted before imports) and the beforeEach reset (runs later). Default
// behavior passes through to the real module so the dozen other tests that
// expect real create behavior keep working unchanged.
// `mockDeleteIssue` follows the same pattern so the replaceMode-abort test
// can force a delete failure mid-wipe.
const { mockEnsureIssue, mockDeleteIssue, realIssuesRef, sessionFaults } = vi.hoisted(() => ({
  mockEnsureIssue: vi.fn(),
  mockDeleteIssue: vi.fn(),
  realIssuesRef: { current: null },
  // Status values whose `recordImportProgress` write rejects — lets a test lose
  // one specific session write (e.g. the final `committed` receipt, #10762).
  sessionFaults: { failStatuses: new Set() },
}));
vi.mock('./pipeline/issues.js', async () => {
  const actual = await vi.importActual('./pipeline/issues.js');
  realIssuesRef.current = actual;
  return {
    ...actual,
    ensureIssueWithId: (...args) => mockEnsureIssue(...args),
    deleteIssue: (...args) => mockDeleteIssue(...args),
  };
});
vi.mock('./importerSessions.js', async () => {
  const actual = await vi.importActual('./importerSessions.js');
  return {
    ...actual,
    recordImportProgress: (importId, patch) => (sessionFaults.failStatuses.has(patch?.status)
      ? Promise.reject(new Error(`simulated ${patch.status} session write failure`))
      : actual.recordImportProgress(importId, patch)),
  };
});

// The classifier rung behind content-type auto-detect. The feature is off by
// default here, so every other test takes the chat path it always took.
const { classifierRung, settingsRead } = vi.hoisted(() => ({
  classifierRung: {
    isJevFeatureEnabled: vi.fn(async () => false),
    recordJevSkip: vi.fn(),
    resolveJevMode: vi.fn(async (policy) => (policy?.jevMode === 'off' ? 'shadow' : policy.jevMode)),
    runJevDecision: vi.fn(),
    recordJevObservations: vi.fn(async () => null),
  },
  settingsRead: { stored: null, actual: null },
}));
vi.mock('./jevRouter.js', () => classifierRung);
vi.mock('./settings.js', async () => {
  const actual = await vi.importActual('./settings.js');
  return {
    ...actual,
    readSettingsStrict: (...args) => (settingsRead.stored
      ? Promise.resolve({ corrupt: false, settings: settingsRead.stored })
      : actual.readSettingsStrict(...args)),
  };
});

const importerSvc = await import('./importer.js');

// Per-test: wipe every file under tempRoot so each test starts with a clean
// data dir. We can't rmSync the dir itself because the universeBuilder
// state path is captured at module init.
function wipeTempRoot() {
  for (const entry of readdirSync(tempRoot)) {
    const full = join(tempRoot, entry);
    const stat = statSync(full);
    if (stat.isFile()) unlinkSync(full);
    else rmSync(full, { recursive: true, force: true });
  }
}

beforeEach(() => {
  wipeTempRoot();
  mockRunStagedLLM.mockReset();
  // Default ensureIssueWithId + deleteIssue to pass-through to the real module —
  // only the rollback and replace-abort tests override these to inject
  // failures.
  mockEnsureIssue.mockReset();
  mockEnsureIssue.mockImplementation((...args) => realIssuesRef.current.ensureIssueWithId(...args));
  sessionFaults.failStatuses.clear();
  classifierRung.isJevFeatureEnabled.mockResolvedValue(false);
  classifierRung.runJevDecision.mockReset();
  settingsRead.stored = null;
  mockDeleteIssue.mockReset();
  mockDeleteIssue.mockImplementation((...args) => realIssuesRef.current.deleteIssue(...args));
});

afterAll(() => {
  if (existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });
});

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
      source: 'some prose', providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7',
    });
    expect(mockRunStagedLLM).toHaveBeenCalledWith(
      'importer-classify',
      expect.any(Object),
      expect.objectContaining({ providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7' }),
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
