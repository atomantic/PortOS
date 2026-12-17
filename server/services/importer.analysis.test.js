import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, unlinkSync, existsSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UUID_RE } from '../lib/fileCore.js';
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
const universeSvc = await import('./universeBuilder.js');
const seriesSvc = await import('./pipeline/series.js');
const issuesSvc = await import('./pipeline/issues.js');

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

// ---------------------------------------------------------------------------
// findOrCreate helpers
// ---------------------------------------------------------------------------

describe('findUniverseByName', () => {
  it('returns null when no universe matches', async () => {
    expect(await importerSvc.findUniverseByName('Unknown')).toBeNull();
  });

  it('matches case-insensitively', async () => {
    const made = await universeSvc.createUniverse({ name: 'Cyberpunk 2099' });
    const found = await importerSvc.findUniverseByName('CYBERPUNK 2099');
    expect(found).not.toBeNull();
    expect(found.id).toBe(made.id);
  });
});

describe('findSeriesByName', () => {
  it('scopes the match to a universe', async () => {
    const uniA = await universeSvc.createUniverse({ name: 'Universe A' });
    const uniB = await universeSvc.createUniverse({ name: 'Universe B' });
    await seriesSvc.createSeries({ name: 'Same Title', universeId: uniA.id });

    // Match in universe A works.
    const foundInA = await importerSvc.findSeriesByName('SAME TITLE', uniA.id);
    expect(foundInA).not.toBeNull();
    expect(foundInA.universeId).toBe(uniA.id);

    // Same name in a different universe is NOT a match.
    const foundInB = await importerSvc.findSeriesByName('Same Title', uniB.id);
    expect(foundInB).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// analyzeImport
// ---------------------------------------------------------------------------

const canonRunResponse = {
  characters: [
    { name: 'Aria', role: 'protagonist', physicalDescription: 'tall, freckles' },
  ],
  places: [
    { name: 'The Foundry', slugline: 'INT. FOUNDRY — NIGHT', description: 'molten light' },
  ],
  objects: [
    { name: 'The Locket', description: 'silver, dented', significance: "mother's keepsake" },
  ],
};

const arcRunResponse = {
  logline: 'A blacksmith chases a hidden inheritance.',
  summary: 'Aria leaves the foundry to find her mother\'s past.',
  protagonistArc: 'Reluctant heir grows into reluctant leader.',
  themes: ['legacy', 'craft'],
  shape: 'man-in-hole',
  seasons: [
    { number: 1, title: 'Foundry', logline: 'Aria leaves home.', synopsis: 'opening', endingHook: '' },
  ],
};

const issuesRunResponse = {
  issues: [
    {
      title: 'Cold Iron',
      arcPosition: 1,
      arcRole: 'pilot',
      logline: 'The forge dies.',
      synopsis: 'Aria finds the letter.',
      proseExcerpt: 'The vault loomed in the dark.',
    },
  ],
};

function wireDefaultLLMResponses() {
  // Mock per-stage so the call order doesn't matter — important because
  // analyze fires canon + arc in parallel.
  mockRunStagedLLM.mockImplementation(async (stageName) => {
    if (stageName === 'importer-canon-extract') {
      return { content: canonRunResponse, model: 'mock', providerId: 'mock', runId: 'run-canon' };
    }
    if (stageName === 'importer-arc-extract') {
      return { content: arcRunResponse, model: 'mock', providerId: 'mock', runId: 'run-arc' };
    }
    if (stageName === 'importer-issue-proposal') {
      return { content: issuesRunResponse, model: 'mock', providerId: 'mock', runId: 'run-issues' };
    }
    throw new Error(`Unexpected stage: ${stageName}`);
  });
}

describe('splitComicScriptIssues (mechanical comic split)', () => {
  it('splits on ISSUE headers — one verbatim issue each, sequential positions', () => {
    const src = [
      'ISSUE #1: THE FOUNDRY',
      'PAGE 1',
      'Panel 1. Aria forges a blade.',
      'ISSUE #2: THE LOCKET',
      'PAGE 1',
      'Panel 1. The vault loomed.',
    ].join('\n');
    const out = importerSvc.splitComicScriptIssues(src);
    expect(out).toHaveLength(2);
    expect(out[0].arcPosition).toBe(1);
    expect(out[1].arcPosition).toBe(2);
    // Title preserved verbatim from the header; prose is verbatim + bounded.
    expect(out[0].title).toBe('THE FOUNDRY');
    expect(out[0].proseExcerpt).toContain('Aria forges a blade');
    expect(out[0].proseExcerpt).toContain('ISSUE #1');
    expect(out[0].proseExcerpt).not.toContain('The vault'); // boundary holds
    expect(out[1].title).toBe('THE LOCKET');
    expect(out[1].proseExcerpt).toContain('The vault loomed');
    // No interpretation — mechanical split sets no logline/synopsis.
    expect(out[0].logline).toBeUndefined();
    expect(out[0].synopsis).toBeUndefined();
  });

  it('labels sequentially when an ISSUE header carries no title', () => {
    const out = importerSvc.splitComicScriptIssues('ISSUE ONE\nstuff\nISSUE TWO\nmore');
    expect(out.map((i) => i.title)).toEqual(['Issue 1', 'Issue 2']);
  });

  it('bundles PAGE markers into ~22-page issues when there are no ISSUE headers', () => {
    const lines = [];
    for (let p = 1; p <= 25; p++) { lines.push(`PAGE ${p}`); lines.push(`content ${p}`); }
    const out = importerSvc.splitComicScriptIssues(lines.join('\n'));
    expect(out).toHaveLength(2); // ceil(25 / 22)
    expect(out[0].proseExcerpt).toContain('content 1');
    expect(out[1].proseExcerpt).toContain('content 25');
    // every page lands somewhere (no drops)
    const joined = out.map((i) => i.proseExcerpt).join('\n');
    for (let p = 1; p <= 25; p++) expect(joined).toContain(`content ${p}`);
  });

  it('honors an explicit targetIssueCount in the PAGE-bundle path', () => {
    const lines = [];
    for (let p = 1; p <= 6; p++) { lines.push(`PAGE ${p}`); lines.push(`c${p}`); }
    const out = importerSvc.splitComicScriptIssues(lines.join('\n'), { targetIssueCount: 3 });
    expect(out).toHaveLength(3);
  });

  it('returns null for a header-less script so the caller falls back to the LLM', () => {
    expect(importerSvc.splitComicScriptIssues('Just prose, no markers anywhere here.')).toBeNull();
  });

  it('does not mistake a long prose sentence opening with "Page" for a header', () => {
    const src = 'Page after page of the manuscript blurred together as she read on into the small hours.';
    expect(importerSvc.splitComicScriptIssues(src)).toBeNull();
  });

  it('does not match a plural-keyword prose line ("ISSUES …") as an ISSUE header', () => {
    // Word boundary after the keyword: "ISSUES" must not read as "ISSUE".
    expect(importerSvc.splitComicScriptIssues('ISSUES with the forge piled up fast.')).toBeNull();
  });

  it('does not treat a prose line "Issue <word>" / "Pages <word>" as a header (number-token gate)', () => {
    // The header number token is digits or spelled numbers — NOT any word —
    // so ordinary prose that opens with the keyword no longer mis-splits.
    expect(importerSvc.splitComicScriptIssues('Issue resolved by the council that night.')).toBeNull();
    expect(importerSvc.splitComicScriptIssues('Pages turned slowly as the night wore on.')).toBeNull();
    // A genuine spelled-number header still splits.
    const out = importerSvc.splitComicScriptIssues('ISSUE ONE\nstuff\nISSUE TWO\nmore');
    expect(out).toHaveLength(2);
  });

  it('does not mis-split a content line that starts with "Page N …" / "Issue N …" (standalone-header anchor)', () => {
    // The number-token gate alone passed these (they DO contain a number); the
    // standalone-header anchor (number then EOL/punct only) rejects the trailing
    // prose so the mechanical path falls back to the LLM split.
    expect(importerSvc.splitComicScriptIssues('Page 1 of the ancient book lies open and the dust settles.')).toBeNull();
    expect(importerSvc.splitComicScriptIssues('Issue 1 of the saga had long been forgotten by the elders.')).toBeNull();
    // Real standalone headers (incl. a parenthetical suffix) still split.
    expect(importerSvc.splitComicScriptIssues('PAGE 1 (FIVE PANELS)\nart\nPAGE 2\nmore')).toHaveLength(1);
  });
});

describe('importer cap invariants', () => {
  it('IMPORTER_PROSE_EXCERPT_MAX stays ≤ STAGE_OUTPUT_MAX (no silent truncation on commit)', () => {
    // createIssue trims stage output to STAGE_OUTPUT_MAX; if the importer's
    // per-issue ceiling were larger, a verbatim excerpt between the two would
    // pass analyze then be silently truncated on commit. lib/validation can't
    // import the services-side constant, so pin the invariant here.
    expect(importerSvc.IMPORTER_PROSE_EXCERPT_MAX).toBeLessThanOrEqual(issuesSvc.STAGE_OUTPUT_MAX);
  });
});

describe('analyzeImport', () => {
  it('creates universe + series on first run and returns preview shape', async () => {
    wireDefaultLLMResponses();

    const result = await importerSvc.analyzeImport({
      universeName: 'Test Universe',
      seriesName: 'Test Series',
      contentType: 'short-story',
      source: 'The vault loomed in the dark.',
    });

    expect(result.isExistingUniverse).toBe(false);
    expect(result.isExistingSeries).toBe(false);
    expect(result.universe.id).toMatch(UUID_RE);
    expect(result.series.id).toMatch(/^ser-/);
    expect(result.series.universeId).toBe(result.universe.id);
    // New shells are created as import drafts (issue #727): `ephemeral` keeps
    // them out of sync, `importDraft` is the marker the orphan-shell GC keys on
    // so an abandoned analyze self-cleans (without touching a user's private
    // `ephemeral`-only records).
    expect(result.universe.ephemeral).toBe(true);
    expect(result.series.ephemeral).toBe(true);
    expect(result.universe.importDraft).toBe(true);
    expect(result.series.importDraft).toBe(true);
    expect(result.canonPreview.characters).toHaveLength(1);
    expect(result.canonPreview.characters[0].name).toBe('Aria');
    expect(result.canonPreview.places).toHaveLength(1);
    expect(result.canonPreview.objects).toHaveLength(1);
    expect(result.arcPreview.shape).toBe('man-in-hole');
    expect(result.seasonsPreview).toHaveLength(1);
    expect(result.issueProposals).toHaveLength(1);
    expect(result.runIds).toEqual({ canon: 'run-canon', arc: 'run-arc', issues: 'run-issues' });
  });

  it('reuses existing universe + series on a second analyze with same names', async () => {
    wireDefaultLLMResponses();
    const first = await importerSvc.analyzeImport({
      universeName: 'Test U',
      seriesName: 'Test S',
      contentType: 'short-story',
      source: 'first',
    });
    const second = await importerSvc.analyzeImport({
      universeName: 'TEST U',  // case-insensitive
      seriesName: 'test s',
      contentType: 'short-story',
      source: 'second',
    });
    expect(second.isExistingUniverse).toBe(true);
    expect(second.isExistingSeries).toBe(true);
    expect(second.universe.id).toBe(first.universe.id);
    expect(second.series.id).toBe(first.series.id);
  });

  it('rejects oversized source with ERR_VALIDATION before calling the LLM', async () => {
    wireDefaultLLMResponses();
    await expect(importerSvc.analyzeImport({
      universeName: 'U',
      seriesName: 'S',
      contentType: 'novel',
      source: 'x'.repeat(importerSvc.IMPORTER_SOURCE_CHAR_LIMIT + 1),
    })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringContaining('-char ceiling'),
    });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });

  it('passes returnsJson:true so the stage runner parses the LLM reply', async () => {
    // Regression-pin: without `returnsJson: true`, runStagedLLM returns the
    // raw text and the orchestrator's `Array.isArray(content?.field)` checks
    // all silently fail (preview becomes empty). Lock the opt in by asserting
    // every analyze stage call passes it.
    wireDefaultLLMResponses();
    await importerSvc.analyzeImport({
      universeName: 'U', seriesName: 'S', contentType: 'short-story', source: 'x',
    });
    expect(mockRunStagedLLM).toHaveBeenCalled();
    for (const call of mockRunStagedLLM.mock.calls) {
      const opts = call[2];
      expect(opts).toMatchObject({ returnsJson: true });
    }
  });

  it('forwards providerOverride + modelOverride to every analyze stage call', async () => {
    // Regression-pin: the importer UI lets the user pin a specific provider +
    // model for extraction (mirrors universe/series). Both must reach every
    // staged LLM call (canon, arc, issues) — a one-sided drop would silently
    // ignore the user's model choice on one of the three extractions.
    wireDefaultLLMResponses();
    await importerSvc.analyzeImport({
      universeName: 'U', seriesName: 'S', contentType: 'short-story', source: 'x',
      providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7',
    });
    expect(mockRunStagedLLM).toHaveBeenCalled();
    for (const call of mockRunStagedLLM.mock.calls) {
      expect(call[2]).toMatchObject({ providerOverride: 'anthropic', modelOverride: 'claude-opus-4-7' });
    }
  });

  it('forwards Mustache section-guard flags so per-content-type prompt blocks render', async () => {
    // Regression-pin: PortOS's template engine is Mustache-only — the prompts
    // use `{{#isShortStory}}…{{/isShortStory}}` blocks, so the orchestrator
    // must pass per-type booleans alongside the contentType string.
    wireDefaultLLMResponses();
    await importerSvc.analyzeImport({
      universeName: 'U', seriesName: 'S', contentType: 'novel', source: 'x',
    });
    const firstVars = mockRunStagedLLM.mock.calls[0][1];
    expect(firstVars).toMatchObject({
      isNovel: true,
      isShortStory: false,
      isScreenplay: false,
      isComicScript: false,
    });
  });

  it('wires existingCanonBlock into the canon-extract prompt for dedup on a second-pass import', async () => {
    // Regression-pin: a refactor that drops the `existingCanonBlock` arg
    // (or wires it to `null` / `''`) leaves the canon-extract LLM blind to
    // already-seeded canon and silently re-extracts duplicates on every
    // subsequent import.
    const uni = await universeSvc.createUniverse({ name: 'Seeded U' });
    await universeSvc.updateUniverse(uni.id, {
      characters: [{ name: 'Aria Existing' }],
    });

    wireDefaultLLMResponses();
    await importerSvc.analyzeImport({
      universeName: 'Seeded U',
      seriesName: 'New Series',
      contentType: 'short-story',
      source: 'A new story arrives.',
    });

    expect(mockRunStagedLLM).toHaveBeenCalledWith(
      'importer-canon-extract',
      expect.objectContaining({
        source: 'A new story arrives.',
        existingCanonBlock: expect.stringContaining('Aria Existing'),
      }),
      expect.objectContaining({ returnsJson: true }),
    );
  });

  it('emits ordered stage-progress frames with a stable runId', async () => {
    // Regression-pin: the Importer page renders a live checklist from these
    // `progress` frames. A `start` opens the run (carrying the stage list);
    // each pass then flips `running`→`done`, and every frame shares one runId
    // so the client can ignore stragglers from a prior run.
    wireDefaultLLMResponses();
    const frames = [];
    const onProgress = (f) => frames.push(f);
    importerSvc.importerEvents.on('progress', onProgress);
    try {
      await importerSvc.analyzeImport({
        universeName: 'Progress U', seriesName: 'Progress S', contentType: 'short-story', source: 'x',
      });
    } finally {
      importerSvc.importerEvents.off('progress', onProgress);
    }

    const start = frames.find((f) => f.type === 'start');
    expect(start).toMatchObject({
      runId: expect.stringMatching(UUID_RE),
      stages: [
        { id: 'canon', label: 'Extracting canon (characters, places, objects)' },
        { id: 'arc', label: 'Extracting story arc & seasons' },
        { id: 'issues', label: 'Proposing issue split' },
      ],
    });

    // Every frame shares the start frame's runId.
    const runId = start.runId;
    expect(frames.every((f) => f.runId === runId)).toBe(true);

    // Each stage reaches both running and done.
    for (const id of ['canon', 'arc', 'issues']) {
      const statuses = frames.filter((f) => f.type === 'stage' && f.id === id).map((f) => f.status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('done');
    }

    // issues can't start until arc resolves — its `running` follows arc `done`.
    const arcDoneIdx = frames.findIndex((f) => f.type === 'stage' && f.id === 'arc' && f.status === 'done');
    const issuesRunningIdx = frames.findIndex((f) => f.type === 'stage' && f.id === 'issues' && f.status === 'running');
    expect(issuesRunningIdx).toBeGreaterThan(arcDoneIdx);
  });

  it('passes the extended analyze timeout to every staged LLM call', async () => {
    // Regression-pin: each analyze pass feeds the whole corpus to a heavy
    // model, so the importer overrides the toolkit's 5-min default. A dropped
    // override would reintroduce false timeouts + expensive fallback re-runs.
    wireDefaultLLMResponses();
    await importerSvc.analyzeImport({
      universeName: 'Timeout U', seriesName: 'Timeout S', contentType: 'short-story', source: 'x',
    });
    expect(mockRunStagedLLM).toHaveBeenCalled();
    for (const call of mockRunStagedLLM.mock.calls) {
      expect(call[2]).toMatchObject({ timeoutOverride: importerSvc.ANALYZE_STAGE_TIMEOUT_MS });
    }
  });

  it('mechanically splits a comic script and skips the LLM issue-proposal call', async () => {
    wireDefaultLLMResponses();
    const src = 'ISSUE #1: ONE\nPage stuff here.\nISSUE #2: TWO\nMore page stuff.';
    const result = await importerSvc.analyzeImport({
      universeName: 'Comic U', seriesName: 'Comic S', contentType: 'comic-script', source: src,
    });
    expect(result.issueSplitFailed).toBe(false);
    expect(result.issueProposals).toHaveLength(2);
    expect(result.issueProposals[0].proseExcerpt).toContain('Page stuff here');
    // The LLM split was NOT invoked — canon + arc still were.
    const issueCall = mockRunStagedLLM.mock.calls.find((c) => c[0] === 'importer-issue-proposal');
    expect(issueCall).toBeUndefined();
    expect(mockRunStagedLLM.mock.calls.some((c) => c[0] === 'importer-canon-extract')).toBe(true);
    // Mechanical path carries no run id.
    expect(result.runIds.issues).toBeNull();
  });

  it('preserves canon+arc and flags issueSplitFailed when the issue split throws', async () => {
    // canon + arc succeed; the issue-proposal pass throws (e.g. a timeout).
    // The expensive passes must NOT be discarded — analyze returns the
    // preview with issueSplitFailed=true and persisted universe/series shells.
    mockRunStagedLLM.mockImplementation(async (stageName) => {
      if (stageName === 'importer-canon-extract') return { content: canonRunResponse, model: 'mock', providerId: 'mock', runId: 'run-canon' };
      if (stageName === 'importer-arc-extract') return { content: arcRunResponse, model: 'mock', providerId: 'mock', runId: 'run-arc' };
      if (stageName === 'importer-issue-proposal') throw new Error('codex timed out after 1200000ms');
      throw new Error(`Unexpected stage: ${stageName}`);
    });
    // Capture progress frames to assert the issues stage reaches 'error'.
    const frames = [];
    const onProgress = (f) => frames.push(f);
    importerSvc.importerEvents.on('progress', onProgress);
    let result;
    try {
      result = await importerSvc.analyzeImport({
        universeName: 'Resilient U', seriesName: 'Resilient S', contentType: 'novel', source: 'x',
      });
    } finally {
      importerSvc.importerEvents.off('progress', onProgress);
    }
    expect(result.issueSplitFailed).toBe(true);
    expect(result.issueSplitError).toContain('codex timed out');
    expect(result.issueProposals).toEqual([]);
    // The checklist's issues stage must reach a terminal 'error' frame (drives
    // the client's error icon + retry banner).
    const issuesStatuses = frames.filter((f) => f.type === 'stage' && f.id === 'issues').map((f) => f.status);
    expect(issuesStatuses).toContain('running');
    expect(issuesStatuses).toContain('error');
    // Canon + arc preserved.
    expect(result.canonPreview.characters).toHaveLength(1);
    expect(result.arcPreview.shape).toBe('man-in-hole');
    // Universe + series are actually PERSISTED (not just in-memory shells) so
    // the client has stable ids to retry/commit against — re-read from disk.
    expect(result.universe.id).toMatch(UUID_RE);
    expect(result.series.id).toMatch(/^ser-/);
    expect(await universeSvc.getUniverse(result.universe.id)).toMatchObject({ id: result.universe.id, name: 'Resilient U' });
    expect(await seriesSvc.getSeries(result.series.id)).toMatchObject({
      id: result.series.id, name: 'Resilient S', universeId: result.universe.id,
    });
    expect(result.runIds.issues).toBeNull();
  });

  it('fails analyze with ERR_VALIDATION when a comic split would exceed the per-issue prose cap', async () => {
    // One ISSUE header with a body over IMPORTER_PROSE_EXCERPT_MAX → the
    // verbatim excerpt would be rejected at commit; surface it at analyze
    // instead of letting it dead-end on a commit-time 400. The failure rides
    // the non-fatal issue-split path, so canon+arc are still preserved.
    mockRunStagedLLM.mockImplementation(async (stageName) => {
      if (stageName === 'importer-canon-extract') return { content: canonRunResponse, model: 'mock', providerId: 'mock', runId: 'run-canon' };
      if (stageName === 'importer-arc-extract') return { content: arcRunResponse, model: 'mock', providerId: 'mock', runId: 'run-arc' };
      throw new Error(`Unexpected stage: ${stageName}`);
    });
    const huge = `ISSUE 1\n${'x'.repeat(importerSvc.IMPORTER_PROSE_EXCERPT_MAX + 10)}`;
    const result = await importerSvc.analyzeImport({
      universeName: 'Big Comic U', seriesName: 'Big Comic S', contentType: 'comic-script', source: huge,
    });
    expect(result.issueSplitFailed).toBe(true);
    expect(result.issueSplitError).toMatch(/per-issue limit/);
    // No LLM issue-proposal call happened (the cap check fired on the mechanical path).
    expect(mockRunStagedLLM.mock.calls.some((c) => c[0] === 'importer-issue-proposal')).toBe(false);
  });

  it('rejects a locked-arc series with ERR_LOCKED before calling the LLM', async () => {
    // Pre-seed a series with locked.arc, then re-analyze with its name.
    const uni = await universeSvc.createUniverse({ name: 'Locked U' });
    const seeded = await seriesSvc.createSeries({ name: 'Locked S', universeId: uni.id });
    await seriesSvc.updateSeries(seeded.id, { locked: { arc: true } });

    wireDefaultLLMResponses();
    await expect(importerSvc.analyzeImport({
      universeName: 'Locked U',
      seriesName: 'Locked S',
      contentType: 'short-story',
      source: 'anything',
    })).rejects.toMatchObject({
      code: importerSvc.ERR_LOCKED,
      message: expect.stringContaining('Series "Locked S" has a locked arc'),
    });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// classifyImportContent — hallucination-guard coverage
//
// Copilot review: route tests mock classifyImportContent entirely, so the
// service-level sanitization logic (dropping out-of-enum contentType /
// confidence, truncating reasoning, handling non-object run.content) had
// no test coverage. A regression that accidentally accepted `raw.contentType`
// without enum-membership would not have been caught. These tests pin every
// guard branch directly against the service.
// ---------------------------------------------------------------------------

describe('retryIssueSplit', () => {
  it('mechanically splits a comic script with no LLM call', async () => {
    wireDefaultLLMResponses();
    const out = await importerSvc.retryIssueSplit({
      contentType: 'comic-script',
      source: 'ISSUE #1: A\nstuff\nISSUE #2: B\nmore',
    });
    expect(out.method).toBe('mechanical');
    expect(out.issueProposals).toHaveLength(2);
    expect(out.runId).toBeNull();
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });

  it('falls through to the LLM split for prose content types, with the extended timeout', async () => {
    wireDefaultLLMResponses();
    const out = await importerSvc.retryIssueSplit({
      contentType: 'novel', source: 'a novel body', arcSummary: 'the arc summary',
    });
    expect(out.method).toBe('llm');
    expect(out.issueProposals).toHaveLength(1);
    expect(mockRunStagedLLM).toHaveBeenCalledWith(
      'importer-issue-proposal',
      expect.objectContaining({ contentType: 'novel', source: 'a novel body', arcSummary: 'the arc summary' }),
      expect.objectContaining({ timeoutOverride: importerSvc.ANALYZE_STAGE_TIMEOUT_MS }),
    );
  });

  it('rejects an oversized source before calling the LLM', async () => {
    wireDefaultLLMResponses();
    await expect(importerSvc.retryIssueSplit({
      contentType: 'novel',
      source: 'x'.repeat(importerSvc.IMPORTER_SOURCE_CHAR_LIMIT + 1),
    })).rejects.toMatchObject({ code: importerSvc.ERR_VALIDATION });
    expect(mockRunStagedLLM).not.toHaveBeenCalled();
  });
});

