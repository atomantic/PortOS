/**
 * Look development (#25119): turn a reference frame into an editable lighting and color plan for one
 * shot or the whole film.
 *
 * Pure and stateless. The service measures palettes and, only when asked, runs a vision model; this
 * module turns those observations into a breakdown, three separate destinations (capture or generation
 * guidance, an optional relight description, local Film Look changes) and the limits of what a grade
 * can do. Model output is data: a suggestion survives only when it names an element the source take
 * shows, and the reference's subjects, props and framing stay out of the guidance unless the caller
 * asks for them. Without a source nothing is said about a take: the plan becomes a capture brief.
 */

import { FILM_LOOK_CONTROLS, normalizeFilmLook } from '../filmLook.js';

export const LOOK_PLAN_VERSION = 1;
export const LOOK_TEXT_MAX = 300;
export const LOOK_LIST_MAX = 12;

/** The breakdown, in display order. `measured` axes come from the palette; the rest are observed or typed. */
export const LOOK_AXES = Object.freeze([
  { id: 'lightDirection', label: 'Light direction', question: 'Where does the key light come from?' },
  { id: 'lightSoftness', label: 'Light softness', question: 'Is the key hard (crisp shadow edges) or soft (wrapping)?' },
  { id: 'shadowColor', label: 'Shadow color', measured: true },
  { id: 'highlightColor', label: 'Highlight color', measured: true },
  { id: 'palette', label: 'Palette', measured: true },
  { id: 'contrast', label: 'Contrast', measured: true },
  { id: 'highlightResponse', label: 'Highlight response', question: 'Do highlights clip, roll off gently or bloom?' },
  { id: 'shadowResponse', label: 'Shadow response', question: 'Are the shadows crushed, open or lifted?' },
  { id: 'exposurePriority', label: 'Exposure priority', question: 'What is exposure protecting: highlights, skin or shadow detail?' },
  { id: 'opticalTexture', label: 'Optical texture', question: 'What grain, diffusion or halation does the frame show?' },
  { id: 'atmosphere', label: 'Atmosphere', question: 'Is there haze, fog, smoke or a clean air path?' },
]);
export const LOOK_OBSERVED_AXES = Object.freeze(LOOK_AXES.filter((axis) => !axis.measured).map((axis) => axis.id));

/** The grade's texture controls this plan may propose; each lands in Film Look only, never in capture too. */
export const LOOK_TEXTURE_CONTROLS = Object.freeze(['grain', 'diffusion', 'halation']);

const CONTROL_BY_ID = new Map(FILM_LOOK_CONTROLS.map((control) => [control.id, control]));
const HEX = /^#[0-9a-f]{6}$/i;
const MIN_STEP = 0.05;
const PRACTICAL = /\b(lamps?|bulbs?|candles?|neon|practicals?|sconces?|fixtures?|screens?|monitors?|signs?|lanterns?|fire(?:place)?|string lights)\b/i;
const OPENING = /\b(windows?|doors?|doorways?|skylights?|blinds|curtains?)\b/i;
const ATMOSPHERE = /\b(haze|hazy|fog|foggy|mist|misty|smoke|smoky|steam|dust|rain)\b/i;

const round = (value, places = 3) => Number(value.toFixed(places));
const clamp = (value, min = -1, max = 1) => Math.min(max, Math.max(min, value));
const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, LOOK_TEXT_MAX) : '');
const textList = (value) => (Array.isArray(value)
  ? [...new Set(value.map(text).filter(Boolean))].slice(0, LOOK_LIST_MAX)
  : []);
const unit = (value) => (Number.isFinite(value) ? round(clamp(value, 0, 1), 2) : null);

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Weighted statistics of a measured palette (`[{ hex, share }]`), or null when nothing was measured. */
export function paletteStats(palette) {
  const bands = (Array.isArray(palette) ? palette : [])
    .filter((band) => HEX.test(band?.hex) && Number.isFinite(band?.share) && band.share > 0)
    .map((band) => ({ hex: band.hex.toLowerCase(), share: band.share, rgb: hexRgb(band.hex) }));
  if (!bands.length) return null;
  const total = bands.reduce((sum, band) => sum + band.share, 0);
  const mean = (fn) => bands.reduce((sum, band) => sum + fn(band.rgb) * band.share, 0) / total;
  const ranked = [...bands].sort((a, b) => luma(a.rgb) - luma(b.rgb));
  // Ignore slivers so one specular or one black pixel does not set the tones.
  const solid = ranked.filter((band) => band.share / total >= 0.03);
  const ends = solid.length ? solid : ranked;
  const dark = ends[0];
  const bright = ends[ends.length - 1];
  return {
    luma: round(mean(luma)),
    warmth: round(mean(([r, , b]) => r - b)),
    tint: round(mean(([r, g, b]) => g - (r + b) / 2)),
    saturation: round(mean((rgb) => Math.max(...rgb) - Math.min(...rgb))),
    contrast: round(luma(bright.rgb) - luma(dark.rgb)),
    shadowHex: dark.hex,
    highlightHex: bright.hex,
    // Near-gray ends carry no tone worth matching.
    tonedEnds: Math.max(...dark.rgb) - Math.min(...dark.rgb) > 0.06 || Math.max(...bright.rgb) - Math.min(...bright.rgb) > 0.06,
  };
}

const contrastWord = (value) => (value > 0.6 ? 'high' : value > 0.35 ? 'medium' : 'low');
const warmthWord = (value) => (value > 0.05 ? 'warm' : value < -0.05 ? 'cool' : 'neutral');
const paletteText = (palette) => palette.slice(0, 5).map((band) => `${band.hex} ${Math.round(band.share * 100)}%`).join(', ');

/** One side's observation (reference or source), sanitized: vision output and typed notes are data. */
function sanitizeObservation(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const axes = raw.axes && typeof raw.axes === 'object' ? raw.axes : {};
  return {
    axes: Object.fromEntries(LOOK_OBSERVED_AXES.map((id) => [id, text(axes[id])]).filter(([, value]) => value)),
    timeOfDay: text(raw.timeOfDay),
    elements: textList(raw.elements),
    scenery: textList(raw.scenery),
    subjects: textList(raw.subjects),
    props: textList(raw.props),
    framing: text(raw.framing),
  };
}

const mentions = (haystack, needle) => haystack.toLowerCase().includes(needle.toLowerCase());
const elementIn = (elements, element) => elements.find((present) => mentions(present, element) || mentions(element, present)) || null;

// The reference's identity stays out of the plan: a subject or prop named inside an observed axis is replaced.
function scrubIdentity(value, { subjects, props }) {
  let out = value;
  for (const [terms, stand] of [[subjects, 'the subject'], [props, 'the set']]) {
    for (const term of terms) {
      if (term.length < 3) continue;
      out = out.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), stand);
    }
  }
  return out;
}

function axisValue(id, manual, vision, identity) {
  if (manual?.[id]) return { value: scrubIdentity(manual[id], identity), basis: 'manual' };
  if (vision?.axes[id]) return { value: scrubIdentity(vision.axes[id], identity), basis: 'inferred' };
  return null;
}

function buildBreakdown({ reference, source, refStats, srcStats, manual, vision, identity }) {
  const hasSource = Boolean(source);
  return LOOK_AXES.map((axis) => {
    const row = { id: axis.id, label: axis.label, reference: null, source: null, basis: 'unanswered', evidence: '' };
    if (axis.measured) {
      const measure = (stats, palette) => {
        if (!stats) return null;
        if (axis.id === 'palette') return `${warmthWord(stats.warmth)}: ${paletteText(palette)}`;
        if (axis.id === 'shadowColor') return stats.shadowHex;
        if (axis.id === 'highlightColor') return stats.highlightHex;
        return `${contrastWord(stats.contrast)} (${stats.contrast})`;
      };
      row.reference = measure(refStats, reference.palette);
      row.source = hasSource ? measure(srcStats, source.palette) : null;
      if (row.reference) {
        row.basis = 'measured';
        row.evidence = hasSource && !srcStats ? 'Measured from the reference; the take could not be measured.' : 'Measured from the downsampled frame palette.';
      } else {
        row.question = 'The reference could not be measured; check that ffmpeg is installed and the file is a readable image or video.';
      }
      return row;
    }
    const ref = axisValue(axis.id, manual.reference, vision?.reference, identity);
    const src = hasSource ? axisValue(axis.id, manual.source, vision?.source, identity) : null;
    row.reference = ref?.value || null;
    row.source = src?.value || null;
    if (ref) {
      row.basis = ref.basis;
      row.evidence = ref.basis === 'manual' ? 'Typed in the plan notes.' : 'Inferred by the vision model from the reference; not measured.';
    } else {
      row.question = axis.question;
    }
    return row;
  });
}

const baseLook = (input) => normalizeFilmLook(input && typeof input === 'object' ? input : {});

function proposeChanges({ refStats, srcStats, hasSource, texture, base }) {
  const proposed = [];
  const add = (id, after, group, evidence, kind = 'grade') => {
    const control = CONTROL_BY_ID.get(id);
    if (!control) return;
    const value = control.type === 'color' ? after : round(clamp(after, control.min, control.max), 2);
    const before = base[id];
    if (control.type !== 'color' && Math.abs(value - before) < MIN_STEP) return;
    if (control.type === 'color' && value === before) return;
    proposed.push({ id, label: control.label, group, kind, before, after: value, evidence });
  };
  if (refStats) {
    if (hasSource && srcStats) {
      const delta = (key) => refStats[key] - srcStats[key];
      add('warmth', base.warmth + delta('warmth') * 2, 'palette', `Reference reads ${warmthWord(refStats.warmth)} (${refStats.warmth}); the take reads ${warmthWord(srcStats.warmth)} (${srcStats.warmth}).`, 'light');
      add('tint', base.tint + delta('tint') * 2, 'palette', `Green–magenta balance: reference ${refStats.tint}, take ${srcStats.tint}.`);
      add('saturation', base.saturation + delta('saturation') * 2.5, 'palette', `Chroma: reference ${refStats.saturation}, take ${srcStats.saturation}.`);
      add('contrast', base.contrast + delta('contrast') * 1.5, 'tone', `Tonal spread: reference ${refStats.contrast}, take ${srcStats.contrast}.`);
      add('exposure', base.exposure + delta('luma') * 2, 'tone', `Mean brightness: reference ${refStats.luma}, take ${srcStats.luma}.`, 'light');
    } else if (!hasSource) {
      // No take to compare: only the reference's own color lean, relative to a neutral grade.
      add('warmth', refStats.warmth * 2, 'palette', `Reference reads ${warmthWord(refStats.warmth)} (${refStats.warmth}); no take was measured.`, 'light');
      add('tint', refStats.tint * 2, 'palette', `Reference green–magenta balance ${refStats.tint}; no take was measured.`);
    }
    if (refStats.tonedEnds) {
      add('splitTone', Math.max(base.splitTone, 0.3), 'palette', `Measured shadow ${refStats.shadowHex} and highlight ${refStats.highlightHex}.`);
      add('shadowColor', refStats.shadowHex, 'palette', `Darkest measured band of the reference: ${refStats.shadowHex}.`);
      add('highlightColor', refStats.highlightHex, 'palette', `Brightest measured band of the reference: ${refStats.highlightHex}.`);
    }
  }
  for (const id of LOOK_TEXTURE_CONTROLS) {
    if (texture[id] == null) continue;
    add(id, texture[id], 'texture', texture.basis === 'manual' ? 'Typed in the plan notes.' : 'Inferred by the vision model from the reference.');
  }
  return proposed;
}

function anchoredSuggestions({ sourceElements, refStats, srcStats, vision, hasSource }) {
  if (!hasSource) return { kept: [], dropped: [] };
  const kept = [];
  const dropped = [];
  for (const raw of Array.isArray(vision?.suggestions) ? vision.suggestions.slice(0, LOOK_LIST_MAX) : []) {
    const element = text(raw?.element);
    const change = text(raw?.change);
    if (!element || !change) continue;
    const present = elementIn(sourceElements, element);
    if (raw.kind === 'scenery' || !present) dropped.push({ element, change });
    else kept.push({ element: present, change, kind: raw.kind === 'grade' ? 'grade' : 'light', basis: 'inferred' });
  }
  if (refStats && srcStats) {
    const cooler = refStats.warmth < srcStats.warmth - 0.05;
    const warmer = refStats.warmth > srcStats.warmth + 0.05;
    for (const element of sourceElements) {
      if (kept.some((s) => s.element === element)) continue;
      if (PRACTICAL.test(element) && (cooler || warmer)) {
        kept.push({ element, kind: 'light', basis: 'measured', change: cooler
          ? 'Dim it or hold it as a small warm accent so it stops setting the overall color.'
          : 'Let it carry more of the exposure; its warm color now matches the reference.' });
      } else if (OPENING.test(element) && (cooler || warmer)) {
        kept.push({ element, kind: 'light', basis: 'measured', change: cooler
          ? 'Let the daylight through it become the key: brighter and cooler than the practicals.'
          : 'Hold the daylight through it down so the warm interior light leads.' });
      }
    }
  }
  return { kept, dropped };
}

/**
 * The plan. `reference` / `source` are `{ kind, label, palette }` (palette as measured, possibly empty);
 * `source` null is the no-footage planning path. `vision` is the parsed model answer or null; `manual`
 * holds typed axis notes `{ reference: {axisId: text}, source: {...}, sourceElements: [], texture: {} }`.
 * `current` is `{ filmLook, shotLook, inheritedLook }`, `scope` `{ kind: 'film'|'shot', sceneId, label }`.
 */
export function buildLookPlan({
  mode = 'manual', reference, source = null, vision = null, manual = {}, current = {}, scope = { kind: 'film' },
  locked = [], overriddenShots = [], carry = {}, inputs = null,
} = {}) {
  const hasSource = Boolean(source);
  const safeVision = vision && typeof vision === 'object' ? {
    reference: sanitizeObservation(vision.reference),
    // Without a source there is no take to observe, whatever the model said about one.
    source: hasSource ? sanitizeObservation(vision.source) : null,
    suggestions: hasSource ? vision.suggestions : [],
    texture: vision.texture,
  } : null;
  const typed = {
    reference: sanitizeObservation({ axes: manual?.reference }).axes,
    source: hasSource ? sanitizeObservation({ axes: manual?.source }).axes : {},
  };
  const identity = {
    subjects: carry.subjects ? [] : textList([...(safeVision?.reference.subjects || []), ...(Array.isArray(manual?.referenceSubjects) ? manual.referenceSubjects : [])]),
    props: carry.props ? [] : textList(safeVision?.reference.props || []),
  };
  const refStats = paletteStats(reference?.palette);
  const srcStats = hasSource ? paletteStats(source.palette) : null;
  const sourceElements = hasSource ? textList([...(manual?.sourceElements || []), ...(safeVision?.source?.elements || [])]) : [];
  const scopeLabel = scope.kind === 'shot' && scope.sceneId ? `shot ${scope.label || scope.sceneId}` : 'the whole film';

  const breakdown = buildBreakdown({
    reference: { palette: Array.isArray(reference?.palette) ? reference.palette : [] },
    source: hasSource ? { palette: Array.isArray(source.palette) ? source.palette : [] } : null,
    refStats, srcStats, manual: typed, vision: safeVision, identity,
  });
  const axis = (id) => breakdown.find((row) => row.id === id);

  // Texture: typed values win over the model's estimate.
  const manualTexture = manual?.texture && typeof manual.texture === 'object' ? manual.texture : {};
  const visionTexture = safeVision?.texture && typeof safeVision.texture === 'object' ? safeVision.texture : {};
  const texture = { basis: Object.keys(manualTexture).length ? 'manual' : 'inferred' };
  for (const id of LOOK_TEXTURE_CONTROLS) texture[id] = unit(manualTexture[id]) ?? unit(visionTexture[id]);

  const base = baseLook(scope.kind === 'shot' ? (current.shotLook ?? current.filmLook) : current.filmLook);
  const inherited = current.inheritedLook ? baseLook(current.inheritedLook) : null;
  const lockedIds = new Set(Array.isArray(locked) ? locked : []);
  const refTime = safeVision?.reference.timeOfDay || '';
  const srcTime = safeVision?.source?.timeOfDay || '';
  const timeShift = hasSource && refTime && srcTime && refTime.toLowerCase() !== srcTime.toLowerCase() ? `${srcTime} to ${refTime}` : '';

  const changes = [];
  const held = [];
  for (const change of proposeChanges({ refStats, srcStats, hasSource, texture, base })) {
    if (lockedIds.has(change.id)) held.push({ id: change.id, label: change.label, reason: 'Locked; left as it is.' });
    else if (change.group === 'texture' && inherited && inherited[change.id] > 0) {
      held.push({ id: change.id, label: change.label, reason: 'Universe finishing already adds this; not applied twice.' });
    } else if (change.kind === 'light' && timeShift && scope.kind !== 'shot') {
      held.push({ id: change.id, label: change.label, reason: `A ${timeShift} lighting change belongs to one shot; pick a shot to apply it.` });
    } else changes.push(change);
  }

  const limitations = [];
  const unsupported = [];
  const { kept: suggestions, dropped } = anchoredSuggestions({ sourceElements, refStats, srcStats, vision: safeVision, hasSource });
  for (const { element, change } of dropped) {
    limitations.push(`Not in the take: ${element}. "${scrubIdentity(change, identity)}" was left out; this plan adds no props or set dressing.`);
  }
  const missingScenery = hasSource ? (safeVision?.reference.scenery || []).filter((item) => !elementIn(sourceElements, item)) : [];
  if (missingScenery.length) {
    const list = missingScenery.map((item) => scrubIdentity(item, identity)).join(', ');
    limitations.push(`The reference's look leans on ${list}, which this take does not show. Matching that needs a different set or location; the grade matches the light and color only.`);
    unsupported.push({ id: 'set-dressing', label: 'Set dressing', reason: `A grade cannot add ${list}.` });
  }
  const refDir = axis('lightDirection').reference;
  const srcDir = axis('lightDirection').source;
  const relightNeeded = hasSource && ((refDir && srcDir && refDir.toLowerCase() !== srcDir.toLowerCase()) || timeShift || suggestions.some((s) => s.kind === 'light'));
  if (relightNeeded) {
    unsupported.push({ id: 'light-direction', label: 'Moving light', reason: 'Film Look grades the existing picture; it cannot move, add or remove light. Use the relight description or a reshoot.' });
  }
  if (timeShift) {
    unsupported.push({ id: 'time-of-day', label: 'Time of day', reason: `${timeShift} changes where the light comes from; the grade only shifts color and exposure, and only for ${scopeLabel}.` });
  }
  const refAtmosphere = axis('atmosphere').reference || '';
  const srcAtmosphere = axis('atmosphere').source || '';
  if (ATMOSPHERE.test(refAtmosphere) && !ATMOSPHERE.test(srcAtmosphere)) {
    unsupported.push({ id: 'atmosphere', label: 'Atmosphere', reason: 'Film Look has no haze or fog control; Diffusion and Bloom only soften highlights. Add atmosphere on set or in the relight.' });
  }
  if (scope.kind !== 'shot') {
    const kept = (Array.isArray(overriddenShots) ? overriddenShots : []).map(text).filter(Boolean).slice(0, LOOK_LIST_MAX);
    if (kept.length) limitations.push(`Shots ${kept.join(', ')} keep their own look override; a film-wide change does not reach them.`);
  }

  // Capture or generation guidance: the reference's light and color, never its identity or framing.
  const capture = [];
  const lightParts = [refDir && `from ${refDir.replace(/^from\s+/i, '')}`, axis('lightSoftness').reference].filter(Boolean);
  if (lightParts.length) capture.push(`Key light ${lightParts.join(', ')}.`);
  for (const s of suggestions) capture.push(`${s.element}: ${s.change}`);
  if (axis('exposurePriority').reference) capture.push(`Expose for ${axis('exposurePriority').reference.replace(/^expose for\s+/i, '')}.`);
  if (axis('highlightResponse').reference) capture.push(`Highlights: ${axis('highlightResponse').reference}.`);
  if (axis('shadowResponse').reference) capture.push(`Shadows: ${axis('shadowResponse').reference}.`);
  if (refAtmosphere) capture.push(`Atmosphere: ${refAtmosphere}.`);
  if (refStats) capture.push(`Color: keep shadows near ${refStats.shadowHex} and highlights near ${refStats.highlightHex} (measured from the reference).`);
  const textureInGrade = changes.some((c) => c.group === 'texture') || LOOK_TEXTURE_CONTROLS.some((id) => base[id] > 0 || (inherited && inherited[id] > 0));
  if (textureInGrade) capture.push('Capture clean: no baked grain, diffusion filter or halation. Film Look adds texture once, in finishing.');
  if (carry.framing && safeVision?.reference.framing) capture.push(`Framing (requested): ${safeVision.reference.framing}.`);
  if (carry.props && safeVision?.reference.props.length) capture.push(`Props (requested): ${safeVision.reference.props.join(', ')}.`);
  if (carry.subjects && safeVision?.reference.subjects.length) capture.push(`Subjects (requested): ${safeVision.reference.subjects.join(', ')}.`);
  const generation = [
    lightParts.length ? `key light ${lightParts.join(', ')}` : '',
    refStats ? `${warmthWord(refStats.warmth)} palette, ${contrastWord(refStats.contrast)} contrast` : '',
    axis('highlightResponse').reference, axis('shadowResponse').reference, refAtmosphere,
    textureInGrade ? 'clean ungraded image without baked grain or diffusion' : '',
  ].filter(Boolean).join('; ');

  const relight = relightNeeded ? {
    scope: scope.kind === 'shot' ? 'shot' : 'film',
    sceneId: scope.kind === 'shot' ? scope.sceneId || null : null,
    text: [
      `Relight ${scopeLabel} only.`,
      refDir ? `Bring the key ${refDir.replace(/^from\s+/i, 'from ')}${srcDir ? ` (now ${srcDir})` : ''}.` : '',
      axis('lightSoftness').reference ? `Make it ${axis('lightSoftness').reference}.` : '',
      timeShift ? `Time of day: ${timeShift}.` : '',
      ...suggestions.filter((s) => s.kind === 'light').map((s) => `${s.element}: ${s.change}`),
      'Keep the set, the cast and the framing as shot.',
    ].filter(Boolean).join(' '),
  } : null;

  const questions = breakdown.filter((row) => row.basis === 'unanswered' && row.question).map((row) => `${row.label}: ${row.question}`);
  const captureBrief = hasSource ? null : [
    { id: 'exposure', label: 'Exposure', check: `Expose for ${axis('exposurePriority').reference?.replace(/^expose for\s+/i, '') || 'the brightest surface that matters'}; keep detail in windows, skies and skin.` },
    { id: 'light', label: 'Light', check: refDir ? `Place the key ${refDir.replace(/^from\s+/i, 'from ')}${axis('lightSoftness').reference ? `, ${axis('lightSoftness').reference}` : ''}.` : 'Decide where the key comes from before rolling.' },
    { id: 'composition', label: 'Composition', check: 'Frame for this story\'s subject and blocking. The reference sets light and color, not framing.' },
    { id: 'subject', label: 'Subject visibility', check: 'Keep the subject\'s face and eyes readable in the key; use negative fill rather than losing them in shadow.' },
    { id: 'texture', label: 'Texture', check: 'Shoot clean. Grain, diffusion and halation are added once in Film Look.' },
  ];

  return {
    version: LOOK_PLAN_VERSION,
    mode,
    scope: { kind: scope.kind === 'shot' ? 'shot' : 'film', sceneId: scope.kind === 'shot' ? scope.sceneId || null : null, label: scopeLabel },
    reference: { kind: reference?.kind || 'manual', label: text(reference?.label) || 'Reference', palette: Array.isArray(reference?.palette) ? reference.palette : [], measured: Boolean(refStats) },
    source: hasSource ? { kind: source.kind || 'manual', label: text(source.label) || 'Take', palette: Array.isArray(source.palette) ? source.palette : [], measured: Boolean(srcStats), elements: sourceElements } : null,
    breakdown,
    suggestions,
    guidance: { capture, generation },
    relight,
    filmLook: { base, changes, held },
    unsupported,
    limitations,
    questions,
    captureBrief,
    inputs: inputs || { local: ['palette measurement'], external: [], cost: 'none' },
  };
}

/**
 * The look an adoption saves: `base` with only the chosen changes (`[{ id, after }]`) applied. Every
 * other control, including ones the plan never mentioned, keeps its value.
 */
export function applyLookChanges(base, changes) {
  const next = baseLook(base);
  for (const change of Array.isArray(changes) ? changes : []) {
    if (CONTROL_BY_ID.has(change?.id) && change.after !== undefined) next[change.id] = change.after;
  }
  return normalizeFilmLook({ ...next, preset: 'custom' });
}
