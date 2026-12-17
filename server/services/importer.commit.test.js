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

async function setupForCommit() {
  // Create the universe + series the analyze phase would have created, then
  // exercise commitImport directly with a hand-shaped payload.
  //
  // ephemeral:true keeps the fixtures out of peer-sync. Without it, the
  // create*-time `autoSubscribeRecordToAllPeers` reads the LIVE peer
  // registry (instances.json is NOT mocked by PATHS — only fileUtils.js
  // PATHS is, and instances.js resolves its own file paths) and fans the
  // fixture out to every actual peer, leaving "Commit U" / "Commit S"
  // records on the user's null sync machine after every test run.
  //
  // importDraft:true models what analyzeImport stamps on a brand-new shell, so
  // commitImport's promotion (which gates strictly on importDraft) clears both
  // flags — matching the real analyze→commit lifecycle.
  const uni = await universeSvc.createUniverse({ name: 'Commit U', ephemeral: true, importDraft: true });
  const ser = await seriesSvc.createSeries({ name: 'Commit S', universeId: uni.id, ephemeral: true, importDraft: true });
  return { uni, ser };
}

describe('commitImport', () => {
  it('happy path: merges canon, writes arc + seasons, creates issues with prose seeded', async () => {
    const { uni, ser } = await setupForCommit();
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: {
        characters: [{ name: 'Aria', role: 'protagonist', physicalDescription: 'tall' }],
        places: [{ name: 'The Foundry', slugline: 'INT. FOUNDRY — NIGHT', description: 'molten' }],
        objects: [{ name: 'The Locket', significance: 'heirloom' }],
      },
      arc: {
        logline: 'A reluctant heir.',
        summary: 'Big story.',
        protagonistArc: 'Growth.',
        themes: ['legacy'],
        shape: 'man-in-hole',
      },
      seasons: [
        { number: 1, title: 'Foundry', logline: 'Open', synopsis: 'a', endingHook: '' },
      ],
      issues: [
        {
          title: 'Cold Iron',
          arcPosition: 1,
          arcRole: 'pilot',
          logline: 'Forge dies.',
          synopsis: 'Aria finds the letter.',
          proseExcerpt: 'The vault loomed in the dark.',
        },
      ],
    });

    // Universe canon was merged.
    expect(result.universe.characters.find((c) => c.name === 'Aria')).toMatchObject({
      role: 'protagonist', physicalDescription: 'tall',
    });
    expect(result.universe.places.find((s) => s.name === 'The Foundry')).toMatchObject({
      slugline: 'INT. FOUNDRY — NIGHT', description: 'molten',
    });
    expect(result.universe.objects.find((o) => o.name === 'The Locket')).toMatchObject({ significance: 'heirloom' });
    // Series got arc + seasons.
    expect(result.series.arc.shape).toBe('man-in-hole');
    expect(result.series.seasons).toHaveLength(1);
    expect(result.series.seasons[0].title).toBe('Foundry');
    // Bible top-level fields populated from the extracted arc + issue count
    // (the sidebar used to stay blank after import).
    expect(result.series.logline).toBe('A reluctant heir.');
    expect(result.series.premise).toBe('Big story.');
    expect(result.series.issueCountTarget).toBe(1);
    // A successful commit promotes both shells out of draft state (issue #727):
    // ephemeral cleared so they sync to peers, importDraft cleared so the
    // orphan-shell GC never touches them.
    expect(result.universe.ephemeral).not.toBe(true);
    expect(result.series.ephemeral).not.toBe(true);
    expect(result.universe.importDraft).not.toBe(true);
    expect(result.series.importDraft).not.toBe(true);
    // One issue created with prose + idea seeded.
    expect(result.createdIssueIds).toHaveLength(1);
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.title).toBe('Cold Iron');
    expect(issue.seriesId).toBe(ser.id);
    expect(issue.stages.prose.output).toBe('The vault loomed in the dark.');
    expect(issue.stages.prose.status).toBe('ready');
    expect(issue.stages.idea.input).toContain('Logline: Forge dies.');
    expect(issue.stages.idea.input).toContain('Synopsis: Aria finds the letter.');
    // Issue was wired to the first season.
    expect(issue.seasonId).toBe(result.series.seasons[0].id);
  });

  it('cleanupFormatting:true seeds the AI-reformatted excerpt (issue #1335)', async () => {
    mockRunStagedLLM.mockResolvedValue({ content: 'The vault loomed in the dark.', runId: 'r1' });
    const { uni, ser } = await setupForCommit();
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'short-story',
      cleanupFormatting: true,
      issues: [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault  loomed in the\ndark.' }],
    });
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.stages.prose.output).toBe('The vault loomed in the dark.');
    expect(issue.stages.prose.status).toBe('ready');
    expect(mockRunStagedLLM.mock.calls.some((c) => c[0] === 'manuscript-reformat')).toBe(true);
  });

  it('cleanupFormatting:true is best-effort — a failed reformat seeds the verbatim excerpt', async () => {
    // Reset mock resolves undefined → reformat throws → fall back to verbatim;
    // the commit still succeeds and creates the issue.
    const { uni, ser } = await setupForCommit();
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'short-story',
      cleanupFormatting: true,
      issues: [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault loomed in the dark.' }],
    });
    expect(result.createdIssueIds).toHaveLength(1);
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.stages.prose.output).toBe('The vault loomed in the dark.');
  });

  // Race-safety regression coverage for issue #8453: commitImport reads the
  // universe/series once, then (with cleanupFormatting on) can spend minutes
  // in per-issue LLM calls before writing the merged canon/seasons. These
  // tests simulate a concurrent edit landing DURING that window via the mock
  // `runStagedLLM` — the one async gap the real reformat pass creates — and
  // assert the concurrent edit survives the eventual merge instead of being
  // silently overwritten by a merge against the stale up-front snapshot.
  it('a universe canon edit made during cleanupFormatting survives the import merge (issue #8453)', async () => {
    const { uni, ser } = await setupForCommit();
    mockRunStagedLLM.mockImplementation(async () => {
      // Simulates a user adding a character in another tab (or an Autopilot/
      // Series job editing canon) while the AI cleanup pass is in flight.
      await universeSvc.updateUniverse(uni.id, {
        characters: [{ name: 'Concurrent Editor', role: 'supporting' }],
      });
      return { content: 'The vault loomed in the dark.', runId: 'r1' };
    });
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'short-story',
      cleanupFormatting: true,
      canonSelections: { characters: [{ name: 'Aria', role: 'protagonist' }] },
      issues: [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault  loomed in the\ndark.' }],
    });
    const names = result.universe.characters.map((c) => c.name);
    expect(names).toContain('Aria');
    expect(names).toContain('Concurrent Editor');
  });

  it('a season edit made during cleanupFormatting survives the import merge (issue #8453)', async () => {
    const { uni, ser } = await setupForCommit();
    mockRunStagedLLM.mockImplementation(async () => {
      // Simulates a season edited on the series in another tab while the AI
      // cleanup pass is in flight.
      await seriesSvc.updateSeries(ser.id, {
        seasons: [{ number: 5, title: 'Concurrent Season' }],
      });
      return { content: 'The vault loomed in the dark.', runId: 'r1' };
    });
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'short-story',
      cleanupFormatting: true,
      seasons: [{ number: 1, title: 'Foundry' }],
      issues: [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault  loomed in the\ndark.' }],
    });
    const numbers = result.series.seasons.map((s) => s.number);
    expect(numbers).toContain(1);
    expect(numbers).toContain(5);
  });

  it('an arc-only import (no canon selections) makes no universe write', async () => {
    // importDraft:false so commitImport's own post-commit promotion (gated
    // strictly on importDraft === true) doesn't also call updateUniverse —
    // isolating the assertion to the canon-merge write this test targets.
    const uni = await universeSvc.createUniverse({ name: 'Commit U', ephemeral: true, importDraft: false });
    const ser = await seriesSvc.createSeries({
      name: 'Commit S', universeId: uni.id, ephemeral: true, importDraft: false,
    });
    const updateUniverseSpy = vi.spyOn(universeSvc, 'updateUniverse');
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      arc: { logline: 'A reluctant heir.', summary: 'Big story.' },
      issues: [{ title: 'Cold Iron', arcPosition: 1, proseExcerpt: 'The vault loomed in the dark.' }],
    });
    expect(updateUniverseSpy).not.toHaveBeenCalled();
    expect(result.universe.characters ?? []).toHaveLength(0);
    updateUniverseSpy.mockRestore();
  });

  it('seeds stages.comicScript (not prose) for a comic-script import', async () => {
    // A comic-script source is already script-form, so its verbatim excerpt
    // must land in comicScript (ready) — seeding prose would make the
    // pipeline regenerate (re-interpret) the script.
    const { uni, ser } = await setupForCommit();
    const script = 'PAGE 1\nPANEL 1\nGiant descends.\nCAPTION\nNot real.';
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'comic-script',
      canonSelections: { characters: [], places: [], objects: [] },
      issues: [{ title: 'Issue 1', arcPosition: 1, proseExcerpt: script }],
    });
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.stages.comicScript.output).toBe(script);
    expect(issue.stages.comicScript.status).toBe('ready');
    // prose is NOT seeded — the script never round-trips through it.
    expect(issue.stages.prose?.output).toBeFalsy();
  });

  it('seeds stages.teleplay (not prose) for a screenplay import', async () => {
    // A screenplay source is already script-form, so its verbatim excerpt
    // must land in teleplay (ready) — seeding prose would make the pipeline
    // regenerate it. Downstream scene extraction already consumes teleplay.
    const { uni, ser } = await setupForCommit();
    const script = 'INT. VAULT - NIGHT\n\nARIA\nWho left this here?\n\nFADE OUT.';
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      contentType: 'screenplay',
      canonSelections: { characters: [], places: [], objects: [] },
      issues: [{ title: 'Issue 1', arcPosition: 1, proseExcerpt: script }],
    });
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.stages.teleplay.output).toBe(script);
    expect(issue.stages.teleplay.status).toBe('ready');
    // prose is NOT seeded — the script never round-trips through it.
    expect(issue.stages.prose?.output).toBeFalsy();
  });

  it('still seeds stages.prose when contentType is absent (older clients)', async () => {
    const { uni, ser } = await setupForCommit();
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      issues: [{ title: 'Issue 1', arcPosition: 1, proseExcerpt: 'Plain prose.' }],
    });
    const issue = await issuesSvc.getIssue(result.createdIssueIds[0]);
    expect(issue.stages.prose.output).toBe('Plain prose.');
    expect(issue.stages.comicScript?.output).toBeFalsy();
    expect(issue.stages.teleplay?.output).toBeFalsy();
  });

  it('replace mode overwrites the bible, clearing stale fields when the new arc lacks them', async () => {
    const { uni, ser } = await setupForCommit();
    // First (additive) import seeds a bible logline + premise.
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'Old logline', summary: 'Old premise' },
      seasons: [],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p1' }],
    });
    expect((await seriesSvc.getSeries(ser.id)).logline).toBe('Old logline');

    // Replace with an arc that has NO logline/summary — the bible must be
    // cleared, not left showing the prior work's text beside a replaced arc.
    const result = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      replaceMode: true,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: '', summary: '', protagonistArc: '' },
      seasons: [],
      issues: [{ title: 'I2', arcPosition: 1, proseExcerpt: 'p2' }],
    });
    expect(result.series.logline).toBe('');
    expect(result.series.premise).toBe('');
    expect(result.series.issueCountTarget).toBe(1);
  });

  it('refuses to commit when the series arc is locked', async () => {
    const { uni, ser } = await setupForCommit();
    await seriesSvc.updateSeries(ser.id, { locked: { arc: true } });
    await expect(importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: { logline: 'x', summary: 'y' },
      seasons: [],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p' }],
    })).rejects.toMatchObject({
      code: importerSvc.ERR_LOCKED,
      message: expect.stringContaining('has a locked arc — commit refused'),
    });
    // No issues were created.
    const issuesAfter = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(issuesAfter).toHaveLength(0);
  });

  it('LWW-merges canon by name — second commit does not duplicate a known character', async () => {
    const { uni, ser } = await setupForCommit();
    // Seed Aria once.
    await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: {
        characters: [{ name: 'Aria', role: 'protagonist', physicalDescription: 'tall' }],
        places: [],
        objects: [],
      },
      arc: null,
      seasons: [],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p1' }],
    });
    // Commit a second pass with Aria again (different case + no description
    // to exercise the userEditable-blank rule).
    const second = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: {
        characters: [{ name: 'ARIA', role: 'protagonist' }],
        places: [],
        objects: [],
      },
      arc: null,
      seasons: [],
      issues: [{ title: 'I2', arcPosition: 2, proseExcerpt: 'p2' }],
    });
    const ariaEntries = second.universe.characters.filter((c) => c.name.toLowerCase() === 'aria');
    expect(ariaEntries).toHaveLength(1);
    // Original physicalDescription preserved (mergeExtractedBible doesn't
    // overwrite non-blank userEditable fields).
    expect(ariaEntries[0].physicalDescription).toBe('tall');
  });

  it('refuses commit when the issues array is empty', async () => {
    const { uni, ser } = await setupForCommit();
    await expect(importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [],
    })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: 'At least one issue is required',
    });
  });

  it('refuses commit when at least one issue in the array is missing a title', async () => {
    // Exercises the per-entry title validation loop (importer.js lines 315-323).
    // A non-empty issues array where one entry has no title must be rejected
    // fail-fast, before any state is written to disk.
    const { uni, ser } = await setupForCommit();
    await expect(importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [],
      issues: [
        { title: 'Valid Issue', arcPosition: 1, proseExcerpt: 'p1' },
        { title: '', arcPosition: 2, proseExcerpt: 'p2' },
      ],
    })).rejects.toMatchObject({
      code: importerSvc.ERR_VALIDATION,
      message: expect.stringMatching(/issue at position 2 is missing a title/i),
    });
    // Confirm no issues were created — the fail-fast guard prevented any write.
    const issuesAfter = await issuesSvc.listIssues({ seriesId: ser.id });
    expect(issuesAfter).toHaveLength(0);
  });

  it('second-pass seasons are MERGED into existing seasons, not replaced', async () => {
    // Regression guard for importer.js:360 destructive-replace behavior.
    // Both passes supply non-empty seasons arrays; after the second commit the
    // series must contain seasons from BOTH calls (merge), not just the second.
    //
    // NOTE: this test asserts the intended post-fix MERGE behavior. If the
    // parallel agent's merge fix in importer.js has not landed yet, this test
    // will fail loudly — that is the correct signal.
    const { uni, ser } = await setupForCommit();

    // First pass: season 1.
    const first = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [{ number: 1, title: 'Season One', logline: 'Beginning', synopsis: 'a', endingHook: '' }],
      issues: [{ title: 'I1', arcPosition: 1, proseExcerpt: 'p1' }],
    });
    expect(first.series.seasons).toHaveLength(1);
    expect(first.series.seasons[0].title).toBe('Season One');

    // Second pass: season 2 — the importer must MERGE this with season 1.
    const second = await importerSvc.commitImport({
      universeId: uni.id,
      seriesId: ser.id,
      canonSelections: { characters: [], places: [], objects: [] },
      arc: null,
      seasons: [{ number: 2, title: 'Season Two', logline: 'Escalation', synopsis: 'b', endingHook: '' }],
      issues: [{ title: 'I2', arcPosition: 2, proseExcerpt: 'p2' }],
    });

    expect(second.series.seasons).toHaveLength(2);
    expect(second.series.seasons.find((s) => s.number === 1)).toMatchObject({
      id: first.series.seasons[0].id, title: 'Season One', logline: 'Beginning',
    });
    expect(second.series.seasons.find((s) => s.number === 2)).toMatchObject({
      id: expect.stringMatching(/^sea-/), title: 'Season Two', logline: 'Escalation',
    });
  });

});
