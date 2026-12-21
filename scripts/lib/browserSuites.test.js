import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXCLUSIVE_CAPTURE_TESTS } from '../vitestCiPool.js';
import { BROWSER_SUITES, browserShardSlice, browserSmokeMemoDonors, FULL_BROWSER_SHARD_COUNT } from './browserSuites.js';
import { browserTestProfileFiles } from './browserTestProfiles.js';
import { NEVER_MARKER, createDiskFs } from './testMemo.js';
import { listRepositoryFiles } from './testMemoRunner.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createFactsCache } from './testMemo/factsCache.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const visual = 'server/services/musicVideo/composition/documentRender.browser.test.js';
const templates = 'server/services/musicVideo/composition/documentRenderTemplates.browser.test.js';
const timeline = 'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js';
const effects = 'server/services/musicVideo/composition/documentRenderEffects.browser.test.js';
const templateParity = 'server/services/musicVideo/composition/documentTemplateParity.browser.test.js';
const htmlComposition = 'server/services/htmlComposition/index.test.js';
const animatic = 'server/services/musicVideo/animaticCapture.browser.test.js';
const overlays = 'server/services/musicVideo/animaticCaptureOverlays.browser.test.js';

describe('browser shard ownership', () => {
  it.each([1, 2, 3, 4, FULL_BROWSER_SHARD_COUNT])('assigns every registered suite once with %i shards', count => {
    for (const profile of ['smoke', 'full']) {
      const shards = Array.from({ length: count }, (_, index) => browserShardSlice(BROWSER_SUITES, { index: index + 1, count }, profile));
      expect(shards.flat().sort()).toEqual([...BROWSER_SUITES].sort());
    }
  });

  it.each([2, 4, FULL_BROWSER_SHARD_COUNT])('assigns the document render capture suites to separate runners with %i shards', count => {
    for (const profile of ['smoke', 'full']) {
      const shards = Array.from({ length: count }, (_, index) => browserShardSlice([visual, timeline], { index: index + 1, count }, profile));
      expect(shards.filter(files => files.length === 1)).toHaveLength(2);
    }
    expect(EXCLUSIVE_CAPTURE_TESTS).toEqual(expect.arrayContaining([visual, timeline].map(file => file.slice('server/'.length))));
  });

  it.each([4, FULL_BROWSER_SHARD_COUNT])('keeps template parity off the visual, HTML composition and animatic runners with %i shards after scoping', count => {
    const scope = [visual, timeline, templateParity, htmlComposition, animatic];
    for (const profile of ['smoke', 'full']) {
      const shards = Array.from({ length: count }, (_, index) => browserShardSlice(scope, { index: index + 1, count }, profile));
      const parityShard = shards.find(files => files.includes(templateParity));
      expect(parityShard).toBeDefined();
      expect(shards.filter(files => files.some(file => file !== templateParity))).toHaveLength(4);
      for (const file of [visual, htmlComposition, animatic]) expect(parityShard).not.toContain(file);
      for (const [index, files] of shards.entries()) {
        expect(files).toEqual(browserShardSlice(BROWSER_SUITES, { index: index + 1, count }, profile).filter(file => scope.includes(file)));
      }
    }
  });

  it('keeps broad owners stable for scoped selections within each profile', () => {
    const count = FULL_BROWSER_SHARD_COUNT;
    for (const profile of ['smoke', 'full']) {
      const selected = browserTestProfileFiles(profile, BROWSER_SUITES);
      for (let index = 1; index <= count; index++) {
        const shard = { index, count };
        const files = browserShardSlice(BROWSER_SUITES, shard, profile);
        expect(browserShardSlice(selected, shard, profile)).toEqual(files.filter(file => selected.includes(file)));
        expect(files.length).toBeGreaterThanOrEqual(4);
        expect(files.length).toBeLessThanOrEqual(7);
      }
    }
  });

  it.each(['full', 'smoke'])('limits serial captures on seven-shard runners 2 and 3 in %s', profile => {
    const selected = browserTestProfileFiles(profile, BROWSER_SUITES);
    for (const [index, limit] of [[2, 3], [3, 2]]) {
      const files = browserShardSlice(selected, { index, count: FULL_BROWSER_SHARD_COUNT }, profile);
      const captures = files.filter(file => EXCLUSIVE_CAPTURE_TESTS.includes(file.slice('server/'.length)));
      expect(captures.length).toBeLessThanOrEqual(limit);
    }
  });

  it('restores exactly the distinct full-run donors of selected moved smoke suites', () => {
    const count = FULL_BROWSER_SHARD_COUNT;
    const smoke = browserTestProfileFiles('smoke', BROWSER_SUITES);
    for (let index = 1; index <= count; index++) {
      const selected = browserShardSlice(smoke, { index, count }, 'smoke');
      const donors = Array.from({ length: count }, (_, i) => i + 1)
        .filter(owner => owner !== index && browserShardSlice(selected, { index: owner, count }, 'full').length > 0);
      expect(browserSmokeMemoDonors(smoke, index)).toEqual(donors);
      expect(donors.length).toBeLessThanOrEqual(2);
    }
    expect(browserSmokeMemoDonors([templates], 4)).toEqual([5]);
    expect(browserSmokeMemoDonors([templates, timeline], 4)).toEqual([5]);
    expect(browserSmokeMemoDonors([timeline], 4)).toEqual([]);
    expect(browserSmokeMemoDonors([templates], 5)).toEqual([]);
  });

  it.each([2, 4, FULL_BROWSER_SHARD_COUNT])('gives each split capture a separate runner with %i shards', count => {
    const files = [visual, templates, timeline, effects, animatic, overlays];
    expect(EXCLUSIVE_CAPTURE_TESTS).toEqual(expect.arrayContaining(files.map(file => file.slice('server/'.length))));
    for (const profile of ['smoke', 'full']) {
      const owners = new Map(Array.from({ length: count }, (_, i) =>
        browserShardSlice(files, { index: i + 1, count }, profile).map(file => [file, i])).flat());
      expect(owners.get(visual)).not.toBe(owners.get(templates));
      expect(owners.get(timeline)).not.toBe(owners.get(effects));
      expect(owners.get(animatic)).not.toBe(owners.get(overlays));
    }
  });

  it('keeps the four-shard GPU owner shared across profiles', () => {
    const gpu = 'server/lib/film/filmLookGpu.browser.test.js';
    expect(browserShardSlice([gpu], { index: 2, count: 2 }, 'full')).toEqual([]);
    expect(browserShardSlice([gpu], { index: 2, count: 2 }, 'smoke')).toEqual([gpu]);
    const fullFourShard = Array.from({ length: 4 }, (_, index) => browserShardSlice([gpu], { index: index + 1, count: 4 }, 'full'));
    const smokeFourShard = Array.from({ length: 4 }, (_, index) => browserShardSlice([gpu], { index: index + 1, count: 4 }, 'smoke'));
    expect(smokeFourShard).toEqual(fullFourShard);
  });
});

// Per-suite [project, seconds] from full main run 50677950262. The `parallel` project
// runs first and all together, so it costs its slowest suite; the `capture` project then
// runs one suite at a time. Runner setup, Chrome and teardown add a fixed 13s, which
// reproduces that run's 68s (shard 3) to 289s (shard 6) test steps.
const MEASURED_SECONDS = {
  'server/lib/film/filmLook.browser.test.js': ['capture', 30.8],
  'server/lib/film/filmLookGpu.browser.test.js': ['capture', 122.0],
  'server/lib/musicVideo/musicVideoTitleCard.browser.test.js': ['capture', 2.5],
  'server/routes/autofixerUi.browser.test.js': ['parallel', 4.0],
  'server/routes/catalogGreyboxViewer.browser.test.js': ['capture', 30.6],
  'server/routes/film/filmDevelopment.browser.test.js': ['parallel', 3.6],
  'server/routes/manualUpdateRecovery.browser.test.js': ['parallel', 2.0],
  'server/routes/musicVideoProductionReview.browser.test.js': ['capture', 37.6],
  'server/routes/musicVideoRichAuthoring.browser.test.js': ['capture', 77.0],
  'server/routes/musicVideoSongRevision.browser.test.js': ['parallel', 6.7],
  'server/services/browserVaultFill.browser.test.js': ['parallel', 4.2],
  'server/services/codeAnimation/export.realBrowser.test.js': ['capture', 14.2],
  'server/services/codeAnimation/poster.realBrowser.test.js': ['capture', 10.2],
  'server/services/fableLoom/static-player/player.browser.test.js': ['parallel', 3.2],
  'server/services/federatedMedia/sourceAudio.browser.test.js': ['parallel', 0.3],
  'server/services/greyboxRender.browser.test.js': ['parallel', 15.2],
  'server/services/htmlComposition/index.test.js': ['capture', 130.8],
  'server/services/imageGen/geminiWebResponseText.browser.test.js': ['parallel', 2.2],
  'server/services/musicVideo/animaticCapture.browser.test.js': ['capture', 41.2],
  'server/services/musicVideo/animaticCaptureOverlays.browser.test.js': ['capture', 35.7],
  'server/services/musicVideo/composition/compositionRender.test.js': ['parallel', 62.3],
  'server/services/musicVideo/composition/documentFilmLook.browser.test.js': ['capture', 1.2],
  'server/services/musicVideo/composition/documentRender.browser.test.js': ['capture', 110.7],
  'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js': ['capture', 78.8],
  'server/services/musicVideo/composition/documentRenderEffects.browser.test.js': ['capture', 58.0],
  'server/services/musicVideo/composition/documentRenderGeneration.browser.test.js': ['capture', 46.5],
  'server/services/musicVideo/composition/documentRenderTemplates.browser.test.js': ['capture', 57.4],
  'server/services/musicVideo/composition/documentTemplateParity.browser.test.js': ['parallel', 86.5],
  'server/services/musicVideo/composition/documentVignette.browser.test.js': ['capture', 7.8],
  'server/services/musicVideo/devArtifactPdf.browser.test.js': ['parallel', 1.8],
  'server/services/musicVideo/documentTemplates/layered/engine.controls.browser.test.js': ['capture', 8.7],
  'server/services/musicVideo/documentTemplates/layered/engine.overlay.browser.test.js': ['capture', 0.8],
  'server/services/musicVideo/documentTemplates/shared/lyricType.browser.test.js': ['capture', 0.5],
  'server/services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js': ['capture', 9.6],
  'server/services/musicVideo/filmLookFinish.browser.test.js': ['parallel', 94.4],
  'server/services/musicVideo/lyrics/lyricPlaythrough.browser.test.js': ['parallel', 2.8],
  'server/services/musicVideo/overlayTextService.browser.test.js': ['capture', 12.4],
  'server/services/musicVideo/publish/linkedin.browser.test.js': ['parallel', 2.8],
  'server/services/musicVideo/publish/sunoHook.browser.test.js': ['capture', 20.3],
  'server/services/musicVideo/publish/x.browser.test.js': ['parallel', 16.1],
  'server/services/videoGen/falExtension.browser.test.js': ['parallel', 4.0],
  'server/services/videoGen/realesrganUpscale.browser.test.js': ['parallel', 4.0],
  'server/services/videoTimeline/local.filmLook.browser.test.js': ['parallel', 5.0],
};
const RUNNER_OVERHEAD_SECONDS = 13;

describe('full browser shard balance (#24828)', () => {
  const predicted = Array.from({ length: FULL_BROWSER_SHARD_COUNT }, (_, i) => {
    const files = browserShardSlice(BROWSER_SUITES, { index: i + 1, count: FULL_BROWSER_SHARD_COUNT }, 'full');
    const seconds = (project) => files.filter(file => MEASURED_SECONDS[file][0] === project).map(file => MEASURED_SECONDS[file][1]);
    return RUNNER_OVERHEAD_SECONDS + Math.max(0, ...seconds('parallel')) + seconds('capture').reduce((sum, value) => sum + value, 0);
  });

  it('measures every registered suite', () => {
    expect(Object.keys(MEASURED_SECONDS).sort()).toEqual([...BROWSER_SUITES].sort());
  });

  it('keeps the cold full run within 1.4x between its slowest and fastest runner', () => {
    expect(Math.max(...predicted) / Math.min(...predicted)).toBeLessThan(1.4);
    expect(Math.max(...predicted)).toBeLessThan(195);
  });
});

// A `test-memo: never` suite keeps its shard booting on every full plan (#24522), and the
// OS-jail probes (#24828) are keyed through the `osJail` tool instead.
describe('browser suites and the test memo (#24828)', () => {
  it('declares no registered browser suite never memoized', () => {
    const declared = BROWSER_SUITES.filter(file => NEVER_MARKER.test(nodeFs.readFileSync(nodePath.join(repoRoot, file), 'utf8')));
    expect(declared).toEqual([]);
  });

  it('keys the OS jail of the sheet PDF export', () => {
    // Greybox capture also probes the jail but, as every Vite suite, keys the whole client tree
    // (and fails closed on its size) until a recorded run narrows it to the files it served.
    const suite = 'server/services/musicVideo/devArtifactPdf.browser.test.js';
    // Both probes read the same tree: share one file list and parsed-facts cache so the suite's AST closure is walked once.
    const fs = createDiskFs(repoRoot, nodeFs, nodePath);
    const tracked = listRepositoryFiles(repoRoot);
    const factsCache = createFactsCache();
    const keyed = (osJail) => computeTestMemoKeys([suite], {
      fs, listFiles: () => tracked, factsCache, workspace: 'server', env: {}, platform: 'linux', arch: 'x64', nodeVersion: '24.0.0',
      toolVersion: (tool) => (tool === 'osJail' ? osJail : `${tool} 1.0.0`),
    }).get(suite).floor;
    const withJail = keyed('linux /usr/bin/bwrap');
    expect(withJail).toMatchObject({ memoizable: true, tools: expect.any(Set) });
    expect(withJail.tools.has('osJail')).toBe(true);
    expect(keyed('none').key).not.toBe(withJail.key);
  });
});
