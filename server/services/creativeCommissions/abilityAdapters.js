/**
 * Creative Commission — ability adapters (#2769).
 *
 * A commission's `targetAbility` picks the kind of thing it makes each fire:
 * `video`, `image`, `music`, `music-video`, or `series`. Historically every
 * commission was a video (the generic "Create a video piece" directive + the
 * video-only generation params), which handed the Creative Director planner the
 * WHOLE tool menu (declare a series, an image, …) and left it to infer intent
 * from free text. Instead, each output type gets an adapter that owns:
 *
 *   - `sanitizeGeneration(raw)` — fill this type's generation defaults and keep
 *     only this type's keys (the store sanitizer calls it). Data-driven from the
 *     validation leaf's GENERATION_KEY_DEFS / ABILITY_GENERATION_SPEC, so the
 *     keys/bounds/defaults live in exactly one place.
 *   - `buildDirective(commission)` — a PRESCRIPTIVE CD directive that tells the
 *     planner exactly what deliverable to produce and which registry tools to use
 *     (an image directive says "produce a still image, don't plan a video"), so
 *     the planner isn't guessing. Replaces the old generic directive.
 *   - `buildProjectParams(commission, ctx)` — the arg map handed to
 *     `createProject`. The CD project always carries video "locked render
 *     settings" (the planner only forces that geometry onto media_enqueueVideoJob
 *     steps), so non-video types pass harmless defaults and let their directive
 *     drive the non-video tools. Shared across every type today; kept as a
 *     per-adapter slot so a type whose geometry genuinely diverges can override.
 *
 * Pure leaf, like directive.js: it imports only the pure directive helpers and
 * the validation spec — no service graph — so it's trivially unit-testable and
 * safe to pull into a mocked suite. It depends on directive.js one-way (directive
 * stays ability-agnostic and never imports back).
 */

import { renderFeedbackDigest, composeDirectiveGoal, clamp, MAX_RUN_PROMPT_LEN } from './directive.js';
import { renderMusicTasteEnginePrompt, renderMusicTasteRecipePrompt } from './musicTasteRecipe.js';
import {
  ABILITY_GENERATION_SPEC, GENERATION_KEY_DEFS, CREATIVE_COMMISSION_ABILITIES,
  COMMISSION_RENDER_BACKEND_AUTO,
  resolvedDefault,
} from '../../lib/creative/creativeCommissionSpec.js';
import { CLOUD_VIDEO_GEN_MODES, VIDEO_GEN_MODE } from '../../lib/generationModes.js';
import { buildVideoPromptGuidance } from './videoPromptGuidance.js';
import { isStr, trimToClause } from '../../lib/textUtils.js';

// The optional per-type engine/model override, universal across abilities. A free
// string, so it's handled separately from the typed/bounded spec keys.
function pickModel(raw) {
  return isStr(raw?.model) && raw.model.trim() ? raw.model.trim() : null;
}

// Coerce one generation value against its GENERATION_KEY_DEFS descriptor, falling
// back to the RESOLVED default when absent/invalid (absent-vs-empty: a wrong-type
// or out-of-range value falls back rather than corrupting the record).
// `resolvedDefault` prefers a descriptor's `legacyAbsent` over its `default` —
// the only key that matters for today (`durationMode`) needs an absent value to
// keep meaning `manual`, the pre-#4494 behavior, even though `default` now seeds
// a brand-new commission with `auto` (see creativeCommissionSpec.js).
function coerceGenerationValue(key, raw) {
  const def = GENERATION_KEY_DEFS[key];
  const v = raw?.[key];
  if (def.type === 'enum') return def.values.includes(v) ? v : resolvedDefault(def);
  // A model id (#3135): trim to a non-empty string, else null. A blank/absent id
  // means "the install's default model", which is a real, meaningful value — not
  // a validation failure — so it normalizes rather than erroring.
  if (def.type === 'id') return isStr(v) && v.trim() ? v.trim().slice(0, def.max) : resolvedDefault(def);
  return Number.isInteger(v) && v >= def.min && v <= def.max ? v : resolvedDefault(def);
}

// A commission's effective duration mode, made explicit: an ABSENT OR INVALID
// durationMode on a real record reads as `legacyAbsent` ('manual' — the
// pre-#4494 behavior every record without the key was already rendering),
// never the fresh-commission `default` ('auto'). Delegates to the same
// coerceGenerationValue() every other key's absent-value resolution goes
// through (rather than a bespoke `??` on the raw value), so a second key that
// ever needs this split gets it for free. Mirrors the client form's own
// record projection (commissionForm.js `generationToForm`) — see
// creativeCommissionSpec.js's GENERATION_KEY_DEFS.durationMode.
function isAutoDuration(generation) {
  return coerceGenerationValue('durationMode', generation) === 'auto';
}

// Fill an ability's generation defaults and keep ONLY that ability's keys (+ the
// universal model). Data-driven from the spec — no per-type hand-written pick
// scaffolding.
function sanitizeGenerationFor(ability, raw) {
  const spec = ABILITY_GENERATION_SPEC[ability];
  const out = { model: pickModel(raw) };
  for (const key of spec.keys) out[key] = coerceGenerationValue(key, raw);
  return out;
}

// The catalog entries a commission builds from, as `name (summary)`.
const seedList = (seeds) => seeds.map((s) => (s.summary ? `${s.name} (${s.summary})` : s.name)).join('; ');

// The prompt a taste run sends to the music engine: what the user asked for, the
// recipe and the ratings, with none of the planner's instructions. The brief is
// what gives way to the length limit, never the recipe or the ratings. The look's
// mood words give way first, so they never cost the user's own words.
function composeMusicEnginePrompt(commission, seeds, recipeText, digest, mood) {
  const brief = commission?.brief || {};
  const words = [
    String(brief.intent || '').trim(),
    brief.genre && `Genre: ${brief.genre}.`,
    brief.category && `Category: ${brief.category}.`,
    brief.styleSpec && `Style: ${brief.styleSpec}.`,
    seeds.length && `Subjects: ${seedList(seeds)}.`,
  ].filter(Boolean).join(' ');
  const tail = [recipeText, digest].filter(Boolean).join('\n\n');
  const room = Math.max(0, MAX_RUN_PROMPT_LEN - tail.length - 2);
  const own = clamp(words, room);
  const moodRoom = room - (own ? own.length + 1 : 0);
  const moodText = mood ? `Mood: ${mood}.` : '';
  // Below this, a cut leaves the label with next to nothing after it.
  const fitted = moodText.length <= moodRoom ? moodText : moodRoom >= 40 ? trimToClause(moodText, moodRoom) : '';
  const head = [own, fitted].filter(Boolean).join(' ');
  return clamp([head, tail].filter(Boolean).join('\n\n'), MAX_RUN_PROMPT_LEN);
}

// Build the common brief lines (intent + genre/category/style) shared by every
// adapter's directive, with a type-specific lead sentence prepended by the
// caller. Returns { lines, digest, constraints } — the adapter assembles the goal
// via composeDirectiveGoal. `styleSource` is the fire-time resolution of the
// commission's universe / mood board (styleSource.js): its text is the art
// direction BASE, so it precedes the user's own style notes, which refine it.
function briefContext(commission, leadSentence, { styleSource, seeds = [] } = {}) {
  const brief = commission?.brief || {};
  const lines = [`${leadSentence} ${String(brief.intent || '').trim()}`.trim()];
  if (brief.genre) lines.push(`Genre: ${brief.genre}.`);
  if (brief.category) lines.push(`Category: ${brief.category}.`);
  if (styleSource?.text) lines.push(styleSource.text);
  if (brief.styleSpec) lines.push(`Style: ${brief.styleSpec}.`);
  if (seeds.length) {
    lines.push(`Build from these catalog entries: ${seedList(seeds)}.`);
  }
  const digest = renderFeedbackDigest(commission?.feedback, commission?.feedbackWindow ?? 5);
  // Preserve the user's structured form choices alongside the prose brief.
  // The planner uses targetAbility to receive a matching tool subset and sees
  // generation as authoritative starting configuration rather than guessing
  // renderer/model controls from the intent text.
  const constraints = {
    targetAbility: commission?.targetAbility,
    generation: sanitizeGenerationFor(
      CREATIVE_COMMISSION_ABILITIES.includes(commission?.targetAbility) ? commission.targetAbility : 'video',
      commission?.generation,
    ),
  };
  // A universe deleted since the commission was configured is dropped from the
  // scope (styleSource.js reports it), so the planner never targets it.
  if (brief.constraints?.universeId && !styleSource?.universeMissing) constraints.universeId = brief.constraints.universeId;
  if (brief.constraints?.seriesId) constraints.seriesId = brief.constraints.seriesId;
  // The RESOLVED board (an explicit pick, or the universe's linked one) — the
  // stored choice may be the follow-the-universe sentinel.
  if (styleSource?.moodBoardId) constraints.moodBoardId = styleSource.moodBoardId;
  return { lines, digest, constraints };
}

// Read a clamped generation value for directive text, using the same coercion the
// sanitizer applies (so the goal never quotes an out-of-range count).
function genValue(commission, key) {
  return coerceGenerationValue(key, commission?.generation);
}

function videoPromptGuidanceFor(commission, {
  defaultVideoModelId, effectiveVideoMode, effectiveVideoModelId,
} = {}) {
  const generation = commission?.generation;
  const isCloudVideo = CLOUD_VIDEO_GEN_MODES.includes(effectiveVideoMode || generation?.videoMode);
  const hasExplicitLocalModel = generation?.videoMode === VIDEO_GEN_MODE.LOCAL && generation?.videoModelId;
  const modelId = isCloudVideo ? undefined : (
    (hasExplicitLocalModel ? generation.videoModelId : undefined)
      || effectiveVideoModelId
      || generation?.videoModelId
      || generation?.model
      || (typeof defaultVideoModelId === 'function' ? defaultVideoModelId() : undefined)
  );
  return buildVideoPromptGuidance(modelId);
}

/**
 * Translate a commission's backend pins (#3135) into the CD project's
 * `renderBackend` field — the durable carrier that gets the pin from the
 * commission record to the enqueue site.
 *
 * Why via the project: the actual `enqueueJob` happens inside the planner's
 * `media_enqueueImageJob`/`media_enqueueVideoJob` tool call, which only knows
 * `ctx.projectId` — it has no reference back to the commission that minted the
 * project. Stamping the pin on the project lets the tool's forcing step
 * (`enforceRenderBackendPin` in creative/tools/media.js) override whatever the
 * planner LLM authored, and gives every plan-driven CD project the same knob for
 * free, not just commission-spawned ones.
 *
 * Returns `null` when nothing is pinned (every mode `auto`), which is what makes
 * the default a no-op: no pin ⇒ `enforceRenderBackendPin` returns the enqueued
 * params byte-identical to pre-#3135 behavior, without even reading settings. A
 * `modelId` alone is never a pin — the mode has to name a backend for a model id
 * to mean anything.
 */
export function buildRenderBackendPin(commission) {
  const gen = commission?.generation;
  if (!gen || typeof gen !== 'object') return null;
  const out = {};
  for (const [kind, modeKey, modelKey] of [
    ['image', 'imageMode', 'imageModelId'],
    ['video', 'videoMode', 'videoModelId'],
  ]) {
    const mode = gen[modeKey];
    if (!isStr(mode) || mode === COMMISSION_RENDER_BACKEND_AUTO) continue;
    const modelId = isStr(gen[modelKey]) && gen[modelKey].trim() ? gen[modelKey].trim() : null;
    out[kind] = { mode, modelId };
  }
  return Object.keys(out).length ? out : null;
}

// Video geometry the CD project always carries. For non-video types the planner
// ignores it (no media_enqueueVideoJob steps), so these are harmless defaults.
// Shared by every adapter's buildProjectParams today.
function buildVideoGeometryParams(commission, { defaultVideoModelId } = {}) {
  const gen = commission?.generation;
  const renderBackend = buildRenderBackendPin(commission);
  return {
    aspectRatio: gen?.aspectRatio || '16:9',
    quality: gen?.quality || 'standard',
    // The project's video model. `videoModelId` is the pin the UI actually sets
    // (Render backend → "Local video model"), and it wins over the legacy
    // universal `generation.model`. Without this the user's chosen model reached
    // the render only via `renderBackend.video.modelId`, leaving `project.modelId`
    // on the install default — which the CD planner prompt reports to the LLM
    // (lib/creativeDirectorPrompts.js) and the teaser tool inherits. Neither set
    // ⇒ the install default, exactly as before.
    modelId: gen?.videoModelId || gen?.model || (typeof defaultVideoModelId === 'function' ? defaultVideoModelId() : undefined),
    // Auto mode lets the planner choose a per-step duration; retain a valid
    // project fallback for plans that omit one. Music-video commissions still
    // use their legacy audio length as the manual fallback.
    targetDurationSeconds: isAutoDuration(gen)
      ? 10
      : (gen?.targetDurationSeconds || gen?.lengthSeconds || 10),
    // Only passed when the commission actually pinned a backend (#3135), so an
    // unpinned commission's createProject call is byte-identical to a hand-made
    // project's — both omit the arg and buildProjectRecord stores `null`, exactly
    // as it stores `musicBed`/`plan`/`directive` null on a bare project. (The
    // stored KEY is new either way; that's the standard additive-field shape for
    // this record, which round-trips through the JSONB column verbatim. What
    // matters for back-compat is that an unpinned commission can never produce a
    // non-null pin, and the ENQUEUED job params stay untouched — see
    // enforceRenderBackendPin.)
    ...(renderBackend ? { renderBackend } : {}),
  };
}

const videoAdapter = {
  id: 'video',
  label: 'Video',
  sanitizeGeneration: (raw) => sanitizeGenerationFor('video', raw),
  buildProjectParams: buildVideoGeometryParams,
  buildDirective(commission, options = {}) {
    const duration = isAutoDuration(commission?.generation)
      ? ' Choose the length that suits the brief.' : '';
    const { lines, digest, constraints } = briefContext(commission, `Create a short-form video piece.${duration}`, options);
    lines.unshift(videoPromptGuidanceFor(commission, options));
    return { goal: composeDirectiveGoal(lines, digest), deliverables: ['One rendered video matching the brief'], constraints };
  },
};

const imageAdapter = {
  id: 'image',
  label: 'Image',
  sanitizeGeneration: (raw) => sanitizeGenerationFor('image', raw),
  buildProjectParams: buildVideoGeometryParams,
  buildDirective(commission, options = {}) {
    const count = genValue(commission, 'imageCount');
    const noun = count === 1 ? 'a single still image' : `${count} still images`;
    const lead = `Produce ${noun}. Use the image / catalog generation tools; do NOT plan a video or music render.`;
    const { lines, digest, constraints } = briefContext(commission, lead, options);
    return {
      goal: composeDirectiveGoal(lines, digest),
      deliverables: [count === 1 ? 'One still image matching the brief' : `${count} still images matching the brief`],
      constraints,
    };
  },
};

const musicAdapter = {
  id: 'music',
  label: 'Music',
  sanitizeGeneration: (raw) => sanitizeGenerationFor('music', raw),
  buildProjectParams: buildVideoGeometryParams,
  buildDirective(commission, options = {}) {
    const { tasteRecipe } = options;
    const secs = genValue(commission, 'lengthSeconds');
    const lead = `Compose an original ~${secs}s music / audio piece. Use the music generation tools; do NOT plan a video or image render.`;
    const { lines, digest, constraints } = briefContext(commission, lead, options);
    const tastePrompt = renderMusicTasteRecipePrompt(tasteRecipe);
    // Keep the bounded recipe + original-work constraint ahead of the optional
    // brief tags (genre / category / style). composeDirectiveGoal truncates only
    // the tail, so appending this would leave the authoritative taste prompt last
    // in line behind them if anything ever overran the goal budget.
    if (tastePrompt) lines.splice(1, 0, tastePrompt);
    const directive = { goal: composeDirectiveGoal(lines, digest), deliverables: [`One ~${secs}s music track matching the brief`], constraints };
    if (!tastePrompt) return directive;
    const renderPrompt = composeMusicEnginePrompt(commission, options.seeds || [], renderMusicTasteEnginePrompt(tasteRecipe), digest, options.styleSource?.mood);
    return { ...directive, renderPrompt };
  },
};

const musicVideoAdapter = {
  id: 'music-video',
  label: 'Music video',
  sanitizeGeneration: (raw) => sanitizeGenerationFor('music-video', raw),
  buildProjectParams: buildVideoGeometryParams,
  buildDirective(commission, options = {}) {
    const duration = isAutoDuration(commission?.generation)
      ? ' Choose the length that suits the brief.' : '';
    const lead = `Create a short-form music video.${duration} Generate an original music bed AND a matching video scored to it.`;
    const { lines, digest, constraints } = briefContext(commission, lead, options);
    lines.unshift(videoPromptGuidanceFor(commission, options));
    return {
      goal: composeDirectiveGoal(lines, digest),
      deliverables: ['One original music bed', 'One video matching the brief, scored to the music bed'],
      constraints,
    };
  },
};

const seriesAdapter = {
  id: 'series',
  label: 'Series',
  sanitizeGeneration: (raw) => sanitizeGenerationFor('series', raw),
  buildProjectParams: buildVideoGeometryParams,
  buildDirective(commission, options = {}) {
    const count = genValue(commission, 'episodeCount');
    const hasUniverse = !!commission?.brief?.constraints?.universeId && !options.styleSource?.universeMissing;
    const scope = hasUniverse
      ? 'Create the series within the provided universe (see constraints).'
      : 'Invent a fitting universe context for the series.';
    const noun = count === 1 ? 'its opening issue/episode' : `its first ${count} issues/episodes`;
    const lead = `Create a new episodic series and generate ${noun}. ${scope} Use the pipeline series tools.`;
    const { lines, digest, constraints } = briefContext(commission, lead, options);
    return {
      goal: composeDirectiveGoal(lines, digest),
      deliverables: [count === 1 ? 'A new series with its opening issue/episode started' : `A new series with its first ${count} issues/episodes started`],
      constraints,
    };
  },
};

export const ABILITY_ADAPTERS = Object.freeze({
  video: videoAdapter,
  image: imageAdapter,
  music: musicAdapter,
  'music-video': musicVideoAdapter,
  series: seriesAdapter,
});

// Fail fast if the registry and the enum ever drift (a new ability added to the
// enum with no adapter, or vice versa) — boot-time, not a runtime surprise.
{
  const missing = CREATIVE_COMMISSION_ABILITIES.filter((a) => !ABILITY_ADAPTERS[a]);
  const extra = Object.keys(ABILITY_ADAPTERS).filter((a) => !CREATIVE_COMMISSION_ABILITIES.includes(a));
  if (missing.length || extra.length) {
    throw new Error(`ability adapter registry out of sync with CREATIVE_COMMISSION_ABILITIES (missing: ${missing}, extra: ${extra})`);
  }
}

/**
 * Resolve the adapter for an ability, or null when unknown. Callers decide the
 * fallback: the store sanitizer PRESERVES an unknown ability (forward-compat — a
 * newer peer's output type round-trips untouched) and the scheduler skips it
 * rather than mis-generating, so the two agree that unknown = inert-but-preserved.
 */
export function getAbilityAdapter(ability) {
  return ABILITY_ADAPTERS[ability] || null;
}

/**
 * Build the CD directive for a commission's next fire, dispatched by output type
 * (#2769). Unknown ability falls back to the video adapter so a direct call still
 * yields a well-formed directive; in practice the scheduler skips an unknown
 * ability BEFORE reaching here (see scheduler.js), so the fallback is purely
 * defensive. Shape matches `creativeDirectorDirectiveSchema`
 * (goal/deliverables/constraints) so it round-trips into `createProject`.
 */
export function buildCommissionDirective(commission, options = {}) {
  const adapter = getAbilityAdapter(commission?.targetAbility) || videoAdapter;
  return adapter.buildDirective(commission, options);
}
