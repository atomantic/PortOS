// Register the browser-owned Vitest suites and the runner of each in the browser job.
//
// Linux unit jobs exclude these suites so each runs once in hosted CI. Prerequisite guards fail
// closed when browser coverage is required.
//
// Owners balance hosted per-file timings. A runner takes its serial captures plus its slowest
// parallel suite, so template parity (86s, parallel) and GPU capture (122s, serial) sit on the
// lighter runners: predicted 164-188s each (`browserSuites.test.js` holds the measured table).
const BROWSER_SUITE_OWNERS = {
  'server/lib/film/filmLook.browser.test.js': 7,
  'server/lib/film/filmLookGpu.browser.test.js': 3,
  'server/routes/catalogGreyboxViewer.browser.test.js': 2,
  'server/routes/musicVideoProductionReview.browser.test.js': 4,
  'server/routes/musicVideoRichAuthoring.browser.test.js': 5,
  'server/routes/musicVideoSongRevision.browser.test.js': 5,
  'server/services/codeAnimation/export.realBrowser.test.js': 5,
  'server/services/fableLoom/static-player/player.browser.test.js': 1,
  'server/services/federatedMedia/sourceAudio.browser.test.js': 1,
  'server/services/film/codePage.browser.test.js': 6,
  'server/services/browserVaultFill.browser.test.js': 4,
  'server/services/browser/liveView.browser.test.js': 4,
  'server/services/browser/liveInput.browser.test.js': 4,
  'server/services/stitchBrowser/browser.browser.test.js': 2,
  'server/services/greyboxRender.browser.test.js': 2,
  'server/services/htmlComposition/index.test.js': 7,
  'server/services/musicVideo/animaticCapture.browser.test.js': 3,
  'server/services/musicVideo/animaticCaptureOverlays.browser.test.js': 1,
  'server/services/musicVideo/composition/compositionRender.test.js': 6,
  'server/services/musicVideo/composition/documentRender.browser.test.js': 1,
  'server/services/musicVideo/composition/documentRenderTemplates.browser.test.js': 5,
  'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js': 4,
  'server/services/musicVideo/composition/documentRenderEffects.browser.test.js': 2,
  'server/services/musicVideo/composition/documentRenderGeneration.browser.test.js': 6,
  'server/services/musicVideo/composition/documentTemplateParity.browser.test.js': 2,
  'server/services/musicVideo/composition/documentFilmLook.browser.test.js': 7,
  'server/services/musicVideo/composition/documentVignette.browser.test.js': 6,
  'server/services/musicVideo/filmLookFinish.browser.test.js': 6,
  'server/services/musicVideo/documentTemplates/layered/engine.controls.browser.test.js': 7,
  'server/services/musicVideo/documentTemplates/layered/engine.overlay.browser.test.js': 1,
  'server/services/musicVideo/documentTemplates/shared/lyricType.browser.test.js': 4,
  'server/services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js': 4,
  'server/services/musicVideo/lyrics/lyricPlaythrough.browser.test.js': 3,
  'server/routes/manualUpdateRecovery.browser.test.js': 7,
  'server/routes/autofixerUi.browser.test.js': 2,
  'server/services/musicVideo/overlayTextService.browser.test.js': 5,
  'server/services/codeAnimation/poster.realBrowser.test.js': 1,
  'server/services/videoGen/falExtension.browser.test.js': 7,
  'server/services/videoGen/realesrganUpscale.browser.test.js': 7,
  'server/services/imageGen/geminiWebResponseText.browser.test.js': 4,
  'server/services/musicVideo/devArtifactPdf.browser.test.js': 3,
  'server/services/musicVideo/publish/instagram.browser.test.js': 3,
  'server/services/musicVideo/publish/substack.browser.test.js': 3,
  'server/routes/film/filmDevelopment.browser.test.js': 3,
  'server/services/videoTimeline/local.filmLook.browser.test.js': 2,
};
export const BROWSER_SUITES = Object.keys(BROWSER_SUITE_OWNERS);

// Hosted Linux Chromium lacks the hardware H.264 quantizer these cases probe.
// Keep them discoverable in the ordinary server workspace on capable hosts.
export const HARDWARE_BROWSER_SUITES = [
  'server/services/musicVideo/filmLookFinish.webcodecs.browser.test.js',
];
export const FULL_BROWSER_SHARD_COUNT = 7;

/** A real-Chromium suite the client runner collects (`client/**\/*.browser.test.js`). */
export const isClientBrowserSuite = (path) => /^client\/.+\.browser\.test\.[cm]?[jt]sx?$/.test(path);

/**
 * Assign from the complete registry so a scoped selection or a memo hit cannot
 * move a suite to another runner. Any other count than the full one spreads the registry evenly.
 */
export function browserShardSlice(files, { index, count }) {
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || index < 1 || index > count) {
    throw new Error('Invalid browser shard');
  }
  const selected = new Set(files);
  const unknown = [...selected].filter(file => !BROWSER_SUITES.includes(file));
  if (unknown.length) throw new Error(`Unregistered browser shard inputs: ${unknown.join(', ')}`);
  const owner = (file, position) => (count === FULL_BROWSER_SHARD_COUNT ? BROWSER_SUITE_OWNERS[file] : (position % count) + 1);
  return BROWSER_SUITES.filter((file, position) => selected.has(file) && owner(file, position) === index);
}
