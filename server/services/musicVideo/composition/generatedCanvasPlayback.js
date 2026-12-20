/** Host-owned producer packaged only into deliberately new Canvas candidates. */
import { generatedCanvasDigest, legacyGeneratedCanvasReference } from './generatedCanvasVersions.js';
import { CANVAS_LENS_LIMITS, createCanvasLens } from '../canvasLens.js';
import { layeredPreviewPlaybackSource, layeredPreviewSourceKey } from './previewPlaybackRuntime.js';

// Serialized beside the generated candidate's existing renderer. Original author
// functions retain the existing synchronous/deterministic section contract.
export function installGeneratedPlayback(composition, bridge, installScheduler) {
  let exactLease = 0, disposed = false, playing = false;
  const exactWork = new Set();
  let cooperativeEpoch = null, retiringCooperative;
  const now = performance.now.bind(performance);
  const fail = message => { throw new Error(message); };
  const publish = (songTime, t, scene, source, state, valid, layers) => {
    const started = now();
    bridge.draw(t, scene, source, state, false, layers);
    // A section may block the event loop. Recheck after drawing, before title,
    // film look or front pixels change; token checks alone cannot catch that.
    if (disposed || !valid()) return false;
    if (now() - started >= 100) fail('Generated drawing exceeded frame freshness');
    if (playing && source && scene?.media?.kind === 'video') {
      const latestSongTime = songTime + (now() - started) / 1000;
      const latest = bridge.state(latestSongTime);
      if (bridge.scene(latest.t) !== scene || latest.hold !== state.hold || (state.hold && latest.t !== t)) fail('Generated scene changed during drawing');
      const clock = latest.hold ? latest.t : latestSongTime;
      const end = Math.min(Number.isFinite(scene.media.outSec) ? scene.media.outSec : source.duration, source.duration);
      const last = Math.max(0, end - 0.5 / (scene.media.fps || bridge.fps));
      const target = Math.min(Math.max((scene.media.inSec || 0) + clock - scene.startSec, scene.media.inSec || 0), last);
      if (source.readyState < 2 || source.seeking || !Number.isFinite(source.currentTime) || Math.abs(source.currentTime - target) >= 0.1) fail('Generated source changed during drawing');
    }
    bridge.finish(songTime);
    bridge.commit();
    return true;
  };
  const privateComposition = {};
  installScheduler({
    duration: bridge.duration, fps: bridge.fps, state: bridge.state, scene: bridge.scene,
    source: bridge.source, sourceKey: bridge.sourceKey, layers: bridge.layers, layersReady: bridge.layersReady,
    needsSource: bridge.needsSource, videos: bridge.videos,
    get ready() { return bridge.ready; },
    publish,
    playback(on) { playing = on; bridge.playback(on); },
    dispose: bridge.dispose,
  }, privateComposition);
  const scheduler = privateComposition.previewPlayback;
  const retireCooperative = () => {
    if (cooperativeEpoch !== null) {
      retiringCooperative = scheduler.pause({ epoch: cooperativeEpoch });
      cooperativeEpoch = null;
    }
    return retiringCooperative;
  };
  if (bridge.layers) {
    const layout = composition.layout;
    composition.layout = dimensions => {
      exactLease++;
      // Cancel publication synchronously. The next seek or preparation drains
      // the old source work before using the same video or photo-stack canvas.
      retireCooperative()?.catch(() => {});
      return layout(dimensions);
    };
  }
  const reply = async (method, input) => {
    const result = await scheduler[method](input);
    if (method === 'prepare') {
      if (result.status !== 'prepared') fail('Generated preparation superseded');
      return { epoch: result.epoch, sequence: input.sequence, status: result.status, t: result.t };
    }
    return { epoch: result.epoch, sequence: input.sequence, status: result.status,
      ...(method === 'sync' && Number.isFinite(result.driftSec) ? { driftSec: result.driftSec } : {}) };
  };
  Object.defineProperty(composition, 'previewPlayback', { value: {
    version: 1, fps: 30, presentation: 'atomic-canvas-v1', mediaTiming: 'staged-output-v1',
    clock: () => scheduler.clock(),
    async prepare(input) {
      const token = ++exactLease;
      await Promise.allSettled([...exactWork]);
      if (disposed || token !== exactLease) fail('Generated preparation superseded');
      const preparation = reply('prepare', input);
      if (Number.isSafeInteger(input?.epoch) && input.epoch >= 0) {
        cooperativeEpoch = Math.max(cooperativeEpoch ?? 0, input.epoch);
      }
      return preparation;
    },
    play: input => reply('play', input), sync: input => reply('sync', input),
    async pause(input) {
      exactLease++;
      const exact = [...exactWork];
      const paused = scheduler.pause(input);
      if (Number.isSafeInteger(input?.epoch) && input.epoch >= (cooperativeEpoch ?? 0)) {
        cooperativeEpoch = null;
        retiringCooperative = paused;
      }
      const result = await paused;
      await Promise.allSettled(exact);
      return result;
    },
    async dispose() {
      disposed = true;
      exactLease++;
      const disposal = scheduler.dispose(); // Stop native media before waiting on exact source work.
      await Promise.all([disposal, Promise.allSettled([...exactWork])]);
      return disposal;
    },
  } });
  // Own readiness and finishing here instead of retaining the init-script seek
  // wrappers: their font continuations would sit outside this cancellation lease.
  composition.seek = (songTime, { reviewFootage = false } = {}) => {
    const token = ++exactLease, previous = [...exactWork];
    const retiring = retireCooperative();
    const operation = (async () => {
      await Promise.allSettled([...previous, retiring]);
      await bridge.ready;
      if (token !== exactLease || disposed) return;
      const state = bridge.state(songTime), t = state.t, scene = bridge.scene(t);
      const layers = scene ? await bridge.layers?.(scene, t) : null;
      if (token !== exactLease || disposed) return;
      const source = scene && bridge.needsSource(scene) ? await bridge.source(scene, t) : null;
      if (token !== exactLease || disposed) return;
      bridge.draw(t, scene, source, state, reviewFootage, layers);
      if (token !== exactLease || disposed) return;
      // Exact rendering retains its existing operation deadline, rather than a
      // live freshness limit. Its source clock is paused at the requested frame.
      bridge.finish(songTime);
      bridge.commit();
    })();
    exactWork.add(operation);
    operation.then(() => exactWork.delete(operation), () => exactWork.delete(operation));
    return operation;
  };
}

const WIPE_BRIDGE = `
    async layers(scene, t) {
      const wipe = wipeAt(scene, t);
      if (!wipe) return null;
      if (heldFits(scene, generatedHeld)) return generatedHeld;
      const layout = generatedLayout;
      const source = cardFor(wipe.from) ? null : await sourceFor(wipe.from, wipe.fromT);
      if (layout !== generatedLayout) return null;
      // Snapshot the authored picture before resolving the incoming drawable.
      // Two photo stacks (or shots of the same video) can share a source.
      const held = wipeCanvas('out');
      const front = canvas, frontContext = ctx;
      try {
        canvas = held; ctx = held.getContext('2d'); ctx.reset();
        const frameTime = frameOf(wipe.fromT) / FPS;
        drawGeneratedPicture(frameTime, wipe.from, source, eventState(frameTime));
      } finally { canvas = front; ctx = frontContext; }
      generatedHeld = { scene, canvas: held };
      return generatedHeld;
    },
    layersReady: (scene, t, layers) => !wipeAt(scene, t) || heldFits(scene, layers),`;

const bridgeSource = (wipes) => `
  (${installGeneratedPlayback.toString()})(globalThis.portosComposition, {
    get ready() { return Promise.all([ready, globalThis.__portosTitleCard?.ready?.()]); },
    duration: DURATION, fps: FPS,
    state: eventState, scene: sceneAt, source: sourceFor,
    ${layeredPreviewSourceKey}${wipes ? WIPE_BRIDGE : ''}
    needsSource: scene => !cardFor(scene),
    videos: () => [...videos.values()].map(entry => entry.el),
    playback: on => globalThis.__portosFilmLook?.playback(on),
    draw(t, scene, source, state, reviewFootage, layers) {
      ${wipes ? `const wipe = wipeAt(scene, t);
      if (wipe && !heldFits(scene, layers)) throw new Error('Generated wipe has no held frame');` : ''}
      if (!generatedBack) {
        generatedBack = document.createElement('canvas');
        generatedBack.width = W; generatedBack.height = H;
      }
      if (generatedBack.width !== W) generatedBack.width = W;
      if (generatedBack.height !== H) generatedBack.height = H;
      const front = canvas, frontContext = ctx;
      // Keep the renderer's persistent state and paths, just as ordinary seek
      // does. Resetting here would change inherited typography/path semantics.
      try {
        canvas = generatedBack; ctx = generatedBack.getContext('2d');
        render(t, scene, source, state, reviewFootage${wipes ? ', wipe ? { ...wipe, held: layers.canvas } : null' : ''});
      }
      finally { canvas = front; ctx = frontContext; }
    },
    finish(songTime) {
      globalThis.__portosFilmLook?.frame(Math.round(songTime * FPS));
      globalThis.__portosTitleCard?.draw(songTime);
    },
    commit() {
      ctx.save();
      try {
        ctx.resetTransform(); ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'copy'; ctx.filter = 'none';
        ctx.drawImage(generatedBack, 0, 0);
      } finally { ctx.restore(); }
    },
    dispose() {
      for (const entry of videos.values()) { entry.el.pause(); entry.el.removeAttribute('src'); entry.el.load(); }
      videos.clear(); images.clear();${wipes ? `
      generatedHeld = null;
      for (const buffer of Object.values(wipeCanvases)) { buffer.width = 0; buffer.height = 0; }` : ''}
      if (generatedBack) { generatedBack.width = 0; generatedBack.height = 0; generatedBack = null; }
    },
  }, ${layeredPreviewPlaybackSource});
`;

const LENS_REPORTER = `
  const canvasLens = (${createCanvasLens.toString()})(${JSON.stringify(CANVAS_LENS_LIMITS)});
  let lensReport = null, lastLensReport = null, lensPlaying = false;
  function publishLensReport() {
    if (!lensReport) { lastLensReport = null; return; }
    if (typeof globalThis.__portosPreview !== 'function') return;
    const { sectionId, frame, settings } = lensReport;
    const effects = Object.keys(settings).join(',') + (settings.chromatic?.mode || '');
    const sameEffects = lastLensReport?.sectionId === sectionId && lastLensReport.effects === effects;
    if (lensPlaying && sameEffects && Math.abs(frame - lastLensReport.frame) < FPS / 4) return;
    lastLensReport = { sectionId, frame, effects };
    window.postMessage({ type: 'portos-mv:canvas-lens', canvasLens: JSON.stringify(lensReport) }, '*');
  }
`;

const lensSeams = [
  ['  let generatedBack = null;', `  let generatedBack = null;${LENS_REPORTER}`],
  ['    const before = reviewFootage && source ? footagePixels() : null;', '    lensReport = null;\n    const before = reviewFootage && source ? footagePixels() : null;'],
  ['      const inset = 0.1;', '      const inset = 0.1;\n      let lensSettings;'],
  ['        const drawing = authored.fn(', `        Object.defineProperty(ctx, 'lens', { value: Object.create(null), configurable: true, writable: true });
        const drawing = authored.fn(`],
  [
    '      } finally { ctx.restore(); }\n    }\n    const effects = templateEffects(scene);',
    `        lensSettings = canvasLens.normalize(Object.getOwnPropertyDescriptor(ctx, 'lens')?.value);
      } finally { delete ctx.lens; ctx.restore(); }
      if (lensSettings) {
        const frame = frameOf(t);
        canvasLens.apply(ctx, frame, lensSettings);
        lensReport = { sectionId: authored.section.id, label: authored.section.label || authored.section.id, frame, settings: lensSettings };
      }
    }
    const effects = templateEffects(scene);`,
  ],
  ['    playback: on => globalThis.__portosFilmLook?.playback(on),', '    playback(on) { lensPlaying = on; globalThis.__portosFilmLook?.playback(on); },'],
  ['        ctx.drawImage(generatedBack, 0, 0);', '        ctx.drawImage(generatedBack, 0, 0);\n        publishLensReport();'],
  ['    dispose() {\n      for (const entry', '    dispose() {\n      canvasLens.dispose();\n      for (const entry'],
];

// Split the stock render at its host overlays. Move its existing wipe painter
// after authored code and shot effects so both sides are complete pictures.
function withGeneratedWipePictures(source) {
  const wipe = '    if (wipe?.held) {';
  const review = '    const before = reviewFootage && source ? footagePixels() : null;';
  const render = '  function render(t, scene, source, state, reviewFootage = false, wipe = null) {';
  const overlays = '    drawHud(t);';
  const measurement = 'compareFootagePixels(before, footagePixels(),';
  const wipeStart = source.indexOf(wipe);
  const wipeEnd = source.indexOf(review, wipeStart);
  if (wipeStart < 0 || wipeEnd < 0 || [render, wipe, review, overlays, measurement].some(seam => source.split(seam).length !== 2)) {
    throw new Error('Generated Canvas wipe host seam changed');
  }
  const painter = source.slice(wipeStart, wipeEnd);
  return (source.slice(0, wipeStart) + source.slice(wipeEnd))
    .replace(render, '  function drawGeneratedPicture(t, scene, source, state, reviewFootage = false) {')
    .replace(overlays, () => `    return before;
  }

${render}
    const before = drawGeneratedPicture(t, scene, source, state, reviewFootage);
    const incomingPixels = before && wipe?.held ? footagePixels() : null;
${painter}${overlays}`)
    .replace(measurement, 'compareFootagePixels(before, incomingPixels || footagePixels(),');
}

/** Canonical host seams only; never called for an existing/imported document. */
export function generatedCanvasPlaybackEngine(original, { lens = true } = {}) {
  let source = original.toString();
  const wipes = source.includes('// portos-selected-effects: 2');
  if (wipes) source = withGeneratedWipePictures(source);
  for (const [from, to] of [
    ["  const canvas = document.getElementById('stage');", "  let canvas = document.getElementById('stage');"],
    ["  const ctx = canvas.getContext('2d');", `  let ctx = canvas.getContext('2d');
  let generatedBack = null;${wipes ? `
  let generatedHeld = null, generatedLayout = 0;
  const heldFits = (scene, held) => held === generatedHeld && held?.scene === scene;` : ''}`],
    ['    W = width; H = height;', `    W = width; H = height;
    if (generatedBack) { generatedBack.width = 0; generatedBack.height = 0; generatedBack = null; }${wipes ? `
    generatedLayout++;
    generatedHeld = null;` : ''}`],
    ['        authored.fn(source ? footageOverlayContext(ctx) : ctx, {', '        const drawing = authored.fn(source ? footageOverlayContext(ctx) : ctx, {'],
    ['          events: state.activeEvents, reactiveGain: state.reactiveGain, hold: state.hold,\n        });', '          events: state.activeEvents, reactiveGain: state.reactiveGain, hold: state.hold,\n        });\n        if (drawing && typeof drawing.then === \'function\') { Promise.resolve(drawing).catch(() => {}); throw new Error(\'Generated sections must draw synchronously\'); }'],
    ['\n})();\n', `${bridgeSource(wipes)}\n})();\n`],
    ...(lens ? lensSeams : []),
  ]) {
    if (source.split(from).length !== 2) throw new Error('Generated Canvas playback host seam changed');
    source = source.replace(from, () => to);
  }
  return Buffer.from(source);
}

/** Recognize only canonical wrappers so a customized document is preserved. */
export function matchesGeneratedCanvasPlaybackEngine(engine, reference) {
  return legacyGeneratedCanvasReference(engine) === generatedCanvasDigest(reference)
    || engine.equals(generatedCanvasPlaybackEngine(reference, { lens: false }));
}
