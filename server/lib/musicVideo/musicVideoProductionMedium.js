/**
 * Music Video production medium (#14244): an optional per-project handmade
 * surface the compositor owns, not the image/video model.
 *
 * The optional project `productionMedium` (`stepped`, `beat-graphic`): `normalizeProductionMedium`,
 * `productionMediumAddition(project)` (the shot-card prompt chip), `rendersIntercut(project)`,
 * `usesLoudTierEverywhere`, and `steppedHoldPlan(sections, …)` (the frame spans a stepped render
 * holds, performance shots exempt). Browser-safe.
 *
 *   - `stepped`: no smooth motion, blur, gloss or generated lettering in the
 *     prompt, and the final render holds every other frame (24 fps out).
 *   - `beat-graphic`: lettering, labels and UI are compositor-only, and every
 *     section cuts on the intercut loud tier (two beats). No frame retiming.
 *
 * Neither replaces a character style. Pure and browser-safe: the shot card
 * lists the prompt addition as a chip, the render applies the hold.
 */

export const PRODUCTION_MEDIUMS = Object.freeze(['stepped', 'beat-graphic']);

/** The settings select's `{ id, label, help }` choices, in order; `id: null` clears the medium. */
export const PRODUCTION_MEDIUM_OPTIONS = Object.freeze([
  { id: null, label: 'None', help: 'No handmade surface: the render is as the clips were made.' },
  { id: 'stepped', label: 'Stepped', help: 'Holds frames for a hand-animated, stop-motion feel; lip-sync shots keep their own frames.' },
  { id: 'beat-graphic', label: 'Beat graphic', help: 'Lettering and interface elements are added in the compositor, and every section cuts on the two-beat loud tier.' },
]);

/** The stored medium, or null (today's behavior) for anything unrecognized. */
export const normalizeProductionMedium = (value) => (PRODUCTION_MEDIUMS.includes(value) ? value : null);

const ADDITIONS = Object.freeze({
  stepped: 'Handmade stepped look: no smooth in-between motion, no motion blur, no gloss or glassy sheen, and no generated lettering, captions or signage.',
  'beat-graphic': 'Lettering, labels and interface elements are added later in the compositor: draw no text, captions, logos, signage or UI in the image.',
});

/** The `{ id, label, text }` prompt addition for a project's medium, or null. */
export function productionMediumAddition(project) {
  const medium = normalizeProductionMedium(project?.productionMedium);
  return medium ? { id: 'production-medium', label: 'Production medium', text: ADDITIONS[medium] } : null;
}

/** Whether the project cuts every section on the loud (two beat) intercut tier. */
export const usesLoudTierEverywhere = (project) => normalizeProductionMedium(project?.productionMedium) === 'beat-graphic';

/**
 * Whether the render re-cuts on the song's energy: an intercut project, or a
 * beat-graphic project unless the director chose scene-by-scene cutting.
 */
export const rendersIntercut = (project) => project?.composition?.cutting === 'intercut'
  || (usesLoudTierEverywhere(project) && project?.composition?.cutting !== 'scene');

/**
 * The frame spans a stepped render holds, on the frame grid. `sections` are
 * the render's `{ sceneId, startSec, endSec }` spans on song time; a shot in
 * `performanceSceneIds` keeps its captured frames (lip-sync lives at its own
 * song time). `leadSec` is the cold open ahead of the song in the file.
 *
 * A negative `leadSec` is a file that starts that far into the song (a draft
 * excerpt): frames keep the song's pairing, so a first frame that pairs with
 * one before the file is left unheld.
 *
 * Returns `{ parts, exemptSceneIds }`: `parts` tile `[0, totalFrames)` as
 * `{ startFrame, endFrame, held }`, merged where neighbours agree.
 */
export function steppedHoldPlan(sections, { performanceSceneIds = [], fps = 24, leadSec = 0, totalFrames } = {}) {
  const performance = new Set(performanceSceneIds);
  const exempt = new Set();
  const lead = Math.round(leadSec * fps);
  const spans = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    if (!Number.isFinite(section?.startSec) || !Number.isFinite(section?.endSec)) continue;
    const startFrame = lead + Math.round(section.startSec * fps);
    const endFrame = Math.min(totalFrames ?? Infinity, lead + Math.round(section.endSec * fps));
    if (endFrame <= startFrame) continue;
    const isPerformance = performance.has(section.sceneId);
    if (isPerformance) exempt.add(section.sceneId);
    spans.push({ startFrame, endFrame, held: !isPerformance });
  }
  spans.sort((a, b) => a.startFrame - b.startFrame);
  const merge = (list, startFrame, endFrame, held) => {
    if (endFrame <= startFrame) return;
    const last = list[list.length - 1];
    if (last && last.held === held && last.endFrame === startFrame) last.endFrame = endFrame;
    else list.push({ startFrame, endFrame, held });
  };
  // Tiled on the song's clock from the first span, so a held run that began
  // before the file keeps its true start.
  const song = [];
  let cursor = Math.min(0, spans[0]?.startFrame ?? 0);
  for (const span of spans) {
    const startFrame = Math.max(cursor, span.startFrame);
    merge(song, cursor, startFrame, false);
    merge(song, startFrame, Math.max(startFrame, span.endFrame), span.held);
    cursor = Math.max(cursor, span.endFrame);
  }
  if (Number.isFinite(totalFrames)) merge(song, cursor, totalFrames, false);
  const parts = [];
  for (const { startFrame, endFrame, held } of song) {
    if (startFrame >= 0) { merge(parts, startFrame, endFrame, held); continue; }
    // Held pairs start on even offsets from the run's start.
    const paired = held ? -startFrame % 2 : 0;
    merge(parts, 0, Math.min(paired, endFrame), false);
    merge(parts, paired, endFrame, held);
  }
  return { parts, exemptSceneIds: [...exempt] };
}

/** The hold options for a project on the stepped medium; null for any other. */
export const projectFrameHold = (project) => (project?.productionMedium === 'stepped'
  ? { performanceSceneIds: (project.scenes || []).filter((scene) => scene.shotMode === 'performance').map((scene) => scene.sceneId) }
  : null);

/**
 * The song-time view of the stepped hold, for a preview that plays the shots
 * live. `sections` are the `{ sceneId, startSec, endSec }` song spans; the plan
 * is the one the final render holds. Null unless the project is stepped.
 * `holds(sceneId)`: whether that shot is held. `timeAt(t)`: the song time whose
 * frame the final shows at `t`, a held pair's first frame (`t` itself elsewhere).
 */
export function steppedClock(project, sections, { fps = 24 } = {}) {
  const hold = projectFrameHold(project);
  if (!hold) return null;
  const { parts, exemptSceneIds } = steppedHoldPlan(sections, { ...hold, fps });
  const exempt = new Set(exemptSceneIds);
  const held = new Set((Array.isArray(sections) ? sections : []).filter((section) => !exempt.has(section.sceneId)).map((section) => section.sceneId));
  return {
    holds: (sceneId) => held.has(sceneId),
    timeAt(t) {
      const frame = Math.floor(t * fps + 1e-6);
      const part = parts.find((p) => frame >= p.startFrame && frame < p.endFrame);
      if (!part?.held) return t;
      // The middle of the pair's first frame, so a seek lands inside it.
      return (part.startFrame + 2 * Math.floor((frame - part.startFrame) / 2) + 0.5) / fps;
    },
  };
}
