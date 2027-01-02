import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXCLUSIVE_CAPTURE_TESTS } from '../vitestCiPool.js';
import { BROWSER_SUITES, browserShardSlice, FULL_BROWSER_SHARD_COUNT } from './browserSuites.js';
import { NEVER_MARKER, createDiskFs } from './testMemo.js';
import { listRepositoryFiles } from './testMemoRunner.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createFactsCache } from './testMemo/factsCache.js';

const repoRoot = nodePath.join(import.meta.dirname, '../..');

const shards = (files, count) => Array.from({ length: count }, (_, i) => browserShardSlice(files, { index: i + 1, count }));

describe('browser shard ownership', () => {
  it.each([1, 2, FULL_BROWSER_SHARD_COUNT])('assigns every registered suite once with %i shards', count => {
    expect(shards(BROWSER_SUITES, count).flat().sort()).toEqual([...BROWSER_SUITES].sort());
  });

  it('keeps the owner of a suite when only part of the registry is selected', () => {
    const selected = BROWSER_SUITES.filter((_, index) => index % 3 === 0);
    expect(shards(selected, FULL_BROWSER_SHARD_COUNT))
      .toEqual(shards(BROWSER_SUITES, FULL_BROWSER_SHARD_COUNT).map(files => files.filter(file => selected.includes(file))));
  });
});

// Per-suite [project, seconds] from full main run 50677950262. The `parallel` project
// runs first and all together, so it costs its slowest suite; the `capture` project then
// runs one suite at a time. Runner setup, Chrome and teardown add a fixed 13s, which
// reproduces that run's 68s (shard 3) to 289s (shard 6) test steps.
const MEASURED_SECONDS = {
  'server/lib/film/filmLook.browser.test.js': ['capture', 30.8],
  'server/lib/film/filmLookGpu.browser.test.js': ['capture', 122.0],
  'server/routes/autofixerUi.browser.test.js': ['parallel', 4.0],
  'server/routes/catalogGreyboxViewer.browser.test.js': ['capture', 30.6],
  'server/routes/film/filmDevelopment.browser.test.js': ['parallel', 3.6],
  'server/routes/manualUpdateRecovery.browser.test.js': ['parallel', 2.0],
  'server/routes/musicVideoProductionReview.browser.test.js': ['capture', 37.6],
  'server/routes/musicVideoRichAuthoring.browser.test.js': ['capture', 77.0],
  'server/routes/musicVideoSongRevision.browser.test.js': ['parallel', 6.7],
  'server/services/browserVaultFill.browser.test.js': ['parallel', 4.2],
  'server/services/browser/liveView.browser.test.js': ['parallel', 2.5], // Local owned-Chrome estimate.
  'server/services/browser/liveInput.browser.test.js': ['parallel', 9], // Local owned-Chrome estimate.
  'server/services/stitchBrowser/browser.browser.test.js': ['parallel', 79.3], // Local owned-Chromium estimate until the full hosted run.
  'server/services/codeAnimation/export.realBrowser.test.js': ['capture', 14.2],
  'server/services/codeAnimation/poster.realBrowser.test.js': ['capture', 10.2],
  'server/services/fableLoom/static-player/player.browser.test.js': ['parallel', 3.2],
  'server/services/federatedMedia/sourceAudio.browser.test.js': ['parallel', 0.3],
  'server/services/film/codePage.browser.test.js': ['parallel', 5.0], // a local estimate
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
  'server/services/musicVideo/publish/instagram.browser.test.js': ['parallel', 12.5], // Local isolated Chromium estimate.
  'server/services/musicVideo/publish/substack.browser.test.js': ['parallel', 1.1], // Local isolated Chromium estimate.
  'server/services/musicVideo/documentTemplates/layered/engine.controls.browser.test.js': ['capture', 8.7],
  'server/services/musicVideo/documentTemplates/layered/engine.overlay.browser.test.js': ['capture', 0.8],
  'server/services/musicVideo/documentTemplates/shared/lyricType.browser.test.js': ['capture', 0.5],
  'server/services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js': ['capture', 9.6],
  'server/services/musicVideo/filmLookFinish.browser.test.js': ['parallel', 94.4],
  'server/services/musicVideo/lyrics/lyricPlaythrough.browser.test.js': ['parallel', 2.8],
  'server/services/musicVideo/overlayTextService.browser.test.js': ['capture', 12.4],
  'server/services/videoGen/falExtension.browser.test.js': ['parallel', 4.0],
  'server/services/videoGen/realesrganUpscale.browser.test.js': ['parallel', 4.0],
  'server/services/videoTimeline/local.filmLook.browser.test.js': ['parallel', 5.0],
};
const RUNNER_OVERHEAD_SECONDS = 13;

describe('full browser shard balance (#24828)', () => {
  const predicted = shards(BROWSER_SUITES, FULL_BROWSER_SHARD_COUNT).map(files => {
    const seconds = (project) => files.filter(file => MEASURED_SECONDS[file][0] === project).map(file => MEASURED_SECONDS[file][1]);
    return RUNNER_OVERHEAD_SECONDS + Math.max(0, ...seconds('parallel')) + seconds('capture').reduce((sum, value) => sum + value, 0);
  });

  it('measures every registered suite', () => {
    expect(Object.keys(MEASURED_SECONDS).sort()).toEqual([...BROWSER_SUITES].sort());
    const captures = Object.keys(MEASURED_SECONDS).filter(file => MEASURED_SECONDS[file][0] === 'capture');
    expect(captures).toEqual(BROWSER_SUITES.filter(file => EXCLUSIVE_CAPTURE_TESTS.includes(file.slice('server/'.length))).sort());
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
