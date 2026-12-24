/**
 * User-triggered mixed-media document authoring. No provider runs on read or boot.
 *
 * Storage: `ephemeral-file` (`data/cache/music-video-authoring/<project-id>.json`) — machine-local, never
 * federated, excluded from backup by `/cache/`. One checkpoint per unfinished authoring attempt, keyed
 * on basis/prompt/provider/document pointers so edits replace it; publication removes it, absent is empty.
 */
import { musicVideoMediaMode, musicVideoDocumentRenderer, assertMusicVideoMediaSelections } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { assertProductionApproval } from '../productionReview.js';
import { generatedDocumentFiles } from './generatedDocumentFiles.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, rmGuarded } from '../../../lib/fileCore.js';
import { readJSONFileStrict } from '../../../lib/jsonIo.js';
import { PATHS } from '../../../lib/paths.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { withCreativeLatitude } from '../../../lib/creative/creativeLatitude.js';
import { createRequire } from 'node:module';
import { ServerError } from '../../../lib/errorHandler.js';
import { getFilmStyleGrammar, renderFilmStyleGrammarPrompt } from '../../../lib/film/filmStyleGrammars.js';
import { resolveNarrativeEvents } from '../../../lib/musicVideo/musicVideoNarrativeEvents.js';
import { isDeterministicCodeSource, MUSIC_VIDEO_CODE_SOURCE_MAX } from '../../../lib/musicVideo/musicVideoValidation.js';
import { summarizeMusicVideoMediumPlan } from '../../../lib/musicVideo/musicVideoMediumPlan.js';
import { buildMixedMediaDocumentPrompt, extractCodeSections } from '../../codeAnimation/prompt.js';
import { buildCodeTimeline, buildSongDocument, paletteFromProject } from './codeTimeline.js';
import { isOllamaBackedProvider } from '../../../lib/aiToolkit/internal/ollamaBacked.js';
import { isLocalInstanceEndpoint } from '../../../lib/localEndpoint.js';
import { castAndSetsCodeContext, runModel, styleLinesFor } from './codeGeneration.js';
import { resolveMusicVideoLlm } from '../llmRoute.js';
import { getProject } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { buildDocumentData, documentAspect, documentRenderClock, documentSongDuration, DOCUMENT_FRAME_SIZES, resolveSceneMedia } from './documentRender.js';
import { acceptGeneratedDocument, readDocumentFiles, resolveDocumentFile, stageGeneratedDocument } from './compositionDocument.js';
import { songTakeRef } from '../../../lib/musicVideo/musicVideoSongSource.js';

const fail = (message, code = 'COMPOSITION_AUTHORING_INVALID', status = 422) => new ServerError(message, { code, status });
const queueAuthoring = createKeyCachedQueue();
const FORBIDDEN_GLOBALS = new Set(['window', 'document', 'globalThis', 'self', 'fetch', 'XMLHttpRequest', 'WebSocket',
  'Date', 'performance', 'crypto', 'Function', 'eval', 'setTimeout', 'setInterval', 'requestAnimationFrame']);

const require = createRequire(import.meta.url);

function hasUnsafeReference(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasUnsafeReference);
  if (node.type === 'Identifier' && FORBIDDEN_GLOBALS.has(node.name)) return true;
  if (node.type === 'MemberExpression' && node.object?.name === 'Math'
    && (node.property?.name === 'random' || node.property?.value === 'random')) return true;
  if (node.type === 'MemberExpression' && (node.property?.name === 'constructor' || node.property?.value === 'constructor')) return true;
  return Object.entries(node).some(([key, value]) => key !== 'loc' && key !== 'start' && key !== 'end' && hasUnsafeReference(value));
}

// Three's convenience random functions hide Math.random or module-level RNG
// state behind the namespace we supply. Track only that namespace and its
// static aliases, so unrelated local methods with these names remain usable.
function hasAmbientThreeRandom(fn) {
  const random = new Set(['randInt', 'randFloat', 'randFloatSpread', 'seededRandom', 'generateUUID']);
  const aliases = new Map([['ctx', new Set(['context'])]]);
  const nodes = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type) nodes.push(node);
    for (const [key, value] of Object.entries(node)) if (!['loc', 'start', 'end'].includes(key)) visit(value);
  };
  visit(fn.body);
  const property = (node) => node.computed ? node.property?.value : node.property?.name;
  const member = (kind, key) => kind === 'context' && key === 'THREE' ? 'three'
    : kind === 'three' && key === 'MathUtils' ? 'math'
      : kind === 'math' && random.has(key) ? 'random' : null;
  const resolve = (node) => {
    if (node?.type === 'Identifier') return aliases.get(node.name) || new Set();
    if (['MemberExpression', 'OptionalMemberExpression'].includes(node?.type)) {
      return new Set([...resolve(node.object)].map(kind => member(kind, property(node))).filter(Boolean));
    }
    return new Set();
  };
  const bind = (pattern, kinds) => {
    if (pattern?.type === 'Identifier') {
      const current = aliases.get(pattern.name) || new Set();
      for (const kind of kinds) current.add(kind);
      aliases.set(pattern.name, current);
    } else if (pattern?.type === 'ObjectPattern') {
      for (const field of pattern.properties) {
        if (field.type !== 'ObjectProperty') continue;
        const key = field.computed ? field.key.value : field.key.name || field.key.value;
        bind(field.value, new Set([...kinds].map(kind => member(kind, key)).filter(Boolean)));
      }
    }
  };
  const bindings = nodes.filter(node => node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression' && node.operator === '=');
  // A bounded fixed point also covers aliases assigned after their declaration.
  for (let pass = 0; pass <= bindings.length; pass++) {
    for (const node of bindings) bind(node.id || node.left, resolve(node.init || node.right));
  }
  return nodes.some(node => resolve(node).has('random'));
}

// Only an exact function declaration is embedded as a literal in generated.js.
// In particular, no model-supplied top-level statement ever runs in the page.
function checkedFunction(source) {
  // Say so plainly: an over-long section used to read as a determinism failure,
  // and the retry kept the length because it hunted for a banned call instead.
  if (typeof source === 'string' && source.length > MUSIC_VIDEO_CODE_SOURCE_MAX) {
    throw fail(`A section function is ${source.length} characters, over the ${MUSIC_VIDEO_CODE_SOURCE_MAX}-character limit. Return a shorter render function`, 'SECTION_SOURCE_TOO_LONG');
  }
  if (!isDeterministicCodeSource(source)) throw fail('A section contains a networked or non-deterministic call', 'NONDETERMINISTIC_SECTION');
  let body;
  const { parse } = require('@babel/parser');
  try { body = parse(source, { sourceType: 'script' }).program.body; }
  catch { throw fail('A section function has invalid JavaScript', 'INVALID_SECTION_SOURCE'); }
  const fn = body[0];
  if (body.length !== 1 || fn?.type !== 'FunctionDeclaration' || fn.id?.name !== 'render' || fn.async || fn.generator
    || fn.params.length !== 2 || fn.params[0]?.name !== 'ctx' || fn.params[1]?.name !== 'env') {
    throw fail('Return exactly function render(ctx, env) for each section', 'INVALID_SECTION_SOURCE');
  }
  if (hasAmbientThreeRandom(fn)) throw fail('Three.js MathUtils random helpers depend on ambient state. Use deterministic arithmetic from env.t or env.frame instead.', 'NONDETERMINISTIC_SECTION');
  if (hasUnsafeReference(fn.body)) throw fail('A section must use only its drawing context and song-time inputs', 'NONDETERMINISTIC_SECTION');
  return source;
}

// The full grammar rides in the shared style contract so every section and every
// Regenerate-section call reads the same medium rules. An id this build does not
// know (a newer peer's catalog) is skipped rather than failing generation.
function styleGrammarLines(project) {
  const id = project.composition?.styleGrammarId;
  if (!id || !getFilmStyleGrammar(id)) return [];
  return ['FILM STYLE GRAMMAR (medium rules; the approved palette and the lyric-readability rules always win over any colour or type it implies):', renderFilmStyleGrammarPrompt(id)];
}

export function basisFor(project, includeEvents = true) {
  // These are all inputs that can change which pixels or authoring directions
  // a section means. A new candidate cannot publish across such an edit.
  const input = {
    mediaMode: musicVideoMediaMode(project),
    authoringRenderer: musicVideoDocumentRenderer(project),
    name: project.name || null,
    ...(project.marks?.length ? { marks: project.marks } : {}),
    productionDraft: project.productionReview?.draft || null,
    treatment: project.treatment || null,
    productionPolicy: project.productionPolicy || null,
    visualSpec: project.visualSpec || null,
    concept: project.concept || null,
    trackId: project.trackId || null,
    ...songTakeRef(project),
    uploadedAudioFilename: project.uploadedAudioFilename || null,
    audioAnalysis: project.audioAnalysis || null,
    ...(typeof project.lyricOverlayEnabled === 'boolean' ? { lyricOverlayEnabled: project.lyricOverlayEnabled } : {}),
    lyricCues: project.lyricCues || null,
    lyricMarkers: project.lyricMarkers || null,
    scenes: project.scenes || [],
    compositionStyle: project.composition?.style || { color: '#ffffff', font: 'sans' },
    // Present only when chosen, so a project without one keeps its existing basis (#10254).
    ...(project.composition?.styleGrammarId ? { styleGrammarId: project.composition.styleGrammarId } : {}),
    ...(includeEvents ? { eventInputs: eventInputs(project) } : {}),
  };
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

const eventInputs = (project) => ({
  narrativeEvents: project.composition?.narrativeEvents || [],
  reactiveSections: project.composition?.reactiveSections || [],
});

function importedBasisMatch(project, manifest, kind, current) {
  const entries = project.bundleImport?.documentBasis;
  return Array.isArray(entries) && entries.some(entry => entry && entry.sourceBasis === manifest.basis
    && entry.sourceStructuralBasis === (manifest.structuralBasis || null) && entry[kind] === current);
}

export function matchesBasis(project, manifest) {
  if (!manifest.structuralBasis) {
    const inputs = eventInputs(project);
    if (inputs.narrativeEvents.length || inputs.reactiveSections.length) return false;
  }
  const current = basisFor(project, !!manifest.structuralBasis);
  return manifest.basis === current || importedBasisMatch(project, manifest, 'targetBasis', current);
}

export function matchesStructuralBasis(project, manifest) {
  const current = basisFor(project, false);
  return (manifest.structuralBasis || manifest.basis) === current || importedBasisMatch(project, manifest, 'targetStructuralBasis', current);
}

function affectedEventSections(before, after) {
  const changedSpans = [];
  const oldEvents = new Map((before.narrativeEvents || []).map((event) => [event.id, event]));
  const newEvents = new Map((after.narrativeEvents || []).map((event) => [event.id, event]));
  for (const id of new Set([...oldEvents.keys(), ...newEvents.keys()])) {
    const old = oldEvents.get(id); const next = newEvents.get(id);
    if (JSON.stringify(old) !== JSON.stringify(next)) changedSpans.push(...[old, next].filter(Boolean));
  }
  return after.sections.filter((section) => {
    const oldGain = (before.reactiveSections || []).find((entry) => entry.sectionId === section.id);
    const nextGain = (after.reactiveSections || []).find((entry) => entry.sectionId === section.id);
    return JSON.stringify(oldGain) !== JSON.stringify(nextGain)
      || changedSpans.some((event) => event.startSec < section.endSec && event.endSec > section.startSec);
  }).map((section) => section.id);
}

async function authoringContext(project, authoredTimeline) {
  assertMusicVideoMediaSelections(project);
  if (musicVideoDocumentRenderer(project) === 'three' && (project.scenes || []).some((scene) => scene.referenceImageId || scene.videoHistoryId)) throw fail('Generated Three.js worlds currently use geometry only. Use Canvas or import a document to compose selected media.', 'COMPOSITION_RENDERER_MEDIA_UNSUPPORTED');
  const plan = summarizeMusicVideoMediumPlan(project);
  if (plan.strategy === 'code-first' && plan.blocked) {
    throw fail(plan.unresolved.filter((item) => item.blocking).map((item) => item.message).join(' '), 'COMPOSITION_MEDIUM_PLAN_INCOMPLETE');
  }
  const duration = documentSongDuration(project);
  const timeline = authoredTimeline || buildCodeTimeline(project);
  if (!duration || !timeline.sections.length || timeline.durationSec > duration + 1 / 24) {
    throw fail('Analyze a song of at most 15 minutes and time its sections before generating a composition', 'NO_TIMELINE');
  }
  const song = {
    ...buildSongDocument(project, timeline),
    featureNames: Object.keys(project.audioAnalysis?.features || {}).slice(0, 40),
  };
  const { loadHistory } = await import('../../videoGen/history.js');
  const history = (project.scenes || []).some((scene) => scene.videoHistoryId) ? await loadHistory() : [];
  const media = await resolveSceneMedia(project, { history, strictLayers: true });
  const frame = DOCUMENT_FRAME_SIZES[documentAspect(project)];
  const data = buildDocumentData(project, { media, frame, clock: documentRenderClock(duration), songDurationSec: duration, generated: true });
  Object.assign(song, { narrativeEvents: data.song.narrativeEvents, reactiveSections: data.song.reactiveSections });
  const scenes = data.scenes.map((scene) => {
    const original = project.scenes.find((entry) => entry.sceneId === scene.sceneId);
    const wanted = scene.visualLayer === 'still' ? 'image' : scene.visualLayer === 'footage' ? 'video' : null;
    if (wanted && (scene.startSec == null || scene.endSec == null || scene.media?.kind !== wanted)) {
      throw fail(`Scene ${scene.sceneId} needs a timed, selected ${wanted === 'video' ? 'clip' : 'still'} already available on this machine`, 'COMPOSITION_MEDIA_MISSING');
    }
    return {
      sceneId: scene.sceneId, label: scene.label, startSec: scene.startSec, endSec: scene.endSec,
      visualLayer: scene.visualLayer, visualIntent: scene.visualIntent,
      direction: (project.treatment?.shotDirections || []).find((direction) => direction.sceneId === scene.sceneId) || scene.direction,
      assetId: scene.media?.kind === 'video' ? original.videoHistoryId : scene.media?.kind === 'image' ? original.referenceImageId : null,
      mediaKind: scene.media?.kind || null,
      inSec: scene.media?.inSec ?? null, outSec: scene.media?.outSec ?? null,
    };
  });
  const marks = (project.marks || []).map(({ id, name }) => ({ id, name, geometry: data.marks[id] }));
  return { song, scenes, marks, basis: basisFor(project), structuralBasis: basisFor(project, false), palette: paletteFromProject(project) };
}

// Local models can spend the stream-stall window evaluating a huge prompt (#10515).
// CLI authors also need bounded work: a whole-song answer can hit the model's output
// limit repeatedly before the CLI prints its final response. Use the same checkpointed
// section batches for both, with a separate budget for the CLI transport.
export const LOCAL_PROMPT_BUDGET_CHARS = 100_000;
export const CLI_PROMPT_BUDGET_CHARS = 120_000;

// The scenes overlapping any of `sections` (all of them when every section is listed).
function batchScenes(scenes, sections) {
  return (scenes || []).filter((scene) => !Number.isFinite(scene.startSec) || !Number.isFinite(scene.endSec)
    || sections.some((section) => scene.startSec < section.endSec && scene.endSec > section.startSec));
}

const isLocalProvider = (provider) => isOllamaBackedProvider(provider) || isLocalInstanceEndpoint(provider?.endpoint);

// Greedily pack consecutive section ids into batches whose prompt stays within budget.
function batchSectionIds(ids, promptFor, budget) {
  const batches = [];
  let current = [];
  for (const id of ids) {
    const next = [...current, id];
    const size = promptFor(next).length;
    if (current.length && size > budget) { batches.push(current); current = [id]; } else current = next;
  }
  if (current.length) batches.push(current);
  for (const batch of batches) {
    const size = promptFor(batch).length;
    if (size > budget) throw fail(`The authoring prompt for section ${batch.join(', ')} is ${size} characters, over the ${budget}-character authoring budget. Trim the treatment, cast or style context, or choose another provider.`, 'COMPOSITION_PROMPT_TOO_LARGE');
  }
  return batches;
}

// The requested section functions a response carries (possibly fewer than asked for). With
// `lenient`, a section that fails its source check is left out (with its reason in
// `rejected`, to be retried) instead of failing the whole answer.
function returnedSections(text, ids, { lenient = false, rejected = null } = {}) {
  const wanted = new Set(ids);
  const accepted = new Map();
  for (const entry of extractCodeSections(text)) {
    if (!wanted.has(entry.id) || accepted.has(entry.id)) continue;
    try {
      accepted.set(entry.id, checkedFunction(entry.source));
    } catch (err) {
      if (!lenient) throw err;
      rejected?.set(entry.id, err.message);
      console.warn(`⚠️ Music-video document: section ${entry.id} failed its source check (${err.message}); retrying it on its own`);
    }
  }
  return accepted;
}

function acceptedSections(text, ids) {
  const accepted = returnedSections(text, ids);
  if (accepted.size !== new Set(ids).size) {
    throw fail(`The authoring model returned ${accepted.size} of ${new Set(ids).size} required section functions`, 'MISSING_SECTION_SOURCE');
  }
  return accepted;
}

const currentDocument = (project) => project.composition?.documentDraft || project.composition?.document;

async function readGeneratedManifest(file) {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.sections) || !manifest.basis) throw fail('The generated document manifest is invalid');
  return manifest;
}

async function priorManifest(project) {
  const pointer = currentDocument(project);
  if (pointer?.source?.kind !== 'generated') throw fail('Generate a mixed-media document before revising a section', 'NO_GENERATED_DOCUMENT', 409);
  const files = await readDocumentFiles({ ...project, composition: { ...project.composition, document: pointer } }, { requireLyricVisibility: false, requireSelectedEffects: false });
  const file = files.get('manifest.json');
  if (!file) throw fail('The generated document manifest is missing', 'COMPOSITION_DOCUMENT_MISSING', 409);
  const manifest = await readGeneratedManifest(file.abs);
  if (manifest.baseDocumentDirectory) manifest.baseDocumentDirectory = project.bundleImport?.documentAliases?.[manifest.baseDocumentDirectory] || manifest.baseDocumentDirectory;
  return { pointer, manifest };
}

// A section regenerate or event revision edits the current generated candidate; refuse
// before any provider work once the plan, the active document or the candidate moved.
async function loadRevisionBase(project, context, { sectionId, eventRevision, expectedDraft }) {
  if (!sectionId && !eventRevision) return null;
  const prior = await priorManifest(project);
  if (eventRevision ? !matchesStructuralBasis(project, prior.manifest) : !matchesBasis(project, prior.manifest)) throw fail('The treatment or selected media changed — generate a fresh document', 'COMPOSITION_DRAFT_STALE', 409);
  if (project.composition?.documentDraft
    && (project.composition?.document?.directory || null) !== (prior.manifest.baseDocumentDirectory || null)) {
    throw fail('The selected document changed — generate a fresh candidate', 'COMPOSITION_DRAFT_STALE', 409);
  }
  if (sectionId && !prior.manifest.sections.some((section) => section.id === sectionId)) throw fail('Section not found in the generated document', 'SECTION_NOT_FOUND', 404);
  if (expectedDraft !== prior.pointer.directory) throw fail('The candidate changed — review it again', 'COMPOSITION_DRAFT_STALE', 409);
  return prior;
}

function requestedSectionIds(context, prior, { sectionId, eventRevision }) {
  if (eventRevision) return affectedEventSections(prior.manifest.song, context.song);
  return sectionId ? [sectionId] : context.song.sections.map((section) => section.id);
}

// Revisions keep the candidate's style contract so a regenerated section matches its neighbors.
async function sharedStyleFor(project, context, prior) {
  if (prior?.manifest.sharedStyle) return prior.manifest.sharedStyle;
  const { treatment } = project;
  return {
    palette: context.palette,
    treatment: { brief: treatment?.brief || null, motifs: treatment?.arc?.motifs || [], arc: treatment?.arc?.beats || [], styleLook: treatment?.styleLook || null },
    visualSpec: project.visualSpec || null,
    styleLines: [...await styleLinesFor(project), ...styleGrammarLines(project)],
    ...(project.composition?.styleGrammarId ? { styleGrammarId: project.composition.styleGrammarId } : {}),
  };
}

// Sections a failed batched attempt accepted for this exact basis; another basis restores nothing.
async function readAuthoringCheckpoint(stagingPath, stagingBasis, ids) {
  const checkpoint = await readJSONFileStrict(stagingPath, null, { logError: false });
  if (!checkpoint.ok) throw fail('The saved authoring checkpoint could not be read', 'COMPOSITION_CHECKPOINT_INVALID', 409);
  const staged = checkpoint.value;
  if (staged && staged.version !== 1) throw fail('The saved authoring checkpoint has an unsupported version', 'COMPOSITION_CHECKPOINT_INVALID', 409);
  if (staged?.basis !== stagingBasis) return { sections: [], run: undefined };
  if (!Array.isArray(staged.sections) || (staged.sections.length && !staged.run?.providerId)) {
    throw fail('The saved authoring checkpoint is invalid', 'COMPOSITION_CHECKPOINT_INVALID', 409);
  }
  return {
    sections: staged.sections.filter(({ id }) => ids.includes(id)).map(({ id, source }) => [id, checkedFunction(source)]),
    run: staged.run,
  };
}

// Revising an unaccepted candidate keeps comparing against the song its first revision started from.
function revisionHistory(prior, revisingDraft) {
  if (!prior) return { changedSectionIds: [], beforeSong: null };
  if (!revisingDraft) return { changedSectionIds: [], beforeSong: prior.manifest.song };
  return { changedSectionIds: prior.manifest.changedSectionIds || [], beforeSong: prior.manifest.beforeSong || prior.manifest.song };
}

function buildGeneratedManifest(project, context, prior, { ids, sharedStyle, updated, run }) {
  const merged = new Map((prior?.manifest.sections || []).map((section) => [section.id, section.source]));
  for (const [id, source] of updated) merged.set(id, source);
  const history = revisionHistory(prior, project.composition?.documentDraft);
  return {
    version: 1, renderer: musicVideoDocumentRenderer(project), mediaMode: musicVideoMediaMode(project), basis: context.basis, structuralBasis: context.structuralBasis, baseDocumentDirectory: project.composition?.document?.directory || null,
    changedSectionIds: [...new Set([...history.changedSectionIds, ...ids])],
    beforeSong: history.beforeSong,
    sharedStyle, song: context.song, palette: context.palette,
    scenes: context.scenes,
    sections: context.song.sections.map(({ id }) => ({ id, source: merged.get(id) })),
    providerId: run.providerId, model: run.model,
  };
}

async function runAuthoring(projectId, { providerId, model, effort, startedBy, sectionId = null, eventRevision = false, expectedDraft = null, note, feedback = '', beforeSubmit = null, verifyCurrent = () => {}, promptBudgetChars = null } = {}, owner = null) {
  const read = owner?.read || requireProject;
  const assertReady = project => { if (!owner) assertProductionApproval(project, 'storyboard', { startedBy }); };
  const project = await read(projectId);
  assertReady(project);
  const context = await authoringContext(project, owner?.timeline);
  const prior = await loadRevisionBase(project, context, { sectionId, eventRevision, expectedDraft });
  const ids = requestedSectionIds(context, prior, { sectionId, eventRevision });
  if (!ids.length) throw fail('No narrative event or section gain changes to revise', 'NO_EVENT_CHANGES', 409);
  const parent = currentDocument(project);
  // Full regeneration can revise a stale version. Read its authored functions
  // directly since the previous document need not satisfy today's media rules.
  const currentManifest = note ? prior?.manifest || (parent?.source?.kind === 'generated'
    ? await readGeneratedManifest(await resolveDocumentFile({ ...project, composition: { ...project.composition, document: parent } }, 'manifest.json'))
    : null) : null;
  const sharedStyle = await sharedStyleFor(project, context, prior);
  const promptFor = (batchIds) => {
    const sections = context.song.sections.filter((section) => batchIds.includes(section.id));
    // Section regenerates and partial batches need only their overlapping scenes and shots.
    // A whole-song request retains all of its direction context.
    const scoped = Boolean(sectionId) || batchIds.length < ids.length;
    const scenes = scoped ? batchScenes(context.scenes, sections) : context.scenes;
    return buildMixedMediaDocumentPrompt({
      renderer: musicVideoDocumentRenderer(project), mediaMode: musicVideoMediaMode(project),
      marks: context.marks.map(({ id, name, geometry }) => ({ id, name, bounds: geometry.bounds })),
      title: project.name, song: { ...context.song, sections }, palette: context.palette, treatment: project.treatment,
      visualSpec: project.visualSpec, scenes, styleLines: sharedStyle.styleLines,
      note, currentSections: currentManifest?.sections.filter(({ id }) => batchIds.includes(id)),
      onlySectionId: sectionId, sharedStyle, directionContext: castAndSetsCodeContext(project, scoped ? { sceneIds: scenes.map((scene) => scene.sceneId), sections } : {}),
    }) + `\n\nSize limit: each section's render function source must be at most ${MUSIC_VIDEO_CODE_SOURCE_MAX} characters; longer sections are rejected.`;
  };
  const withFeedback = (prompt) => (feedback ? `${prompt}\n\nReview findings for this section (retain the approved medium and selected assets; never invent a footage fallback):\n${feedback}` : prompt);
  const guardedBeforeSubmit = async (submission) => {
    const current = await (owner ? read(projectId) : getProject(projectId));
    assertReady(current);
    verifyCurrent(current);
    if (basisFor(current) !== context.basis) throw fail('The approved plan changed before authoring', 'COMPOSITION_DRAFT_STALE', 409);
    await beforeSubmit?.(submission);
  };
  const runBatch = async (prompt) => {
    try {
      const execute = before => runModel({ providerId, model, effort, automation: project.automation, prompt, source: 'music-video-document',
        beforeSubmit: before ? async (submission) => { await guardedBeforeSubmit(submission); await before(submission); } : guardedBeforeSubmit });
      return owner ? await owner.runModel(execute) : await execute();
    } catch (err) {
      if (/timed out/i.test(err?.message || '') && !/prompt was \d+ characters/.test(err.message)) err.message += ` (prompt was ${withCreativeLatitude(prompt).length} characters)`;
      throw err;
    }
  };
  // Resolve the provider only when there is something to split, so single-section runs are unchanged.
  const fullPrompt = withFeedback(promptFor(ids));
  const fullSize = withCreativeLatitude(fullPrompt).length;
  const resolved = ids.length > 1 && fullSize > (promptBudgetChars ?? LOCAL_PROMPT_BUDGET_CHARS)
    ? await resolveMusicVideoLlm({ providerId, model, effort, automation: project.automation, stage: 'authoring' }) : null;
  const local = resolved && isLocalProvider(resolved.provider);
  const batchBudget = promptBudgetChars ?? (local ? LOCAL_PROMPT_BUDGET_CHARS : CLI_PROMPT_BUDGET_CHARS);
  const batches = resolved && (local || resolved.provider?.type === 'cli') && fullSize > batchBudget
    ? batchSectionIds(ids, (batchIds) => withCreativeLatitude(withFeedback(promptFor(batchIds))), batchBudget) : null;
  // Regenerable, machine-local runtime checkpoint, separate from published documents.
  // Include the exact prompt as well as the project basis: approved cast/style inputs
  // and review feedback can change without changing the structural timeline.
  const stagingPath = join(PATHS.data, 'cache', `${owner?.namespace || 'music-video'}-authoring`, `${project.id}.json`);
  const stagingBasis = createHash('sha256').update(JSON.stringify({
    basis: context.basis, prompt: fullPrompt, route: resolved?.route,
    active: project.composition?.document?.directory || null,
    draft: project.composition?.documentDraft?.directory || null,
  })).digest('hex');
  const updated = new Map();
  let run;
  // Replaced with a checkpoint writer for batched runs.
  let persist = async () => {};
  // Keep what an answer got right, then ask once more for each missing or rejected section
  // on its own, telling the model why (a local model often drops a section, breaks the JSON
  // of a multi-section answer, or reaches for Math.random despite the rules).
  const takeAnswer = async (askedIds) => {
    const rejected = new Map();
    let returned = returnedSections(run.text, askedIds, { lenient: true, rejected });
    // An answer with no usable section at all (a refusal, a truncated stream, prose, tool-call
    // markup from a model that tried to build the answer in files) gets one
    // retry of the same request, not one call per section.
    if (!returned.size && !rejected.size && askedIds.length > 1) {
      console.log(`🎬 Music-video document: no usable section in the answer for ${askedIds.join(', ')}; asking once more`);
      run = await runBatch(`${withFeedback(promptFor(askedIds))}\n\nYour previous answer contained no usable section functions. Files and tool calls are not read: return every requested section in this reply as the JSON described above.`);
      returned = returnedSections(run.text, askedIds, { lenient: true, rejected });
      // Still nothing: fail now rather than fan out a call per section.
      if (!returned.size) acceptedSections(run.text, askedIds);
    }
    for (const [id, source] of returned) updated.set(id, source);
    // Save valid sections before retrying a missing/invalid one, so a failed
    // single-section repair cannot discard the rest of this accepted batch.
    await persist();
    for (const id of askedIds.filter((sectionId) => !returned.has(sectionId))) {
      const reason = rejected.get(id) || 'it was missing from the answer or its JSON did not parse';
      console.log(`🎬 Music-video document: re-authoring section ${id} on its own (${reason})`);
      run = await runBatch(`${withFeedback(promptFor([id]))}\n\nYour previous answer for section ${JSON.stringify(id)} was rejected: ${reason}. Return that one section again, corrected, keeping every determinism rule above.`);
      for (const [sectionId, source] of acceptedSections(run.text, [id])) updated.set(sectionId, source);
      await persist();
    }
  };
  if (batches) {
    const restored = await readAuthoringCheckpoint(stagingPath, stagingBasis, ids);
    for (const [id, source] of restored.sections) updated.set(id, source);
    run = restored.run;
    const saveProgress = () => atomicWrite(stagingPath, {
      version: 1, basis: stagingBasis,
      sections: [...updated].map(([id, source]) => ({ id, source })),
      run: run ? { providerId: run.providerId, model: run.model } : null,
    });
    persist = saveProgress;
    // Replace a checkpoint from another basis before any new provider work.
    await saveProgress();
    console.log(`🎬 Music-video document prompt is ${fullSize} chars; authoring ${ids.length} sections in ${batches.length} batches (${updated.size} staged)`);
    if (updated.size === ids.length) {
      // Publication still needs the production caller's reservation/current-step guard
      // when a previous attempt finished authoring but failed before staging the document.
      await guardedBeforeSubmit({ provider: resolved.provider, model: resolved.selectedModel });
    }
    for (const batch of batches) {
      const remaining = batch.filter((id) => !updated.has(id));
      if (!remaining.length) continue;
      run = await runBatch(withFeedback(promptFor(remaining)));
      await takeAnswer(remaining);
    }
  } else {
    run = await runBatch(fullPrompt);
    await takeAnswer(ids);
  }
  const manifest = buildGeneratedManifest(project, context, prior, { ids, sharedStyle, updated, run });
  const active = project.composition?.document?.directory || null;
  const draft = project.composition?.documentDraft?.directory || null;
  const result = await stageGeneratedDocument(projectId, await generatedDocumentFiles(manifest, context.marks), {
    renderer: manifest.renderer, owner,
    revisionNotes: parent?.revisionNotes,
    revisionNote: note ? {
      note, parentDirectory: parent?.directory || null,
      sections: context.song.sections.filter(({ id }) => ids.includes(id)).map(({ id, label, startSec }) => ({ id, label: label || null, startSec })),
      providerId: run.providerId ?? null, model: run.model ?? null,
    } : null,
    verifyCurrent: (current) => {
      assertReady(current);
      verifyCurrent(current);
      if (basisFor(current) !== context.basis || (current.composition?.document?.directory || null) !== active
        || (current.composition?.documentDraft?.directory || null) !== draft) {
        throw fail('The project or candidate changed during generation — review the current state and retry', 'COMPOSITION_DRAFT_STALE', 409);
      }
    },
  });
  await rmGuarded(stagingPath, { force: true }).catch((err) => {
    console.warn(`⚠️ Music-video authoring checkpoint cleanup failed: ${err.message}`);
  });
  return { ...result, providerId: run.providerId, model: run.model };
}

export const generateMixedMediaDocument = (projectId, input = {}) => queueAuthoring(projectId, () => runAuthoring(projectId, input));
export const generateDirectorDocument = (projectId, input, owner) => queueAuthoring(`${owner.namespace}/${projectId}`, () => runAuthoring(projectId, input, owner));
export const regenerateMixedMediaSection = (projectId, sectionId, input = {}) => queueAuthoring(projectId, () => runAuthoring(projectId, { ...input, sectionId }));
export const reviseMixedMediaEvents = (projectId, input = {}) => queueAuthoring(projectId, () => runAuthoring(projectId, { ...input, eventRevision: true }));

export async function acceptMixedMediaDocument(projectId, directory, { verifyCurrent = () => {} } = {}) {
  const project = await getProject(projectId);
  if (!project?.composition?.documentDraft || project.composition.documentDraft.directory !== directory) {
    throw fail('The composition candidate changed', 'COMPOSITION_DRAFT_STALE', 409);
  }
  const { manifest } = await priorManifest(project);
  return acceptGeneratedDocument(projectId, directory, {
    verifyCurrent: (current) => {
      verifyCurrent(current);
      if (!matchesBasis(current, manifest) || (current.composition?.document?.directory || null) !== (manifest.baseDocumentDirectory || null)) {
        throw fail('The treatment or selected media changed — generate a fresh document', 'COMPOSITION_DRAFT_STALE', 409);
      }
    },
  });
}

export async function readMixedMediaCandidate(projectId) {
  const project = await requireProject(projectId);
  if (!project.composition?.documentDraft && project.composition?.document?.source?.kind !== 'generated') return { candidate: null, source: null, sections: [] };
  const { pointer, manifest } = await priorManifest(project);
  const currentSong = buildSongDocument(project);
  const resolved = resolveNarrativeEvents(project, currentSong.sections, currentSong.fps);
  Object.assign(currentSong, { narrativeEvents: resolved.events, reactiveSections: project.composition?.reactiveSections || [] });
  return {
    candidate: project.composition?.documentDraft || null,
    source: pointer,
    sections: (manifest.song?.sections || []).map(({ id, label, startSec, endSec }) => ({ id, label, startSec, endSec })),
    providerId: manifest.providerId, model: manifest.model,
    eventRevisionAvailable: !resolved.unresolved.length && matchesStructuralBasis(project, manifest)
      && affectedEventSections(manifest.song, currentSong).length > 0,
    comparisons: (manifest.changedSectionIds || []).map((id) => ({
      sectionId: id,
      before: (manifest.beforeSong?.narrativeEvents || []).filter((event) => event.sectionId === id),
      after: (manifest.song?.narrativeEvents || []).filter((event) => event.sectionId === id),
    })),
    stale: !matchesBasis(project, manifest)
      || (Boolean(project.composition?.documentDraft)
        && (project.composition?.document?.directory || null) !== (manifest.baseDocumentDirectory || null)),
  };
}
