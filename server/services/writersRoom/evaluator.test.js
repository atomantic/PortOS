import { afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const dataRoot = createTempDataRoot('writers-room-evaluator-');
vi.mock('../../lib/fileUtils.js', async (importActual) => makePathsProxy(await importActual(), { dataRoot }));

// evaluator.js pulls in the whole extraction/LLM graph at module top. Stub the
// heavy siblings so this unit test can import it cheaply — it only exercises the
// pure KIND_META map + the `cuts`/`revise` SHAPERS, which depend on nothing but
// stripCodeFences (aiProvider) and CUT_TYPES (cutApplier, real).
vi.mock('../aiProvider.js', () => ({ stripCodeFences: (s) => String(s ?? '') }));
vi.mock('../stageRunner.js', () => ({ runStagedLLM: vi.fn() }));
vi.mock('../bibleExtractor.js', () => ({ extractBible: vi.fn() }));
vi.mock('../sceneExtractor.js', () => ({ extractScenes: vi.fn(), SOURCE_KIND: { PROSE: 'prose' } }));
vi.mock('../../lib/story/storyBible.js', () => ({ BIBLE_KIND: { CHARACTER: 'character', PLACE: 'place', OBJECT: 'object' } }));
vi.mock('./local.js', () => ({ getWorkWithBody: vi.fn(), ensureWorkMediaCollection: vi.fn() }));
vi.mock('../mediaCollections.js', () => ({ addItem: vi.fn(), ERR_DUPLICATE: 'DUP' }));
vi.mock('./characters.js', () => ({ listCharacters: vi.fn(), mergeExtractedCharacters: vi.fn() }));
vi.mock('./places.js', () => ({ listPlaces: vi.fn(), mergeExtractedPlaces: vi.fn() }));
vi.mock('./objects.js', () => ({ listObjects: vi.fn(), mergeExtractedObjects: vi.fn() }));

const { KIND_META, SHAPERS, attachSceneImage, getAnalysis, listAnalyses, recoverStuckAnalyses, runAnalysis } = await import('./evaluator.js');
const { saveAnalysis } = await import('./analysisSnapshots.js');
const { extractScenes } = await import('../sceneExtractor.js');
const { runStagedLLM } = await import('../stageRunner.js');
const { getWorkWithBody } = await import('./local.js');

const workId = 'wr-work-1';

afterAll(() => rmSync(dataRoot, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(`${dataRoot}/writers-room`, { recursive: true, force: true });
  vi.mocked(getWorkWithBody).mockResolvedValue({
    manifest: { id: workId, activeDraftVersionId: 'd1', drafts: [{ id: 'd1', contentHash: 'h1' }] },
    body: 'She works the docks.',
  });
});

describe('attachSceneImage', () => {
  it('keeps both links when two scenes attach concurrently', async () => {
    await saveAnalysis(workId, { id: 'script', sceneImages: {} });
    await Promise.all([
      attachSceneImage(workId, 'script', { sceneId: 's1', filename: 'a.png' }),
      attachSceneImage(workId, 'script', { sceneId: 's2', filename: 'b.png' }),
    ]);
    expect(Object.keys((await getAnalysis(workId, 'script')).sceneImages).sort()).toEqual(['s1', 's2']);
  });
});

describe('a re-run without a result', () => {
  const scenes = [{ id: 's1' }, { id: 's2' }];
  const adapt = async () => {
    vi.mocked(extractScenes).mockResolvedValueOnce({ extracted: { scenes }, providerId: 'p', model: 'm' });
    await runAnalysis(workId, { kind: 'script' });
    await attachSceneImage(workId, 'script', { sceneId: 's1', filename: 'a.png' });
  };

  it('keeps the storyboard and its pictures, also one that finishes during the failed run', async () => {
    await adapt();
    vi.mocked(extractScenes).mockImplementationOnce(async () => {
      expect((await getAnalysis(workId, 'script')).attempt.status).toBe('running');
      await attachSceneImage(workId, 'script', { sceneId: 's2', filename: 'b.png' });
      throw new Error('out of quota');
    });
    expect(await runAnalysis(workId, { kind: 'script' })).toMatchObject({ status: 'failed', error: 'out of quota' });

    expect(await getAnalysis(workId, 'script')).toMatchObject({
      status: 'succeeded', result: { scenes },
      sceneImages: { s1: { filename: 'a.png' }, s2: { filename: 'b.png' } },
      attempt: { status: 'failed', error: 'out of quota' },
    });
    expect(await listAnalyses(workId)).toMatchObject([{ status: 'succeeded', attempt: { status: 'failed', error: 'out of quota' } }]);

    vi.mocked(extractScenes).mockResolvedValueOnce({ extracted: { scenes: [{ id: 'new' }] }, providerId: 'p', model: 'm' });
    await runAnalysis(workId, { kind: 'script' });
    const replaced = await getAnalysis(workId, 'script');
    expect(replaced.result.scenes).toEqual([{ id: 'new' }]);
    expect(replaced).not.toHaveProperty('attempt');
    expect(replaced).not.toHaveProperty('sceneImages');
  });

  it('keeps the storyboard when the server restarts during the run', async () => {
    await adapt();
    let stop;
    vi.mocked(extractScenes).mockReturnValueOnce(new Promise((_, reject) => { stop = reject; }));
    const run = runAnalysis(workId, { kind: 'script' });
    await vi.waitFor(async () => expect((await getAnalysis(workId, 'script')).attempt?.status).toBe('running'));
    await recoverStuckAnalyses();
    expect(await getAnalysis(workId, 'script')).toMatchObject({
      status: 'succeeded', result: { scenes }, sceneImages: { s1: { filename: 'a.png' } },
      attempt: { status: 'failed', error: 'Server restarted while this analysis was running' },
    });
    stop(new Error('stopped'));
    await run;
  });

  it('keeps an earlier Format report, and shows a failed first run as failed', async () => {
    vi.mocked(runStagedLLM).mockRejectedValueOnce(new Error('timed out'));
    await runAnalysis(workId, { kind: 'format' });
    expect(await getAnalysis(workId, 'format')).toMatchObject({ status: 'failed', error: 'timed out', result: null });

    vi.mocked(runStagedLLM).mockResolvedValueOnce({ content: 'Clean prose.' }).mockRejectedValueOnce(new Error('timed out'));
    await runAnalysis(workId, { kind: 'format' });
    await runAnalysis(workId, { kind: 'format' });
    expect(await getAnalysis(workId, 'format')).toMatchObject({
      status: 'succeeded', result: { formattedBody: 'Clean prose.' }, attempt: { status: 'failed', error: 'timed out' },
    });
  });
});

describe('KIND_META', () => {
  it('registers the cuts + revise Polish pass kinds with stage + returnsJson', () => {
    expect(KIND_META.cuts).toEqual({ stage: 'writers-room-cuts', returnsJson: true });
    expect(KIND_META.revise).toEqual({ stage: 'writers-room-revise', returnsJson: false });
  });

  it('still carries the standalone analysis kinds', () => {
    for (const k of ['evaluate', 'format', 'script', 'characters', 'places', 'objects']) {
      expect(KIND_META[k]).toHaveProperty('stage');
      expect(typeof KIND_META[k].returnsJson).toBe('boolean');
    }
  });
});

describe('SHAPERS.cuts', () => {
  it('shapes typed cut findings and drops ones without an anchor quote or valid type', () => {
    const raw = JSON.stringify({
      fat_percentage: 9,
      tightest_passage: 'the best line',
      loosest_passage: 'the worst line',
      one_sentence_verdict: 'A touch loose.',
      findings: [
        { severity: 'high', anchorQuote: 'a redundant restatement here', cutType: 'REDUNDANT', problem: 'dup' },
        { anchorQuote: '', cutType: 'FAT' },            // no anchor → dropped
        { anchorQuote: 'unknown type quote', cutType: 'NONSENSE' }, // bad type → dropped
      ],
    });
    const shaped = SHAPERS.cuts(raw);
    expect(shaped.fatPercentage).toBe(9);
    expect(shaped.tightestPassage).toBe('the best line');
    expect(shaped.findings).toHaveLength(1);
    expect(shaped.findings[0]).toMatchObject({ anchorQuote: 'a redundant restatement here', cutType: 'REDUNDANT' });
  });

  it('tolerates a missing findings array', () => {
    const shaped = SHAPERS.cuts(JSON.stringify({ fat_percentage: 0 }));
    expect(shaped.findings).toEqual([]);
    expect(shaped.fatPercentage).toBe(0);
  });

  it('accepts the parsed object returned by a returnsJson staged pass', () => {
    const shaped = SHAPERS.cuts({ fat_percentage: 4, findings: [] });
    expect(shaped).toMatchObject({ fatPercentage: 4, findings: [] });
  });
});

describe('SHAPERS.revise', () => {
  it('returns the prose body, stripping a markdown fence', () => {
    expect(SHAPERS.revise('  Just prose.  ')).toEqual({ revisedBody: 'Just prose.' });
    expect(SHAPERS.revise('```markdown\nFenced prose.\n```')).toEqual({ revisedBody: 'Fenced prose.' });
  });
});
