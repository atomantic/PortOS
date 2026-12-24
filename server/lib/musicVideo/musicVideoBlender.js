/**
 * Shared Music Video Blender film vocabulary: engine, quality and note-status enums, shot-id and path
 * rules, default settings, and `normalizeBlender*` helpers.
 *
 * Shared vocabulary of the Music Video "Blender film" render style
 * (`composition.mode === 'blender'`): the settings shape, the id and path
 * rules, and the frame arithmetic the server, the Python driver and the client
 * must agree on. Pure and browser-safe. See docs/features/music-video.md#blender-films.
 */

// PortOS engine ids. `BLENDER_EEVEE_NEXT` is EEVEE on every supported Blender
// (the driver maps it to Blender 5's `BLENDER_EEVEE`).
export const MUSIC_VIDEO_BLENDER_ENGINES = Object.freeze(['BLENDER_EEVEE_NEXT', 'CYCLES']);
export const MUSIC_VIDEO_BLENDER_QUALITIES = Object.freeze(['still', 'sheet', 'preview', 'final']);
export const MUSIC_VIDEO_BLENDER_SHEET_LIMITS = Object.freeze({
  every: { min: 1, max: 24, default: 3 },
  columns: { min: 2, max: 12, default: 6 },
  maxTiles: 96,
});
// Motion references: short Media History clips a shot is reviewed against, for timing only.
export const MUSIC_VIDEO_BLENDER_MOTION_REFERENCE_LIMITS = Object.freeze({
  perShot: 3,
  speed: { min: 0.25, max: 4, default: 1 },
  noteMax: 500,
  secMax: 36000,
});
export const MUSIC_VIDEO_BLENDER_MOTION_REFERENCE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
export const MUSIC_VIDEO_BLENDER_NOTE_STATUSES = Object.freeze(['todo', 'wip', 'review', 'approved']);
export const MUSIC_VIDEO_BLENDER_MAX_SHOTS = 400;

// A shot id names a folder under renders/; a source path names a file under src/.
export const MUSIC_VIDEO_BLENDER_SHOT_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
export const MUSIC_VIDEO_BLENDER_SOURCE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,5}$/;
export const MUSIC_VIDEO_BLENDER_TEXT_EXTENSIONS = Object.freeze(['py', 'js', 'mjs', 'json', 'txt', 'md']);
// A shot draws in Blender unless it says `code`. A code module is an ES module under src/.
export const MUSIC_VIDEO_BLENDER_RENDERERS = Object.freeze(['blender', 'code']);
export const MUSIC_VIDEO_BLENDER_CODE_SPACES = Object.freeze(['canvas', 'three']);
export const MUSIC_VIDEO_BLENDER_LAYER_PLACES = Object.freeze(['over', 'under']);
export const MUSIC_VIDEO_BLENDER_LAYER_BLENDS = Object.freeze(['normal', 'screen', 'add', 'multiply']);
export const MUSIC_VIDEO_BLENDER_MAX_LAYERS = 8;
export const MUSIC_VIDEO_BLENDER_SOURCE_EXTENSIONS = Object.freeze([
  ...MUSIC_VIDEO_BLENDER_TEXT_EXTENSIONS, 'png', 'jpg', 'jpeg', 'webp', 'exr', 'hdr', 'ttf', 'otf', 'wav', 'mp4', 'glb', 'obj', 'blend',
]);
export const MUSIC_VIDEO_BLENDER_TEXT_MAX_BYTES = 2 * 1024 * 1024;

// Film options: what a film's describe(ctx) may declare for the operator to set.
export const MUSIC_VIDEO_BLENDER_OPTION_KEY = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
export const MUSIC_VIDEO_BLENDER_OPTION_TYPES = Object.freeze(['choice', 'boolean', 'number', 'text']);
export const MUSIC_VIDEO_BLENDER_MAX_OPTIONS = 24;
export const MUSIC_VIDEO_BLENDER_MAX_CHOICES = 32;
export const MUSIC_VIDEO_BLENDER_OPTION_TEXT_MAX = 2000;
export const MUSIC_VIDEO_BLENDER_MAX_HANDLE_SEC = 4;
// A render's `warnings`: a degraded result the render still wrote. Each one keeps the render from being current.
export const MUSIC_VIDEO_BLENDER_SHADOW_POOL_WARNING = 'shadow-pool-overflow';

export const MUSIC_VIDEO_BLENDER_SETTING_LIMITS = Object.freeze({
  width: { min: 320, max: 7680 },
  height: { min: 180, max: 4320 },
  fps: { min: 12, max: 60 },
  previewScale: { min: 0.25, max: 1 },
  previewSamples: { min: 1, max: 1024 },
  finalSamples: { min: 1, max: 4096 },
  concurrency: { min: 1, max: 4 },
});

export const MUSIC_VIDEO_BLENDER_DEFAULT_SETTINGS = Object.freeze({
  engine: 'BLENDER_EEVEE_NEXT',
  width: 1920,
  height: 1080,
  fps: 24,
  previewScale: 0.5,
  previewSamples: 16,
  finalSamples: 64,
  concurrency: 2,
  saveBlend: false,
});

const inRange = (value, { min, max }, integer) => Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));

/**
 * The stored settings with every missing or out-of-range field replaced by its
 * default, so a hand-edited or older record can never reach Blender with a
 * size or rate the routes would have refused.
 */
function normalizeBlenderSettings(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const limits = MUSIC_VIDEO_BLENDER_SETTING_LIMITS;
  const defaults = MUSIC_VIDEO_BLENDER_DEFAULT_SETTINGS;
  const even = (key) => (inRange(raw[key], limits[key], true) && raw[key] % 2 === 0 ? raw[key] : defaults[key]);
  const whole = (key) => (inRange(raw[key], limits[key], true) ? raw[key] : defaults[key]);
  return {
    engine: MUSIC_VIDEO_BLENDER_ENGINES.includes(raw.engine) ? raw.engine : defaults.engine,
    width: even('width'),
    height: even('height'),
    fps: whole('fps'),
    previewScale: inRange(raw.previewScale, limits.previewScale) ? raw.previewScale : defaults.previewScale,
    previewSamples: whole('previewSamples'),
    finalSamples: whole('finalSamples'),
    concurrency: whole('concurrency'),
    saveBlend: raw.saveBlend === true,
    options: storedOptionValues(raw.options),
  };
}

const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

const isOptionScalar = (value) => typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  || (typeof value === 'string' && value.length <= MUSIC_VIDEO_BLENDER_OPTION_TEXT_MAX);

// The saved option values as stored: well-formed keys holding one scalar each.
// Whether a value suits its option is decided against the film's declaration.
function storedOptionValues(input) {
  return Object.fromEntries(Object.entries(plainObject(input))
    .filter(([key, value]) => MUSIC_VIDEO_BLENDER_OPTION_KEY.test(key) && isOptionScalar(value))
    .slice(0, MUSIC_VIDEO_BLENDER_MAX_OPTIONS));
}

/**
 * Why `value` cannot be the value of the declared `option`, as the end of a
 * sentence ("must be one of ..."), or null when it can.
 */
export function blenderOptionValueProblem(option, value) {
  if (option.type === 'boolean') return typeof value === 'boolean' ? null : 'must be true or false';
  if (option.type === 'choice') {
    const values = (option.choices || []).map((choice) => choice.value);
    return values.includes(value) ? null : `must be one of ${values.join(', ')}`;
  }
  if (option.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a number';
    if (Number.isFinite(option.min) && value < option.min) return `must be at least ${option.min}`;
    if (Number.isFinite(option.max) && value > option.max) return `must be at most ${option.max}`;
    return null;
  }
  if (typeof value !== 'string') return 'must be text';
  return value.length <= MUSIC_VIDEO_BLENDER_OPTION_TEXT_MAX ? null : `must be at most ${MUSIC_VIDEO_BLENDER_OPTION_TEXT_MAX} characters`;
}

/** The saved values a film's `declared` options still accept; every other one is left out. */
export function blenderValidOptionValues(declared, saved) {
  const values = plainObject(saved);
  return Object.fromEntries((Array.isArray(declared) ? declared : [])
    .filter((option) => Object.hasOwn(values, option.key) && blenderOptionValueProblem(option, values[option.key]) === null)
    .map((option) => [option.key, values[option.key]]));
}

/**
 * What a film is built with: every declared option's default, overlaid with
 * the saved value where one is set and still valid. This is `ctx.options`.
 */
export function blenderEffectiveOptions(declared, saved) {
  const valid = blenderValidOptionValues(declared, saved);
  return Object.fromEntries((Array.isArray(declared) ? declared : [])
    .map((option) => [option.key, Object.hasOwn(valid, option.key) ? valid[option.key] : option.default]));
}

const roundSec = (value) => Math.round(value * 1000) / 1000;

/**
 * One stored motion reference as `{ id, filename, inSec, outSec, speed, note }`, or null when it
 * cannot be read (no id or video, an empty or reversed window). Out-of-range speed is clamped.
 */
export function normalizeBlenderMotionReference(input) {
  const raw = plainObject(input);
  const limits = MUSIC_VIDEO_BLENDER_MOTION_REFERENCE_LIMITS;
  if (typeof raw.id !== 'string' || !MUSIC_VIDEO_BLENDER_MOTION_REFERENCE_ID.test(raw.id)) return null;
  if (typeof raw.filename !== 'string' || !raw.filename) return null;
  const inSec = Number.isFinite(raw.inSec) ? raw.inSec : 0;
  if (inSec < 0 || !Number.isFinite(raw.outSec) || raw.outSec <= inSec || raw.outSec > limits.secMax) return null;
  const speed = Number.isFinite(raw.speed) ? Math.min(limits.speed.max, Math.max(limits.speed.min, raw.speed)) : limits.speed.default;
  return {
    id: raw.id, filename: raw.filename, inSec: roundSec(inSec), outSec: roundSec(raw.outSec), speed,
    note: typeof raw.note === 'string' ? raw.note.slice(0, limits.noteMax) : '',
  };
}

/** The stored `{ [shotId]: [reference] }` with every unreadable shot, reference or surplus one left out. */
export function normalizeBlenderMotionReferences(input) {
  const result = {};
  for (const [shotId, list] of Object.entries(plainObject(input))) {
    if (!MUSIC_VIDEO_BLENDER_SHOT_ID.test(shotId) || !Array.isArray(list)) continue;
    const seen = new Set();
    const refs = list.map(normalizeBlenderMotionReference)
      .filter((ref) => ref && !seen.has(ref.id) && seen.add(ref.id))
      .slice(0, MUSIC_VIDEO_BLENDER_MOTION_REFERENCE_LIMITS.perShot);
    if (refs.length) result[shotId] = refs;
  }
  return result;
}

/**
 * Where a reference is read for each tile of a contact sheet: tile `k` of a sheet that starts at
 * absolute frame `firstFrame` and steps `every` frames shows song time `(firstFrame + k * every) / fps`,
 * so the reference tile at the same column shows its own time `inSec + (that - shot.start) * speed`.
 * A tile past the reference's out point (or before its in point) is null: the strip leaves it blank.
 */
export function blenderMotionReferenceTimes({ shot, ref, fps, every, firstFrame, tiles }) {
  return Array.from({ length: tiles }, (_, index) => {
    // A shot boundary off the frame grid rounds its first frame down by under half a frame: that is still its start.
    const raw = (firstFrame + index * every) / fps - shot.start;
    const local = raw < 0 && raw >= -0.5 / fps ? 0 : raw;
    const at = ref.inSec + local * ref.speed;
    return local >= 0 && at < ref.outSec ? roundSec(at) : null;
  });
}

/**
 * A project's install-local `blender` field with every part present:
 * `{ settings, sceneMap, notes, motionReferences, syncedAt, manifestHash, final }`. `final` is
 * `{ jobId, signature }`: which final render was last joined from the shots,
 * and from which shot renders (so a shot rendered since shows it out of date).
 */
export function normalizeBlenderRecord(value) {
  const raw = plainObject(value);
  const final = plainObject(raw.final);
  return {
    ...(raw.importedCodeInert === true ? { importedCodeInert: true } : {}),
    settings: normalizeBlenderSettings(raw.settings),
    sceneMap: plainObject(raw.sceneMap),
    notes: plainObject(raw.notes),
    motionReferences: normalizeBlenderMotionReferences(raw.motionReferences),
    syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : null,
    manifestHash: typeof raw.manifestHash === 'string' ? raw.manifestHash : null,
    final: typeof final.jobId === 'string' && typeof final.signature === 'string' ? { jobId: final.jobId, signature: final.signature } : null,
  };
}

// Half-up, then down to an even pixel count: the driver applies the same rule.
const evenPixels = (value) => {
  const rounded = Math.floor(value + 0.5);
  return Math.max(2, rounded - (rounded % 2));
};

/** Normalized `{ every, columns, range }` contact-sheet options. */
export function normalizeBlenderSheetOptions(sheet) {
  const raw = plainObject(sheet);
  const { every, columns } = MUSIC_VIDEO_BLENDER_SHEET_LIMITS;
  const range = Array.isArray(raw.range) && raw.range.length === 2
    && Number.isFinite(raw.range[0]) && Number.isFinite(raw.range[1]) && raw.range[0] <= raw.range[1]
    ? [raw.range[0], raw.range[1]] : null;
  return {
    every: inRange(raw.every, every, true) ? raw.every : every.default,
    columns: inRange(raw.columns, columns, true) ? raw.columns : columns.default,
    range,
  };
}

/**
 * What one quality renders at: preview and contact-sheet frames are scaled
 * and use the preview samples; finals and stills are full size with the final samples.
 */
export function blenderRenderFrame(settings, quality) {
  const previewLike = quality === 'preview' || quality === 'sheet';
  const scale = previewLike ? settings.previewScale : 1;
  return {
    scale,
    width: evenPixels(settings.width * scale),
    height: evenPixels(settings.height * scale),
    samples: previewLike ? settings.previewSamples : settings.finalSamples,
  };
}

/** A shot's absolute song frames `[startFrame, endFrame)` on `fps`. */
export function blenderShotFrameRange(shot, fps) {
  const startFrame = Math.round(shot.start * fps);
  const endFrame = Math.round(shot.end * fps);
  return { startFrame, endFrame, frameCount: Math.max(0, endFrame - startFrame) };
}

/** Normalized `{ in, out }` handle seconds declared on a shot (defaulting missing sides to 0). */
export function normalizeBlenderHandles(handles) {
  return {
    in: Math.max(0, Number(handles?.in) || 0),
    out: Math.max(0, Number(handles?.out) || 0),
  };
}

/**
 * A shot's handle frame ranges on `fps`:
 * - `in`: `[startFrame - inFrames, startFrame)` before the shot starts
 * - `out`: `[endFrame, endFrame + outFrames)` after the shot ends
 */
export function blenderShotHandleRanges(shot, fps) {
  const { startFrame, endFrame } = blenderShotFrameRange(shot, fps);
  const handles = normalizeBlenderHandles(shot?.handles);
  const inFrames = Math.round(handles.in * fps);
  const outFrames = Math.round(handles.out * fps);
  return {
    in: { startFrame: startFrame - inFrames, endFrame: startFrame, frameCount: inFrames },
    out: { startFrame: endFrame, endFrame: endFrame + outFrames, frameCount: outFrames },
  };
}

/** `'text'` (editable through the API), `'binary'` (listed only), or null for a path src/ may not hold. */
export function blenderSourceFileKind(path) {
  if (typeof path !== 'string' || !MUSIC_VIDEO_BLENDER_SOURCE_PATH.test(path)) return null;
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (!path.includes('.') || !MUSIC_VIDEO_BLENDER_SOURCE_EXTENSIONS.includes(extension)) return null;
  return MUSIC_VIDEO_BLENDER_TEXT_EXTENSIONS.includes(extension) ? 'text' : 'binary';
}

/**
 * Whether every shot in `progress` (`{ total, finalReady }`, computed at read
 * time by the server) has a complete, current final render: the Shots step.
 */
export const blenderShotsReady = (progress) => Boolean(progress && progress.total > 0 && progress.finalReady === progress.total);

/**
 * How far a film's final shots are: `{ total, finalReady, ready }`, from its
 * manifest shots and their renders (`{ [shotId]: { final? } }`). The server
 * attaches it to project reads as `blenderShots`; the open project's page
 * recomputes it from the film state as renders land.
 */
export function summarizeBlenderShots(shots, renders) {
  const list = Array.isArray(shots) ? shots : [];
  const progress = {
    total: list.length,
    finalReady: list.filter((shot) => renders?.[shot.id]?.final?.complete && !renders[shot.id].final.stale).length,
  };
  return { ...progress, ready: blenderShotsReady(progress) };
}

/**
 * The video a cut or player can show for a shot render: the render when it is
 * complete, else its last finished video (`lastFinished`) as an out-of-date
 * one, else null. The render's own `complete` stays false.
 */
export function blenderPlayableRender(render) {
  if (render?.complete) return render;
  return render?.lastFinished ? { ...render, ...render.lastFinished, stale: true } : null;
}

/**
 * Whether a render request takes a shot whose render at that quality is
 * `render` (undefined when it was never rendered). A render that is complete
 * and current is left alone unless `force`. `onlyStale` takes a shot whose
 * video in a cut is out of date, also when its re-render failed or was
 * canceled, and an unfinished render whose source changed since. A shot never
 * rendered is left out.
 */
export function blenderRenderWanted(render, { force = false, onlyStale = false } = {}) {
  if (onlyStale) return (blenderPlayableRender(render) || render)?.stale === true;
  return force || !(render?.complete && !render.stale);
}
