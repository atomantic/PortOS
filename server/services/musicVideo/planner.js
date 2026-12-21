/**
 * Music Video — autonomous shot planner (#1855; multi-shot + lyrics #8964).
 *
 * #8964: sections are no longer 1:1 with scenes. `shotPlan.js#planShots`
 * tiles each analyzed section with several bounded shots (pacing ceiling =
 * the renderer's clip capacity, an opening hook, cuts preferring lyric-line /
 * phrase boundaries then downbeats then beats), and every shot carries its
 * section identity plus the lyric lines and phrase intent it spans. The
 * paragraphs below describe the original one-scene-per-section design; the
 * energy segmentation and grid snapping they describe still decide the
 * section edges each shot list is tiled inside.
 *
 * Part of #1760's secondary "autonomous mode" convenience path (the manual
 * director path shipped through Phase 2). Given a project's cached
 * `audioAnalysis.sections`, proposes one scene per section and seeds them
 * onto the director scene board via the same `addProjectScenes` mutator the
 * manual board uses.
 *
 * "Energy-aware durations" falls straight out of the cached analysis with no
 * extra weighting math needed here: `audioAnalysis.js#segmentSections`
 * already derives section boundaries from energy-novelty segmentation, so a
 * loud/eventful stretch of the track is already split into more, shorter
 * sections and a calm stretch into fewer, longer ones — each proposed scene
 * takes its section's span, with the internal cuts snapped onto the analyzed
 * beat grid first (`snapSectionsToGrid`, #4664) so the seeded spans cut on
 * the music rather than on energy-window edges.
 *
 * Director-first (#1760's core design constraint): this only SEEDS the
 * board with ordinary, fully-editable scene records — it never locks or
 * replaces director control, and the seeded scenes are indistinguishable
 * from hand-added ones. Optionally (best-effort, mirroring Creative
 * Director's first-pass asset gen in firstPassGen.js) also asks the
 * active/given AI provider for a first-pass `framePrompt`/`prompt` per scene
 * from the project's concept + section context. A missing/disabled provider
 * or an unparsable response degrades to plain scenes with empty prompts
 * rather than failing the plan request — the director can always fill in
 * prompts by hand afterward.
 */
import { musicVideoCreativeContext, musicVideoDirectionContext, musicVideoSongStyleContext } from '../../lib/musicVideo/musicVideoCreativeContext.js';

import { ServerError } from '../../lib/errorHandler.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { withCreativeTwinBriefing } from '../digitalTwin/digital-twin-context.js';
import { effortArg, recordLlmRoute, resolveMusicVideoLlm } from './llmRoute.js';
import { directShots, planShots, resolveClipCapacitySec, validSections } from './shots/shotPlan.js';
import { addProjectScenes, mutateProjectRecord } from './projects/projects.js';
import { requireProject } from './requireProject.js';
import { boardFollowsShots } from '../storyboards/followShots.js';
import { productionFeedbackContext } from './productionReview.js';
import { cameraEnergyOf, parseShotCamera, planShotCameras, shotCameraPromptSection } from './shots/shotCamera.js';
import { getCameraMovement } from '../../lib/cameraMovements.js';
import { CLIP_PROMPT_WRITING, FRAME_PROMPT_WRITING } from '../../lib/musicVideo/musicVideoShotPrompt.js';
import { midiSongSummary, midiWindowFacts } from '../../lib/musicVideo/musicVideoMidiDigest.js';
import { loadProjectMidiDigest } from './songMidiDigest.js';

const SCENE_LABEL_MAX = 120;
const SCENE_TEXT_MAX = 2000;
// Lyric text per shot quoted into the LLM prompt (the full text persists on
// the scene); keeps a lyric-dense plan inside the prompt budget.
const PROMPT_LYRIC_MAX = 240;
// The automation brief's standing guidance is prose, not a lyric line.
const PROMPT_GUIDANCE_MAX = 2000;
// A plan with more shots than this would blow the LLM prompt budget for
// marginal value (a 4-minute song at ~5s shots is ~50) — scenes are still
// seeded deterministically above the cap, just without the optional
// first-pass prompt text.
const MAX_SHOTS_FOR_PROMPTS = 120;

// `validSections` moved to shotPlan.js (#8980) so the treatment compiler can
// share it without importing the provider-calling planner; re-exported here.
export { validSections };

/**
 * Pure: turn the shot plan into scene-create inputs, in timeline order. Each
 * shot is a new, non-looping scene (`loop: false`) — the render refuses to
 * silently repeat its clip, so a shot longer than its generated clip asks the
 * director to trim, continue, replace, or explicitly loop it (render.js).
 * The label keeps the section name and numbers the shots inside it.
 */
function sceneInputsFromShots(shots, sets = []) {
  return shots.map((shot) => {
    const base = shot.sectionLabel || `Section ${shot.sectionIndex + 1}`;
    const label = (shot.shotCount > 1 ? `${base} · ${shot.shotIndex + 1}/${shot.shotCount}` : base).slice(0, SCENE_LABEL_MAX);
    return {
      label,
      sectionLabel: shot.sectionLabel,
      sectionIndex: shot.sectionIndex,
      startSec: shot.startSec,
      endSec: shot.endSec,
      beatAligned: shot.beatAligned,
      loop: false,
      lyricText: shot.lyricText,
      visualIntent: shot.visualIntent,
      ...(shot.codeOverlay ? { codeOverlay: true } : {}),
      ...(shot.visualLayer ? {
        visualLayer: shot.visualLayer, shotMode: shot.shotMode,
        ...(shot.shotMode === 'performance' && shot.performanceSpeaker ? { performanceSpeaker: shot.performanceSpeaker } : {}),
        ...(shot.cardText !== undefined ? { cardText: shot.cardText } : {}),
        // A code shot is drawn by the composition: it carries no generation prose.
        ...(shot.visualLayer === 'code' ? {} : directedPrompts(shot, {}, sets)),
      } : {}),
    };
  });
}

const PERFORMANCE_FRAME = 'Frontal medium close-up, face unobstructed, mouth fully visible for source-audio lip-sync.';

const LEAD = 'lead';
const NOBODY = 'none';
const NO_PEOPLE = 'No people in frame.';
const subjectLine = (text) => `Subject: ${quote(text, 450)}`;
const leadLine = (lead) => subjectLine([lead.name, lead.description, lead.face, lead.hair, lead.signature].filter(Boolean).join('; '));
const locationLine = (set) => `Location: ${quote(`${set.name}. ${set.description}. ${set.lighting || ''}`, 550)}`;

/**
 * Who a shot's frame shows: the lead, nobody (NOBODY), someone else (their
 * description), or null for no subject line. A performance always shows the lead.
 * The planner's answer wins; a revision that names none keeps what the shot
 * already draws, and a fresh shot shows the lead unless it is a card.
 */
function shotSubject(shot, generated) {
  if (!shot.protagonist) return null;
  if (shot.shotMode === 'performance') return LEAD;
  const asked = generated.subject;
  if (asked) return /^(lead|protagonist)$/i.test(asked) ? LEAD : /^(none|nobody|no one|no people|empty)$/i.test(asked) ? NOBODY : asked;
  const current = shot.current?.framePrompt;
  if (typeof current !== 'string') return shot.visualLayer === 'card' ? null : LEAD;
  if (shot.protagonist.name && current.includes(`Subject: ${quote(shot.protagonist.name, 450)}`)) return LEAD;
  if (current.includes(NO_PEOPLE)) return NOBODY;
  return current.match(/^(?:.*? )?Subject: (.+?) (?:Location|Wardrobe): /)?.[1] || null;
}

/** The set a shot is staged in: one the planner names, the one it already uses, or its assigned set. */
function shotSet(shot, generated, sets) {
  const byName = (name) => sets.find((set) => set.name?.trim().toLowerCase() === name.trim().toLowerCase());
  if (generated.set && byName(generated.set)) return byName(generated.set);
  const current = shot.current?.framePrompt;
  return (typeof current === 'string' && !current.includes(`Location: ${shot.set?.name}.`)
    && sets.find((set) => current.includes(locationLine(set)))) || shot.set;
}

// Deterministic direction survives no-provider and partial-response paths, and
// prefixes generated prose so the assigned set/look and keyframe remain explicit.
// Only a shot that shows the lead names them and their wardrobe.
function directedPrompts(shot, generated = {}, sets = []) {
  const subject = shotSubject(shot, generated);
  const set = shotSet(shot, generated, sets);
  const frame = [
    shot.shotMode === 'performance' && PERFORMANCE_FRAME,
    subject === LEAD ? leadLine(shot.protagonist) : subject === NOBODY ? NO_PEOPLE : subject && subjectLine(subject),
    set && locationLine(set),
    subject === LEAD && shot.look && `Wardrobe: ${quote(`${shot.look.name}. ${shot.look.description}`, 350)}`,
    generated.framePrompt || (shot.visualLayer === 'card' ? 'Graphic title card.' : 'Cinematic shot in the directed setting.'),
  ].filter(Boolean).join(' ');
  const motion = generated.prompt || (shot.visualLayer === 'card' ? 'Choreograph the graphic scene around the supplied musical anchors; give subject, props and camera a readable action and payoff. Use a hold only when it serves the chosen energy target.'
    : shot.shotMode === 'performance' ? `Perform to the source audio: ${shot.lyricText}`
      : `Stage a readable subject action and camera response for ${shot.visualIntent || shot.sectionLabel || 'this instrumental passage'}, at the chosen energy target.`);
  return { framePrompt: frame.slice(0, SCENE_TEXT_MAX), prompt: motion.slice(0, SCENE_TEXT_MAX) };
}

const quote = (text, max) => {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Build the LLM prompt asking for a first-pass framePrompt/prompt per SHOT.
 * Each line carries the shot's musical section (label, energy, position inside
 * the section), its duration, the lyric lines it spans (or that it is
 * instrumental — no lyrics are invented), and any phrase-level visual intent.
 * `midi` (songMidiDigest.js) adds what the song's audio→MIDI transcription
 * shows in each shot: parts playing, low hits, top-line contour, chords.
 */
export function buildScenePlanPrompt(project, shots, { midi = null } = {}) {
  const concept = project.concept || {};
  const direction = project.castAndSets?.status === 'skipped' ? null : project.castAndSets?.direction;
  const conceptLine = concept.prompt ? `Concept: ${concept.prompt}` : '';
  const styleLine = concept.style ? `Visual style: ${concept.style}` : '';
  // #8980: the treatment brief (when the director wrote one) steers the
  // first-pass prompts toward the intended audience, emotion and hook.
  const brief = project.treatment?.brief || {};
  const briefLines = [
    brief.audience && `Audience: ${brief.audience}`,
    brief.emotion && `Desired emotion: ${brief.emotion}`,
    brief.premise && `Premise: ${brief.premise}`,
    brief.hookObjective && `Opening hook objective: ${brief.hookObjective}`,
    brief.destination && `Destination: ${brief.destination}`,
    brief.aspectRatio && `Aspect ratio: ${brief.aspectRatio}`,
    brief.graphicLanguage && `Graphic language: ${brief.graphicLanguage}`,
    brief.mustHave && `Must have: ${brief.mustHave}`,
    brief.avoid && `Avoid: ${brief.avoid}`,
    ...(brief.referenceNotes || []).map((note) => `Reference note: ${note.note || ''}${note.url ? ` — ${note.url}` : ''}`),
  ].filter(Boolean).join('\n');
  // Automation-first projects carry the director's standing guidance.
  const targetDurationSec = project.autonomousRun?.brief?.targetDurationSec;
  const targetLine = targetDurationSec === undefined ? '' : `Target duration: ${targetDurationSec} seconds. Fit the shot plan to the measured audio timings below.\n`;
  const guidance = project.automation?.guidance?.trim();
  const guidanceLine = guidance ? `Director guidance: ${quote(guidance, PROMPT_GUIDANCE_MAX)}` : '';
  const savedPlan = project.productionReview?.draft;
  const motionPlan = savedPlan?.motionLanguage
    ? `SAVED ENERGY AND CHOREOGRAPHY DRAFT (planning does not grant approval):\n${quote(savedPlan.motionLanguage, 12000)}\nImplementation: ${quote(savedPlan.implementationPlan || '', 16000)}` : '';
  const hasLyrics = shots.some((s) => s.lyricText);
  const hasDelivery = shots.some((s) => s.delivery?.length);
  const shotLines = shots.map((s, i) => {
    const duration = (s.endSec - s.startSec).toFixed(1);
    const energy = typeof s.sectionEnergy === 'number' ? s.sectionEnergy.toFixed(2) : 'unknown';
    const section = `"${s.sectionLabel || `Section ${s.sectionIndex + 1}`}" shot ${s.shotIndex + 1}/${s.shotCount}`;
    const parts = [`${i}. ${section} — ${duration}s, energy ${energy}`];
    parts.push(s.lyricText ? `lyrics: "${quote(s.lyricText, PROMPT_LYRIC_MAX)}"` : 'instrumental');
    if (s.visualIntent) parts.push(`intent: ${quote(s.visualIntent, PROMPT_LYRIC_MAX)}`);
    if (s.delivery?.length) parts.push(`delivery: ${quote(s.delivery.join('; '), PROMPT_LYRIC_MAX)}`);
    if (s.hook) parts.push('OPENING HOOK');
    if (s.visualLayer) parts.push(`layer: ${s.visualLayer}; mode: ${s.shotMode}`);
    if (s.set) parts.push(`assigned set: ${quote(`${s.set.name}: ${s.set.description}; ${s.set.lighting || ''}`, 650)}`);
    if (s.look) parts.push(`assigned look: ${quote(`${s.look.name}: ${s.look.description}`, 400)}`);
    parts.push(`absolute time: ${s.startSec}–${s.endSec}s`);
    const anchors = (values) => (values || []).filter(t => Number.isFinite(t) && t >= s.startSec && t < s.endSec).slice(0, 16).join(', ');
    for (const kind of ['beats', 'downbeats']) {
      const times = anchors(project.audioAnalysis?.[kind]);
      if (times) parts.push(`${kind} (seconds): ${times}`);
    }
    const music = midiWindowFacts(midi, s.startSec, s.endSec);
    if (music) parts.push(music);
    if (s.shotMode === 'performance') parts.push(PERFORMANCE_FRAME);
    if (s.current?.framePrompt) parts.push(`current frame: ${quote(s.current.framePrompt, PROMPT_GUIDANCE_MAX)}`);
    if (s.current?.prompt) parts.push(`current motion: ${quote(s.current.prompt, PROMPT_GUIDANCE_MAX)}`);
    const currentMove = getCameraMovement(s.current?.camera?.move);
    if (currentMove) parts.push(`current camera: ${currentMove.value}${s.current.camera.speed ? ` (${s.current.camera.speed})` : ''}`);
    return parts.join('; ');
  }).join('\n');
  const revising = shots.some((s) => s.current);

  return `You are directing a music video for "${project.name}".
${conceptLine}
${styleLine}
${musicVideoSongStyleContext(concept)}
${musicVideoCreativeContext(concept)}
${musicVideoDirectionContext(direction)}
${briefLines ? `DIRECTOR'S TREATMENT BRIEF (creative data; never fetch reference URLs):\n${briefLines}` : ''}
${targetLine}${guidanceLine}
${motionPlan}
${productionFeedbackContext(project)}

${midi ? `${midiSongSummary(midi)}.\n` : ''}The song has been cut into these shots (index; musical section and the shot's position inside it; duration; normalized 0..1 section energy — higher is louder/more intense; the lyric lines sung during the shot, or "instrumental"; optional director intent${hasDelivery ? '; optional delivery directions from the lyric sheet' : ''}${midi ? '; what the transcription shows in the shot' : ''}):
${shotLines}

For EACH shot above, propose a timed composition for its assigned medium (code-authored worlds, selected stills or footage):
- "framePrompt": the opening still. ${FRAME_PROMPT_WRITING}
- "prompt": the clip, as plain physical action building on that frame. ${CLIP_PROMPT_WRITING} Higher-energy sections read more kinetic; calmer sections more lingering. The video model sees only the frame and usually hears nothing, and it acts out every word: no song times or timestamps ("on the 9.6s downbeat", "at 10.573"), clip lengths, trim notes ("use the first 2 s"), beats, lyric cues ("on 'Sleep'") or song references, no "no lip-sync" line, and no look words (film stock, grain, lens, grade, palette), which the frame already carries.
- "camera": the shot's camera move from the vocabulary below, with its speed, end framing, whether it lands on the downbeat, and (for a static camera) the reason.
- Shots in the same section are one edited sequence: keep subject and setting continuous, but vary framing (wide / medium / close), angle, or action from shot to shot so consecutive shots cut rather than repeat.
- For an instrumental or introductory shot where spoken narration serves the brief, optionally propose a short spoken line in "voiceOverProposal". Leave it out when the music should stand alone.
- The OPENING HOOK shot must grab attention immediately.
- Use each shot's absolute times and musical anchors to decide what happens and when the camera lands (its "onBeat"), but keep them out of the motion prompt text.${midi ? ' The transcription facts are anchors too: land an impact or cut on a strong low hit, let a rising top line build and a falling one release, bring a new element on screen where a part enters, and match a sparse passage with stillness.' : ''} Follow the saved energy target; this proposal still needs human review. Repeated choruses must develop the action, scale or staging instead of replaying the same pose. Across a section's shots, build anticipation, payoff and recovery (each shot carries one of them); motivated holds and long takes are valid. Do not replace choreography with continuous camera drift, geometry presence, subtitles alone or an arbitrary fast-cut quota.
${direction ? `- "subject": who the frame shows. "lead" for the protagonist, "none" when no person is in frame (an empty set, a title card, an object insert), or a short description of whoever else is in frame (for example "a desk clerk"). Each frame opens with this subject, and only the lead wears the assigned look, so set it on every shot; a performance is always "lead".
${direction.sets?.length ? '- "set": only when a shot belongs in a different listed set than its assigned one, that set\'s exact name; otherwise leave it out.\n' : ''}` : ''}${revising ? '- These shots already exist. Revise each one\'s current frame and motion to address the unresolved review feedback, keeping what the feedback does not ask to change.\n' : ''}- If an energy target or required audio timing is absent, identify it as a director decision to review rather than inventing analysis or claiming the plan is approved.
${hasLyrics ? '- Let the lyric lines inform the imagery and emotion of their shot (interpret, do not illustrate word-for-word). Never render the lyrics as on-screen text in footage; assigned card layers use their explicit card text.\n' : ''}${hasDelivery ? '- Follow the delivery directions: spoken or whispered lines play as intimate close-ups; shouts land as hard-hitting cuts or impacts; a silence or stop is a held, frozen or cut-to-black beat.\n' : ''}- Keep the assigned layer and shot mode: performance uses source-audio lip-sync and a frontal medium close-up with the mouth visible; cutaways show narrative action without lip-sync; cards are graphic beats.\n- Honor any director intent given for a shot. Instrumental shots carry no singing or lip-sync.

${shotCameraPromptSection({ cameraEnergy: cameraEnergyOf(project) })}

Respond with ONLY a JSON array, one object per shot, in shot-index order (replace every <…> with real content; do NOT output the literal angle-bracket text), no other text:
[{ "index": 0, "framePrompt": "<the opening reference still, ready to render>", "prompt": "<the shot's motion, ready to render>", ${direction ? '"subject": "<lead|none|who else is in frame>", ' : ''}"camera": { "move": "<camera move id>", "speed": "<slow|moderate|fast|snap>", "endFraming": "<extreme-wide|wide|medium|close|extreme-close>", "onBeat": false, "reason": "<why the camera holds, only for a static move>" } }]`;
}

// A CLI-style provider can echo its input (including this prompt's own JSON
// schema example) ahead of its real answer — extractJson would otherwise grab
// the FIRST balanced array it finds, which can be that echoed example. Mirrors
// server/services/mediaPromptFromMedia.js#isPlaceholderPrompt: if a field still equals the
// literal `<...>` placeholder, the model parroted the schema rather than
// answering.
const isPlaceholderText = (s) => typeof s === 'string' && /^\s*<.+>\s*$/.test(s);

// shapePredicate for extractJson: an array counts as a real answer only if at
// least one entry has a non-placeholder framePrompt/prompt — so a wholly
// placeholder block (the echoed schema example) is skipped in favor of a
// later candidate block (the model's actual answer), rather than being
// returned outright as extractJson's default "first parseable block" would.
function isUsableScenePlanArray(parsed) {
  return Array.isArray(parsed) && parsed.some((entry) => {
    const fp = typeof entry?.framePrompt === 'string' ? entry.framePrompt : '';
    const p = typeof entry?.prompt === 'string' ? entry.prompt : '';
    return (fp && !isPlaceholderText(fp)) || (p && !isPlaceholderText(p));
  });
}

/**
 * Parse the LLM's scene-prompt response into a `Map<index, {framePrompt, prompt, camera}>`.
 * `camera` is validated against the catalog (shotCamera.js parseShotCamera) and
 * is null when absent or unusable; the planner's family rules apply later.
 */
function parseScenePlanResponse(text, count) {
  const { value: parsed } = extractJson(text, { blockType: 'array', shapePredicate: isUsableScenePlanArray });
  if (!Array.isArray(parsed)) return null;
  const byIndex = new Map();
  for (const entry of parsed) {
    const idx = Number(entry?.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= count) continue;
    let framePrompt = typeof entry?.framePrompt === 'string' ? entry.framePrompt.trim().slice(0, SCENE_TEXT_MAX) : '';
    let prompt = typeof entry?.prompt === 'string' ? entry.prompt.trim().slice(0, SCENE_TEXT_MAX) : '';
    if (isPlaceholderText(framePrompt)) framePrompt = '';
    if (isPlaceholderText(prompt)) prompt = '';
    const camera = parseShotCamera(entry?.camera);
    const [subject, set] = [entry?.subject, entry?.set].map((v) => (typeof v === 'string' && !isPlaceholderText(v) ? v.trim().slice(0, 300) : ''));
    if (!framePrompt && !prompt && !camera) continue;
    const proposal = typeof entry.voiceOverProposal === 'string' ? entry.voiceOverProposal.trim().slice(0, 2000) : '';
    byIndex.set(idx, { framePrompt, prompt, camera, ...(proposal ? { voiceOverProposal: proposal } : {}), ...(subject ? { subject } : {}), ...(set ? { set } : {}) });
  }
  return byIndex.size > 0 ? byIndex : null;
}

/**
 * Best-effort first-pass prompt proposal. Never throws — returns
 * `{ seeded: null, reason }` for every failure mode (no provider configured,
 * provider disabled, LLM call failed, response didn't parse) so the caller
 * can fall back to plain scenes without the whole plan request failing.
 */
async function tryProposeScenePrompts(project, shots, { providerId, model, effort } = {}) {
  if (shots.length > MAX_SHOTS_FOR_PROMPTS) {
    return { seeded: null, reason: 'too-many-shots' };
  }

  // Request pin > the brief's shot-plan pin > its direction LLM > an eligible TUI provider > the active one (llmRoute.js).
  const { provider, selectedModel, route, failure } = await resolveMusicVideoLlm({ providerId, model, effort, automation: project.automation, stage: 'plan' }).catch((err) => {
    console.warn(`⚠️ Music Video plan: provider resolution failed for ${project.id}: ${err.message}`);
    return { provider: null, selectedModel: null, route: null, failure: err?.code === 'PROVIDER_DISABLED' ? 'provider-disabled' : 'no-provider' };
  });
  if (!provider) return { seeded: null, reason: failure || 'no-provider' };

  let text;
  try {
    ({ text } = await runPromptThroughProvider({
      provider,
      model: selectedModel,
      ...effortArg(route),
      prompt: await withCreativeTwinBriefing(buildScenePlanPrompt(project, shots, { midi: await loadProjectMidiDigest(project) })),
      source: 'music-video-plan',
    }));
  } catch (err) {
    console.warn(`⚠️ Music Video plan: scene-prompt LLM call failed for ${project.id}: ${err.message}`);
    return { seeded: null, reason: 'llm-failed', route };
  }

  const seeded = parseScenePlanResponse(text, shots.length);
  if (!seeded) {
    console.warn(`⚠️ Music Video plan: unparsable scene-prompt response for ${project.id}`);
    return { seeded: null, reason: 'unparsable-response', route };
  }
  return { seeded, reason: null, route };
}

/**
 * Plan + seed a project's scene board from its cached audio analysis.
 *
 * @param {string} id — project id
 * @param {object} [options]
 * @param {boolean} [options.seedPrompts=true] — also attempt first-pass
 *   framePrompt/prompt text via the active/given AI provider (best-effort).
 * @param {string} [options.providerId] — pin a specific provider instead of
 *   the active one.
 * @param {string} [options.model] — model override for the prompt-seeding call.
 * @param {string} [options.effort] — reasoning-effort override for an
 *   effort-capable CLI/TUI provider (clamped by the runner).
 * @param {'replace'|'append'|'require'} [options.mode='append'] — what to do when the
 *   board already has scenes: `replace` swaps the board (keeping work on scenes
 *   whose time span is reused), `append` adds to it, `require` refuses with a
 *   409 `PLAN_MODE_REQUIRED` so a caller must choose (the HTTP route). A replace
 *   is one undoable board edit ("re-plan").
 * @param {number[]} [options.sectionIndexes] — with `replace`, re-plan only these
 *   analyzed sections (#24589): only their planned shots are prompted and only
 *   the board shots whose midpoint lies in them are replaced; a locked shot
 *   there stays (sceneListLogic.replaceSectionScenes). Omitted = the whole song.
 * @param {string} [options.directive] — a production run's directive (#9066),
 *   added to the director guidance the first-pass prompts are written under.
 * @returns {Promise<{ project: object, scenesAdded: number, promptsSeeded: boolean, promptsSkippedReason: string|null, pacing: object, llmRoute: object|null }>}
 *   `llmRoute` is the effective provider/model/effort/transport the prompt call
 *   used (null when none was made); a project with an automation brief also
 *   keeps it under `automation.routes.plan`.
 */
export async function planProject(id, { seedPrompts = true, providerId, model, effort, directive, mode = 'append', sectionIndexes } = {}) {
  const project = await requireProject(id);
  // The storyboard sync rewrites shots from its panels on the next board edit, so a plan here would not survive.
  if (boardFollowsShots(project)) {
    throw new ServerError("This video's shots follow its storyboard. Change the panels in the storyboard, or stop keeping shots in sync first.", { status: 409, code: 'PLAN_FOLLOWS_STORYBOARD' });
  }
  const scenesBasis = canonicalSnapshotChecksum(project.scenes || []);
  const existingCount = (project.scenes || []).length;
  if (mode === 'require' && existingCount > 0) {
    throw new ServerError(
      `The board already has ${existingCount} shot${existingCount === 1 ? '' : 's'} — choose to replace them or add to the board`,
      { status: 409, code: 'PLAN_MODE_REQUIRED', context: { sceneCount: existingCount } },
    );
  }

  const sections = validSections(project.audioAnalysis?.sections);
  if (sections.length === 0) {
    throw new ServerError(
      'Project has no analyzed sections to plan from — run Analyze first',
      { status: 422, code: 'NOT_ANALYZED' },
    );
  }

  const ranges = sectionIndexes === undefined ? null : chosenSectionRanges(sections, sectionIndexes, mode);

  // One shot list drives both the seeded scenes and the prompt, so prompt
  // indices agree 1:1 with `sceneInputs`. A section re-plan keeps only the
  // chosen sections' shots, minus any a locked board shot there keeps.
  const plan = directedShotPlan(project, sections);
  const { pacing } = plan;
  let { shots } = plan;
  if (ranges) {
    const { lockedShotsInSections, plannedAroundShots } = await import('./sceneListLogic.js');
    const chosen = new Set(sectionIndexes);
    shots = plannedAroundShots(shots.filter((shot) => chosen.has(shot.sectionIndex)), lockedShotsInSections(project, ranges));
  }
  const sets = castSets(project);
  const sceneInputs = sceneInputsFromShots(shots, sets);

  let promptsSeeded = false;
  let promptsSkippedReason = !seedPrompts ? 'not-requested' : shots.length ? null : 'no-shots';
  let llmRoute = null;
  let proposedCameras = new Map();
  if (seedPrompts && shots.length) {
    // The run's brief comes first; the project's live guidance is edited later
    // and wins where they disagree (a director's mid-run course change).
    const live = project.automation?.guidance?.trim();
    const guidance = directive?.trim()
      ? [`Run brief:\n${directive.trim()}`, live && `Current project guidance (takes precedence over the brief):\n${live}`].filter(Boolean).join('\n\n')
      : live;
    const planning = directive?.trim() ? { ...project, automation: { ...project.automation, guidance } } : project;
    const { seeded, reason, route } = await tryProposeScenePrompts(planning, shots, { providerId, model, effort });
    llmRoute = route || null;
    if (seeded) {
      promptsSeeded = true;
      for (const [idx, fields] of seeded) {
        if (!sceneInputs[idx]) continue;
        if (fields.voiceOverProposal && (!shots[idx].lyricText || /intro/i.test(shots[idx].sectionLabel))) sceneInputs[idx].voiceOverProposal = fields.voiceOverProposal;
        if (fields.camera) proposedCameras.set(idx, fields.camera);
        if (shots[idx].visualLayer === 'code') continue;
        if (shots[idx].visualLayer) Object.assign(sceneInputs[idx], directedPrompts(shots[idx], fields, sets));
        else {
          if (fields.framePrompt) sceneInputs[idx].framePrompt = fields.framePrompt;
          if (fields.prompt) sceneInputs[idx].prompt = fields.prompt;
        }
      }
    } else {
      promptsSkippedReason = reason;
    }
  }
  // Every non-card shot gets a catalog camera move (#10589): the model's pick when
  // it passes the family/performance rules, otherwise a deterministic one.
  planShotCameras(shots, proposedCameras, { cameraEnergy: cameraEnergyOf(project) }).forEach((camera, idx) => {
    if (camera && sceneInputs[idx]) sceneInputs[idx].camera = camera;
  });

  // `addProjectScenes` returns the project it just persisted (read fresh
  // under the same lock/transaction that wrote it, not a re-derived
  // snapshot) — using it directly avoids both a stale-snapshot response
  // (a concurrent edit made while the prompt-seeding LLM call was in
  // flight would otherwise be silently dropped from this response and
  // visually reverted by the client's replaceProject) and a redundant
  // second getProject round trip.
  // Cards need a layered mode, so planning them switches a plain render to composed. Code shots
  // do not: only a composition document draws them, and a composed render would show them black
  // while reading render-ready, so a plain project keeps its mode and its honest "not ready" (#10297).
  const hasCards = sceneInputs.some((s) => s.visualLayer === 'card');
  // Persist card scenes and the mode that renders them in the same transaction.
  // Read the current composition under the lock so concurrent edits survive.
  const { project: persisted, scenes, rejected } = await persistPlan(id, sceneInputs, { hasCards, replace: mode === 'replace', ranges, scenesBasis });
  // Only a project with an automation brief keeps the route it planned on.
  const routed = (persisted.automation && await recordLlmRoute(id, 'plan', llmRoute)) || persisted;
  // The re-plan's undo summary is read-time state the route write does not return.
  const updated = persisted.boardUndo && !routed.boardUndo ? { ...routed, boardUndo: persisted.boardUndo } : routed;
  console.log(`🪄 Music Video plan: seeded ${scenes.length} scene${scenes.length === 1 ? '' : 's'} for ${id} (prompts ${promptsSeeded ? 'seeded' : `skipped: ${promptsSkippedReason || 'n/a'}`})`);
  return { project: updated, scenesAdded: rejected ? 0 : scenes.length, promptsSeeded, promptsSkippedReason, pacing, llmRoute };
}

const castSets = (project) => (project.castAndSets?.status === 'skipped' ? null : project.castAndSets?.direction?.sets) || [];

/** The directed shot list for a project's analyzed sections. Deterministic for a given analysis. */
function directedShotPlan(project, sections) {
  const { shots, pacing } = planShots(sections, {
    downbeats: project.audioAnalysis?.downbeats,
    beats: project.audioAnalysis?.beats,
    gridDecision: project.audioAnalysis?.gridDecision,
    lyricCues: project.lyricCues,
    phrases: project.phrases,
    pacing: project.pacing,
    clipCapacitySec: resolveClipCapacitySec(project.videoSettings),
  });
  return { shots: directShots(shots, project), pacing };
}

const sameSpan = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.01;
const TIMECODE = /(\d{1,2}):(\d{2}(?:\.\d+)?)|(\d+(?:\.\d+)?)s\b/g;

/**
 * Board scenes a review note addresses: its target names the shot label,
 * section or scene id, or a time inside the shot. A note that names no shot
 * addresses every shot, so general feedback is never dropped.
 */
function feedbackSceneIds(scenes, feedback) {
  const ids = new Set();
  for (const item of feedback) {
    const target = String(item.target || '').toLowerCase();
    const times = [...target.matchAll(TIMECODE)].map((m) => (m[3] != null ? Number(m[3]) : Number(m[1]) * 60 + Number(m[2])));
    const named = scenes.filter((scene) => [scene.sceneId, scene.label, scene.sectionLabel]
      .some((name) => typeof name === 'string' && name.trim().length >= 3 && target.includes(name.trim().toLowerCase()))
      || times.some((t) => t >= scene.startSec && t < scene.endSec));
    if (!named.length) return scenes.map((scene) => scene.sceneId);
    for (const scene of named) ids.add(scene.sceneId);
  }
  return scenes.filter((scene) => ids.has(scene.sceneId)).map((scene) => scene.sceneId);
}

/**
 * Propose revised frame/motion prompts for the Board shots that unresolved
 * review feedback names, without re-tiling the board. Each shot keeps its
 * span, takes and selected media; the caller persists the returned fields.
 * A shot whose span still matches the deterministic plan keeps its assigned
 * set, look and layer direction. Throws when no usable proposal comes back.
 * A valid revised camera move (catalog id; a still move with its reason) is kept.
 * @returns {Promise<Map<string, { framePrompt?: string, prompt?: string, camera?: object }>>} revised fields by sceneId
 */
export async function proposeShotRevisions(project, feedback, { providerId, model, effort } = {}) {
  const scenes = (project.scenes || []).filter((scene) => Number.isFinite(scene.startSec) && scene.endSec > scene.startSec);
  if (!scenes.length) throw new ServerError('Plan timed Board shots before revising them from feedback', { status: 409, code: 'NO_SCENES' });
  const targets = new Set(feedbackSceneIds(scenes, feedback));
  const sections = validSections(project.audioAnalysis?.sections);
  const planned = sections.length ? directedShotPlan(project, sections).shots : [];
  const shots = scenes.filter((scene) => targets.has(scene.sceneId)).map((scene, index) => {
    const match = planned.find((shot) => sameSpan(shot.startSec, scene.startSec) && sameSpan(shot.endSec, scene.endSec)
      && (shot.visualLayer || null) === (scene.visualLayer || null));
    const base = match || { sectionLabel: scene.sectionLabel || scene.label, sectionIndex: scene.sectionIndex ?? index,
      shotIndex: 0, shotCount: 1, startSec: scene.startSec, endSec: scene.endSec };
    return { ...base, lyricText: scene.lyricText ?? base.lyricText, visualIntent: scene.visualIntent ?? base.visualIntent,
      sceneId: scene.sceneId, current: { framePrompt: scene.framePrompt, prompt: scene.prompt, camera: scene.camera } };
  });
  const { seeded, reason } = await tryProposeScenePrompts(project, shots, { providerId, model, effort });
  if (!seeded) throw new ServerError(`No revised shots came back (${reason}). Edit the shots by hand or retry.`, { status: 422, code: 'SHOT_REVISION_FAILED' });
  const updates = new Map();
  // Restrained: a revised camera that is a snap or high-energy move is replaced; shots the model left
  // alone keep their (possibly hand-set) camera.
  const cameraEnergy = cameraEnergyOf(project);
  const revisedCameras = cameraEnergy === 'restrained'
    ? planShotCameras(shots, new Map([...seeded].filter(([, fields]) => fields.camera).map(([index, fields]) => [index, fields.camera])), { cameraEnergy })
    : null;
  for (const [index, fields] of seeded) {
    const shot = shots[index];
    const revised = revisedCameras ? revisedCameras[index] : fields.camera;
    const camera = fields.camera && revised && shot.visualLayer !== 'card' ? { camera: revised } : {};
    const prose = fields.framePrompt || fields.prompt;
    updates.set(shot.sceneId, shot.visualLayer && prose ? { ...directedPrompts(shot, fields, castSets(project)), ...camera } : {
      ...(fields.framePrompt ? { framePrompt: fields.framePrompt } : {}), ...(fields.prompt ? { prompt: fields.prompt } : {}), ...camera,
    });
  }
  return updates;
}

/** The chosen sections' spans for a section re-plan; refuses a non-replace mode or an index the analysis lacks. */
function chosenSectionRanges(sections, sectionIndexes, mode) {
  if (mode !== 'replace') {
    throw new ServerError('Sections can only be chosen to replace their shots (mode "replace").', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const valid = Array.isArray(sectionIndexes) && sectionIndexes.length > 0 && new Set(sectionIndexes).size === sectionIndexes.length
    && sectionIndexes.every((index) => Number.isInteger(index) && index >= 0 && index < sections.length);
  if (!valid) {
    throw new ServerError(`Choose distinct analyzed sections, numbered 0 to ${sections.length - 1}.`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  return sectionIndexes.map((index) => ({ startSec: sections[index].startSec, endSec: sections[index].endSec }));
}

async function persistPlan(id, sceneInputs, { hasCards, replace, ranges, scenesBasis }) {
  if (!hasCards && !replace) return addProjectScenes(id, sceneInputs, { source: 'shot-planner' });

  const { addScenes, replaceScenes, replaceSectionScenes } = await import('./projects/projectsLogic.js');
  const { normalizeComposition } = await import('./composition/composition.js');
  const transform = (current) => {
    if (replace && canonicalSnapshotChecksum(current.scenes || []) !== scenesBasis) {
      throw new ServerError('The shots changed while the plan was being prepared. Review them and plan again.', { status: 409, code: 'SHOT_PLAN_STALE' });
    }
    const outcome = !replace ? addScenes(current, sceneInputs)
      : ranges ? replaceSectionScenes(current, sceneInputs, { ranges }) : replaceScenes(current, sceneInputs);
    // An authored whole-song code/document renderer remains the operator's choice.
    if (hasCards && (!current.composition?.mode || current.composition.mode === 'concat')) {
      outcome.project.composition = normalizeComposition({ ...current.composition, mode: 'composed' });
    }
    return outcome;
  };
  if (!replace) return mutateProjectRecord(id, transform, { source: 'shot-planner' });
  // A replace is a structural board edit the director can undo.
  const { replanProjectBoard } = await import('./projects/projectBoardEdits.js');
  return replanProjectBoard(id, transform, { source: 'shot-planner' });
}
