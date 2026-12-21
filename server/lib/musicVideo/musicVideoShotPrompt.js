/**
 * The model input for a Music Video shot's clip and its start and end frames (#11317): the director's
 * own text, then each block PortOS adds as a labeled addition the UI lists as a chip.
 *
 * Shared by the shot card (its "Sent to the model" view), the board's renders and the server's video
 * submit, so what the card shows is what the submit sends.
 *
 * A take that hears no audio is composed without the blocks it cannot use: no
 * project look (the reference frame already carries it, and a silent i2v model
 * acts style words out literally) and no lyric, word or onset timings. Nothing
 * is removed from the director's text.
 */
import { AUDIO_REACTIVE_PERFORMANCE_GUARD, CAST_LOCK_CLAUSE, CAST_LOCK_EMPTY_CLAUSE, CONTINUATION_HOLD_BREAK_CLAUSE, MULTI_PERFORMER_INDIVIDUALITY_CLAUSE, NON_VOCAL_MOUTH_LOCK_CLAUSE, isContinuationHandoffScene, MOTION_CONTINUITY_CLAUSE } from './musicVideoMotion.js';
import { musicVideoCreativeContext, musicVideoDirectorLook } from './musicVideoCreativeContext.js';
import { shotActionPrompt } from './musicVideoActionContract.js';
import { approximateMotionCues } from './musicVideoShotTiming.js';
import { productionMediumAddition } from './musicVideoProductionMedium.js';
import { peopleLightLine } from './musicVideoSnapshotLight.js';
import { falHearsAudioReference, getFalVideoModel } from '../falVideoModels.js';
import { storyboardPanelShotText } from '../storyboard/storyboardRecipe.js';
import { musicVideoSubjectScaleText } from './musicVideoSubjectScale.js';
import { activeMusicVideoSubjects, musicVideoReferenceSubjectIds } from './musicVideoCastSelection.js';
import { musicVideoConditioningReferences } from './musicVideoConditioning.js';
import { routeMapShotText } from './musicVideoRouteMaps.js';
import { screenTravelPromptText } from '../video/screenTravel.js';
import { cameraMoveAddition, shotViewText } from '../video/shotPromptViews.js';
import { sceneFramingScale, lyricOverlayOff, shotCameraContext, shotCameraRuleText, shotCameraStyle, shotSheetCharacterNames, shotSheetDrivesPrompt, shotSheetFocalSubject, shotSheetFramingConflicts, shotSheetPromptLines } from './musicVideoShotSheet.js';
import { shotFilmLook } from './musicVideoFilmLook.js';

/**
 * The project-wide visual direction: palette and camera rules from the visual
 * spec (#8965). Typography is excluded (#8992): it belongs to the composited
 * text layer, not to the image or video model's prompt.
 */
export function visualDirection(spec) {
  if (!spec) return '';
  return [
    spec.palette?.length ? `color palette ${spec.palette.join(' ')}` : '',
    spec.cameraRules?.trim() ? `camera: ${spec.cameraRules.trim()}` : '',
  ].filter(Boolean).join('; ');
}

/**
 * A storyboard-linked shot's direction: its panel's action, which the
 * storyboard sync keeps current on the shot (`visualIntent`). '' off a panel.
 */
export const storyboardShotDirection = (scene) => (scene?.panelId ? scene?.visualIntent?.trim() || '' : '');

/**
 * The one camera line a shot's prompt carries: the sheet's Camera line (who holds it, and the rule)
 * when the sheet drives the prompt, else the camera's rule block. `{ id, label, text }`, or null when
 * the shot names no camera. Mirrors the clip prompt's choice (sheet line, else rule chip) for the sequence take.
 */
export function shotCameraLine(project, scene) {
  const sheetLine = shotSheetPromptLines(project, scene).find((item) => item.id === 'shot-sheet-camera');
  if (sheetLine) return sheetLine;
  const text = shotCameraRuleText(project, scene);
  return text ? { id: 'camera-rule', label: 'Camera', text } : null;
}

/**
 * The director's text for a shot's clip: its own shot prompt, else its
 * storyboard panel's direction (read live, so it follows panel edits), else
 * its frame prompt.
 */
export const authoredShotPrompt = (scene) => shotViewText('clip', {
  motion: scene?.prompt?.trim() || storyboardShotDirection(scene),
  // A detail-built shot's frame prompt is the still's general prompt, so its clip never borrows it.
  frame: shotSheetDrivesPrompt(scene) ? '' : scene?.framePrompt,
});

/**
 * How every AI writer of a shot's prompts words them (planner, treatment, shot
 * sheet rewrite and tighten). A shot has a frame prompt (the start still) and a
 * clip prompt (what happens from that still); the video model already sees the
 * frame, so the clip prompt never redescribes it. Render time adds the look,
 * production bible, shot sheet, camera, route and references, so neither prompt
 * restates those. A revision rewrites to the same length instead of appending
 * fixes, so prompts don't grow with each review round.
 */
const PROMPT_WRITING_SHARED = 'Name people, places and cameras by name, and leave out what the shot\'s references, look, sheet, camera rule, camera move and route already carry (faces, wardrobe, props, set dressing, period, lighting rules). When revising, rewrite the whole prompt to this length; never append rules to it.';
export const FRAME_PROMPT_WRITING = `Write the frame prompt as one still picture in one to three plain sentences, about 50 words at most: who is in frame and where, their pose and the framing. No motion. Stage the state before the action. Preserve relative scale. For an insert, show whose body part or prop it is. Describe surfaces literally so a later transformation does not appear early. An in-world camera's holder may show at the edge of frame. ${PROMPT_WRITING_SHARED}`;
export const CLIP_PROMPT_WRITING = `Write the clip prompt in one to three plain sentences, about 50 words at most: one main action, what moves and which way, what the camera does and how the shot ends. Keep attachments and contact points physically consistent. Choose a view that shows the direction of travel against a fixed landmark. Let any reaction follow its visible trigger. It starts from the frame, so never repeat what the frame prompt already shows. ${PROMPT_WRITING_SHARED}`;

const addition = (id, label, text) => {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed ? { id, label, text: trimmed } : null;
};

// The note on the slot's last take (musicVideoTakeNote.js), after any run repair notes.
const takeNoteAddition = (note) => {
  const text = typeof note === 'string' ? note.trim() : '';
  return addition('take-note', 'Note on the last take', text ? `Change from the previous take: ${text}` : '');
};

// A shot's own words that bring someone into frame: a cast lock would contradict them.
const ENTRANCE_WORDS = /\b(?:enters?|entering|entered|arrives?|arriving|walks? (?:in|into|onto)|steps? (?:in|into|onto)|joins?|joining|emerges?|emerging|crowds?|passers-?by|pedestrians?)\b/i;

function shotNamesAnEntrance(scene) {
  const contract = scene?.direction?.actionContract;
  const events = [...(contract?.actions || []), ...(contract?.reactions || [])].map((event) => `${event?.subject || ''} ${event?.description || ''}`);
  return [authoredShotPrompt(scene), scene?.direction?.motionClause, contract?.purpose, ...events]
    .some((part) => typeof part === 'string' && ENTRANCE_WORDS.test(part));
}

// People the shot's still shows or its sheet names (a cameo still counts as a subject).
const shotCharacterCount = (project, scene) => Math.max(shotSheetCharacterNames(project, scene).length,
  (shotSubjects(project, scene) || []).filter((subject) => subject?.kind === 'character').length);

/**
 * The cast-lock clause (#24712) for a clip: who may be in frame. A shot with no
 * cast and no cameo gets "no people"; otherwise only the people in the opening
 * frame. '' when the shot's own words bring someone in. The mouth lock's count.
 */
export function castLockClause(project, scene) {
  if (shotNamesAnEntrance(scene)) return '';
  return shotCharacterCount(project, scene) === 0 && !scene?.cameoId ? CAST_LOCK_EMPTY_CLAUSE : CAST_LOCK_CLAUSE;
}

/**
 * The one cast-lock clause for a run of shots sent as one take: nobody for a
 * run with no cast, none at all when any shot's own words bring someone in.
 */
export function castLockClauseForShots(project, shots) {
  const clauses = [].concat(shots).map((scene) => castLockClause(project, scene));
  if (!clauses.length || clauses.includes('')) return '';
  return clauses.every((clause) => clause === CAST_LOCK_EMPTY_CLAUSE) ? CAST_LOCK_EMPTY_CLAUSE : CAST_LOCK_CLAUSE;
}

// Words the project style uses for texture the finishing look adds itself.
// Stripped from that added style block only, never from the director's own prompt.
const BAKED_FINISH_WORDS = /\b(?:grainy|grains?|vhs-c|vhs|tracking noise|tracking bands|scan ?lines|tape noise|tape artifacts)\b/gi;
const CLEAN_FRAME_LINE = 'Deliver a clean full-bleed photograph with no border, no rounded corners, no scan lines, no added grain, no light leaks and no tape artifacts. Finishing adds those afterwards.';

function finishingStyleText(style) {
  if (typeof style !== 'string') return '';
  return style
    .replace(BAKED_FINISH_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,.;:])(?:\s*[,.;:])+/g, '$1')
    .replace(/^[\s,.;:]+|[\s,.;:]+$/g, '')
    .trim();
}

const REGION_CLAUSE = /^keep the (upper third|center|lower third) of the frame/i;

/**
 * The baked direction clause to send. A scene rewrite marks `direction.stale`,
 * and nothing from that clause may reach the model until the treatment is
 * applied again. Otherwise drop only the segments the sheet or lyric overlay
 * has made untrue, and keep the rest.
 */
function directionClauseForPrompt(project, scene, clause) {
  if (typeof clause !== 'string' || !clause.trim()) return '';
  if (scene?.direction?.stale === true) return '';
  const focal = shotSheetFocalSubject(scene);
  const overlayOff = lyricOverlayOff(project);
  return clause.split('; ').filter((part) => {
    if (overlayOff && REGION_CLAUSE.test(part)) return false;
    if (/^focal subject:/i.test(part)) {
      if (focal === '') return false;
      if (typeof focal === 'string') {
        const named = part.slice(part.indexOf(':') + 1).trim().toLowerCase();
        const want = focal.toLowerCase();
        if (!named.includes(want) && !want.includes(named)) return false;
      }
    }
    if (/^framing:/i.test(part) && shotSheetFramingConflicts(scene, part.slice(part.indexOf(':') + 1).trim())) return false;
    return true;
  }).join('; ');
}

/**
 * What a reference model is told about the song slice it hears (and, where its
 * start frame is only a reference, that frame), in the names its prompt uses
 * for them; '' for a model that hears no audio reference.
 */
function audioReferencePrompt(modelId) {
  const model = getFalVideoModel(modelId);
  if (!falHearsAudioReference(model)) return '';
  const frame = model.image ? '' : `${model.referenceImages?.promptName || 'Image 1'} is the opening frame. `;
  return `${frame}${model.referenceAudio.promptName || 'Audio 1'} is the song playing under this shot: time the movement to its beat.`;
}

/**
 * The style addition for one shot, or for a run of shots sent as one prompt: the
 * camera's picture style in place of the project's when every shot has the same
 * non-empty one, else the project's.
 */
export function styleAddition(project, shots, { finishing = false } = {}) {
  const styles = [].concat(shots).map((scene) => shotCameraStyle(project, scene));
  const cameraStyle = styles.length && styles[0] && styles.every((style) => style === styles[0]) ? styles[0] : '';
  const style = cameraStyle || project?.concept?.style;
  return addition('project-style', cameraStyle ? 'Camera style' : 'Project style', finishing ? finishingStyleText(style) : style);
}

function shotObjectPrompt(project, scene) {
  const ids = scene?.shotSheet?.objectIds;
  if (!ids?.length) return null;
  const names = project?.concept?.subjects?.filter(subject => subject.kind === 'object' && ids.includes(subject.id)
    && !scene.omittedCatalogSubjectIds?.includes(subject.id)).map(subject => subject.name).filter(Boolean) || [];
  return names.length ? addition('shot-sheet-objects', 'Objects', `Objects in this shot: ${names.join(', ')}.`) : null;
}

function subjectsAfterShotOmissions(concept, scene) {
  const omitted = scene?.omittedCatalogSubjectIds;
  if (!omitted?.length || !Array.isArray(concept?.subjects)) return concept?.subjects;
  // Settle the cast first so omitting a chosen look cannot promote an unchosen alternate.
  return activeMusicVideoSubjects(concept).filter(subject => !omitted.includes(subject.id));
}

/**
 * `{ prompt, promptAdditions }` for one clip. `authored` is the director's text
 * (the shot card's box, or the scene's saved prompt). `asTyped` is the shot
 * card's Render, which adds no project look or treatment direction. `hears` is
 * whether the take hears song audio (lip-sync, supplied song audio or an
 * audio-reactive LoRA); `offsetSec` re-times the shot actions to a performance
 * take's padded song slice; `fixes` is an autonomous run's repair note and
 * `takeNote` the director's note on the clip slot's last take. `castLock`
 * false leaves out the "People in frame" addition (the shot card's chip).
 * `audioReferenceModelId` is the fal model of a music-driven take that hears
 * the song slice as a reference, which its prompt then names.
 */
function composeShotModelInput(project, scene, {
  authored = authoredShotPrompt(scene), asTyped = false, hears = false, backend = null,
  audioReactive = false, offsetSec = 0, fixes = '', takeNote = '', audioReferenceModelId = null, castLock = true,
} = {}) {
  const text = typeof authored === 'string' ? authored.trim() : '';
  // A local renderer animates a start frame that already shows who and where, and its text
  // encoder is short (LTX-2: 1024 Gemma tokens), so the production bible would overflow it.
  const bible = backend !== 'local';
  const concept = project?.concept;
  const clipConcept = concept && scene?.omittedCatalogSubjectIds?.length
    ? { ...concept, subjects: subjectsAfterShotOmissions(concept, scene) } : concept;
  const look = !asTyped && hears ? [
    styleAddition(project, scene),
    bible ? addition('creative-context', 'Production bible', musicVideoCreativeContext(clipConcept, { moodBoard: false, look: musicVideoDirectorLook(project), framingScale: sceneFramingScale(scene) })) : null,
    addition('visual-direction', 'Palette and camera rules', visualDirection(project?.visualSpec)),
  ] : [];
  const characters = asTyped ? 0 : shotCharacterCount(project, scene);
  const lipSync = scene?.shotMode === 'performance' && scene?.performanceStyle !== 'music';
  const activeSpeaker = String(scene?.direction?.actionContract?.activeSpeaker || '').trim();
  const direction = asTyped ? [] : [
    isContinuationHandoffScene(scene) ? addition('continuation-handoff', 'Continuation handoff', CONTINUATION_HOLD_BREAK_CLAUSE) : null,
    characters >= 2 ? addition('performer-individuality', 'Performer individuality', MULTI_PERFORMER_INDIVIDUALITY_CLAUSE) : null,
    characters >= 1 && !lipSync && !audioReactive && !activeSpeaker ? addition('mouth-lock', 'Mouth lock', NON_VOCAL_MOUTH_LOCK_CLAUSE) : null,
    addition('shot-direction', 'Shot direction', directionClauseForPrompt(project, scene, scene?.direction?.motionClause)),
    addition('lighting-continuity', 'Lighting continuity', MOTION_CONTINUITY_CLAUSE),
    productionMediumAddition(project),
  ];
  // A take that hears no audio cannot land a move on the downbeat; the shot card's camera stays as shown.
  const cameraSpec = !hears && !asTyped && scene?.camera?.onBeat ? { ...scene.camera, onBeat: false } : scene?.camera;
  const camera = cameraMoveAddition(cameraSpec, shotCameraContext(project, scene));
  // Where the shot is on a route map, so neighbouring shots keep one direction of travel.
  const route = addition('route-map', 'Route', routeMapShotText(project, scene));
  // #25030: the shot's own Screen travel, asked the other way when Mirror flips the clip in the render.
  const travel = addition('screen-travel', 'Screen travel', screenTravelPromptText(scene?.screenTravel, { mirrored: scene?.mirror === true }));
  const actions = addition('shot-actions', 'Shot actions', project ? shotActionPrompt(project, scene, { offsetSec, heard: hears }) : '');
  const noteAddition = takeNoteAddition(takeNote);
  // A typed prompt is sent as written; a sheet-driven shot has no typed text, so it keeps the cast lock.
  const castAddition = (asTyped && text) || audioReactive || !castLock ? null : addition('cast-lock', 'People in frame', castLockClause(project, scene));
  const tail = audioReactive
    ? [noteAddition, addition('audio-reactive-guard', 'Audio-reactive guard', AUDIO_REACTIVE_PERFORMANCE_GUARD)]
    : [
      castAddition,
      addition('audio-reference', 'Song audio reference', audioReferenceModelId ? audioReferencePrompt(audioReferenceModelId) : ''),
      addition('phrase-timing', 'Phrase timing (approximate)', backend === 'grok' ? approximateMotionCues(project?.phrases, scene?.startSec, scene?.endSec) : ''),
      addition('repair-notes', 'Repair notes', fixes ? `Fix these problems from the previous take while preserving the shot intent: ${fixes}` : ''),
      noteAddition,
    ];

  // A detail-built shot's details follow the director's motion text, each its own labeled part.
  const sheet = [...shotSheetPromptLines(project, scene), shotObjectPrompt(project, scene)].filter(Boolean);
  // The sheet's Camera line already carries the rule; a second Camera chip collides with it in the preview.
  const cameraRule = sheet.some((item) => item.id === 'shot-sheet-camera') ? null : addition('camera-rule', 'Camera', shotCameraRuleText(project, scene));
  const firstLine = [text, ...[...look, ...direction].filter(Boolean).map((item) => item.text)].filter(Boolean).join(', ');
  const body = [firstLine, ...sheet.map((item) => item.text), cameraRule?.text, camera?.text, route?.text, travel?.text, actions?.text].filter(Boolean).join('\n');
  // The tail's parts join with '. ', so the cast lock's own closing period is dropped.
  const prompt = [body, ...tail.filter(Boolean).map((item) => (item.id === 'cast-lock' ? item.text.replace(/\.$/, '') : item.text))].filter(Boolean).join('. ');
  return { prompt, promptAdditions: [...sheet, cameraRule, ...look, ...direction, camera, route, travel, actions, ...tail].filter(Boolean) };
}

/** A refine edit's wrapper around the director's instruction ("[instruction]" marks where it goes). */
const refineWrapper = (instruction, first = false) => `Edit the ${first ? 'first ' : ''}reference image: ${instruction}. Keep everything else exactly as it is: composition, framing, subject, lighting, color and film look.`;
const REWORK_FRAME = 'Start from the first reference image and rework it to match this prompt.';
const KEEP_REFERENCE = 'Keep the reference image\'s composition, subject and framing; change only what this prompt describes.';
// Sent when a refine or an end frame from a frame carries the shot's character or set references after that frame.
export const MUSIC_VIDEO_OTHER_REFERENCES_NOTE = 'The other reference images show the characters and places in this shot: keep their faces, hair and wardrobe as shown there.';

/**
 * The director's text for a shot's start or end frame. A sheet-built start
 * frame's text is its general prompt alone (its ingredients are composed in),
 * so it never borrows the motion prompt.
 */
export const authoredFramePromptText = (scene, slot = 'start') => (slot === 'end'
  ? scene?.endFramePrompt?.trim() || ''
  : shotViewText('frame', { frame: scene?.framePrompt, motion: shotSheetDrivesPrompt(scene) ? '' : scene?.prompt }));

// Which panel id list names a subject of each kind.
const PANEL_SUBJECT_IDS = { character: 'castIds', place: 'environmentIds', object: 'objectIds' };

/**
 * The subjects a still describes (its production bible and scale lines): those
 * its references show (musicVideoReferenceSubjectIds), its picked set and cast
 * variant, and those its storyboard panel names. A place, object or person the
 * shot neither sends nor names is left out, so its description cannot pull it
 * into the frame. A subject no shot can attach (a director's text-only subject
 * with no catalog link or Cast & Sets asset) stays, as nothing else picks it.
 * `references` defaults to the shot's own conditioning set when the caller
 * does not know what it sends.
 */
function shotSubjects(project, scene, { panel = null, references } = {}) {
  const subjects = subjectsAfterShotOmissions(project?.concept, scene);
  if (!Array.isArray(subjects)) return subjects;
  const refs = Array.isArray(references) ? references : musicVideoConditioningReferences(project, scene, null, null, { panel });
  const ids = new Set(refs.flatMap((ref) => musicVideoReferenceSubjectIds(project, ref)));
  if (scene?.setReference?.subjectId) ids.add(scene.setReference.subjectId);
  for (const id of scene?.shotSheet?.objectIds || []) {
    if (subjects.some(subject => subject.kind === 'object' && subject.id === id)) ids.add(id);
  }
  const variant = scene?.characterVariant?.ingredientId;
  const checkedIn = new Set((project?.castAndSets?.catalogCheckin?.items || []).map((item) => item.subjectId));
  const attachable = (subject) => Boolean(subject?.ingredientId) || String(subject?.id || '').startsWith('cs-') || checkedIn.has(subject?.id);
  const inShot = (subject) => ids.has(subject.id) || (Boolean(subject.ingredientId)
    && (subject.ingredientId === variant || (panel?.[PANEL_SUBJECT_IDS[subject.kind]] || []).includes(subject.ingredientId)));
  return subjects.filter((subject) => !attachable(subject) || inShot(subject));
}

/**
 * Which reference image is whom, in send order. A still conditioned on
 * two people's sheets, a set plate and a prop sheet is otherwise left to guess
 * which face belongs to which person, and the character notes in the
 * production bible are abbreviated before they reach face and hair.
 * `references` are visual-spec references in the order the render sends them;
 * a null entry (a picked frame, an upload) keeps its position but says nothing.
 * The storyboard panel has its own note. Returns '' when no character, set or
 * prop or wardrobe reference is sent.
 */
function musicVideoReferenceMapText(references = []) {
  const lines = (Array.isArray(references) ? references : []).flatMap((ref, i) => {
    const n = i + 1;
    if (!ref || ref.panelArt) return [];
    const label = typeof ref.label === 'string' && ref.label.trim() ? ref.label : 'a reference';
    const note = typeof ref.note === 'string' ? ref.note : '';
    // A shared comparison sheet (musicVideoLinkedCastReferences `comparison`) shows two people side by side.
    const pair = ref.role === 'character' && Array.isArray(ref.comparison?.names) && ref.comparison.names.length > 1 ? ref.comparison : null;
    if (pair) {
      const who = pair.sides && pair.names.length === 2
        ? `${pair.names[0]} on its left half and ${pair.names[1]} on its right half`
        : `${pair.names.slice(0, -1).join(', ')} and ${pair.names.at(-1)}`;
      return [`Reference image ${n} is a comparison sheet of ${who}: these exact people side by side at their true relative height. Match each person's face, hair, skin, build and age exactly to their own figures on it; never blend one person's face with another's. It is a likeness sheet, not a layout: show only the people this shot calls for.`];
    }
    if (ref.role === 'character') {
      return [`Reference image ${n} is ${label}: this exact person. Match their face, hair, skin, build and age exactly${note ? ` (${note})` : ''}; never blend their face with anyone else's.`];
    }
    if (ref.role === 'subject') {
      return [`Reference image ${n} is a real photo of ${label}: the subject in the shot looks exactly like it (shape, proportions, coat or surface, colours and markings). Take only the subject, never its background, framing or light.`];
    }
    if (ref.role === 'set') return [`Reference image ${n} is the set reference "${label}": use its place, period and light.`];
    if (ref.role === 'blocking') return [`Reference image ${n} is the layout only ("${label}"): a flat grey model of this camera's view. Copy only where each person stands, which way they face and the camera angle; never copy its grey shapes, colours or look.`];
    if (ref.role === 'prop') return [`Reference image ${n} is the prop sheet: every object from it that appears in the shot looks exactly as shown there${note ? ` (${note})` : ''}. Never show the sheet itself, its captions or its backdrop.`];
    if (ref.role === 'wardrobe') return [`Reference image ${n} is the wardrobe sheet "${label}": dress the people exactly as shown there.`];
    return [];
  });
  return lines.join(' ');
}

const storyboardSketchNote = (position) => `Reference image ${position} is the storyboard sketch for this shot: copy its camera angle, framing and where each person is, and add no one it does not show. Take only its layout, not its sketch style.`;

/**
 * `{ prompt, promptAdditions }` for a shot's still: its start frame (`slot`
 * 'start') or style-break end frame ('end'). `fromFrame` is a render that
 * reworks a picked frame (the first reference image); `refine` makes `authored`
 * an edit instruction for that frame, wrapped and sent with nothing else.
 * `repairs` (plate mismatches) and `fixes` (a stills review's notes) are an
 * autonomous run's repair notes; `takeNote` is the director's note on the slot's
 * last take (all but a refine, which is an edit instruction). The frame text keeps the project look the
 * mood board's own style block joins later (imageGen/prepareParams.js).
 *
 * `panel` is the shot's live storyboard panel (a start frame from its prompt
 * only): its action stands in for an empty frame prompt, its shot picks and
 * the place of its sketch among the references (`panelReference`, 1-based,
 * 0 when not sent) lead the prompt, and the bible also names the subjects it
 * puts in frame.
 *
 * `references` are the sent references in send order (the reference map); the
 * bible and scale lines describe only the subjects they show (shotSubjects).
 * `subjectReferences` stands in for them there when send positions are unknown
 * (a peer-routed render). Neither given: the shot's own conditioning set.
 *
 * `sizes` is `{ [subjectId]: text }` (loadMusicVideoSubjectSizes): the real-world
 * heights and sizes of the shot's subjects, stated as their own addition.
 */
function composeFrameModelInput(project, scene, {
  slot = 'start', authored = authoredFramePromptText(scene, slot), fromFrame = false, refine = false,
  repairs = [], fixes = '', takeNote = '', otherReferences = 0, panel = null, panelReference = 0, references, subjectReferences, sizes = null,
} = {}) {
  const note = takeNoteAddition(takeNote);
  const others = otherReferences > 0 ? addition('other-references', 'Character references', MUSIC_VIDEO_OTHER_REFERENCES_NOTE) : null;
  const text = typeof authored === 'string' ? authored.trim() : '';
  // A refine or an end frame from the start frame says only what changes, so it needs text;
  // a planned shot with no seeded text still gets its look, frame clause and actions.
  if (!text && (refine || slot === 'end')) return { prompt: '', promptAdditions: [] };
  if (refine) {
    return { prompt: [refineWrapper(text, !!others), others?.text].filter(Boolean).join(' '),
      promptAdditions: [addition('edit-instructions', 'Edit instructions', refineWrapper('[instruction]', !!others)), others].filter(Boolean) };
  }
  if (slot === 'end' && fromFrame) {
    return { prompt: [`${text}. ${KEEP_REFERENCE}`, others?.text, note?.text].filter(Boolean).join(' '),
      promptAdditions: [addition('keep-reference', 'Keep the start frame', KEEP_REFERENCE), others, note].filter(Boolean) };
  }
  // A sheet-built still's ingredients follow its general prompt, each its own labeled part.
  // End frames omit those columns, so the camera rule is its own part there.
  const sheet = slot === 'start'
    ? [...shotSheetPromptLines(project, scene), shotObjectPrompt(project, scene)].filter(Boolean) : [];
  // End frames omit the sheet columns, so they still get the camera on its own.
  const cameraRule = sheet.some((item) => item.id === 'shot-sheet-camera') ? null : addition('camera-rule', 'Camera', shotCameraRuleText(project, scene));
  const shotText = [text, ...sheet.map((item) => item.text), cameraRule?.text].filter(Boolean).join('\n');
  const board = slot === 'start' && !fromFrame ? panel : null;
  const storyboard = board ? [
    shotText ? null : addition('storyboard-action', 'Storyboard action', board.action),
    addition('storyboard-shot', 'Storyboard shot', storyboardPanelShotText(board)),
    panelReference > 0 ? addition('storyboard-sketch', 'Storyboard sketch', storyboardSketchNote(panelReference)) : null,
  ].filter(Boolean) : [];
  const concept = project?.concept ? { ...project.concept, subjects: shotSubjects(project, scene, { panel: board, references: subjectReferences ?? references }) } : project?.concept;
  // A finishing look adds grain, gates and tape afterwards, so the still is asked for clean.
  const finishing = shotFilmLook(project, scene);
  const look = [
    addition('reference-map', 'Reference images', musicVideoReferenceMapText(references)),
    styleAddition(project, scene, { finishing: !!finishing }),
    finishing ? addition('clean-frame', 'Clean frame', CLEAN_FRAME_LINE) : null,
    addition('creative-context', 'Production bible', musicVideoCreativeContext(concept, { look: musicVideoDirectorLook(project), framingScale: sceneFramingScale(scene, board) })),
    addition('real-world-scale', 'Real-world scale', musicVideoSubjectScaleText(concept, sizes)),
    addition('route-map', 'Route', routeMapShotText(project, scene)),
    addition('visual-direction', 'Palette and camera rules', visualDirection(project?.visualSpec)),
    ...(slot === 'end' ? [] : [addition('frame-direction', 'Frame direction', directionClauseForPrompt(project, scene, scene?.direction?.frameClause))]),
    productionMediumAddition(project),
    addition('people-light', 'Lighting on people', peopleLightLine([shotCameraStyle(project, scene) || project?.concept?.style, musicVideoDirectorLook(project)])),
  ].filter(Boolean);
  const lookText = look.map((item) => item.text).join(', ');
  // The storyboard leads on its own lines, ahead of the long look blocks.
  // A camera rule is its own line too: the comma form is only a still with neither.
  const firstLine = storyboard.length || sheet.length || cameraRule
    ? [shotText, ...storyboard.map((item) => item.text), lookText].filter(Boolean).join('\n')
    : [text, lookText].filter(Boolean).join(', ');
  if (slot === 'end') return { prompt: [firstLine, note?.text].filter(Boolean).join('\n'), promptAdditions: [cameraRule, ...look, note].filter(Boolean) };
  const unmet = [...new Set(repairs)];
  const tail = [
    addition('shot-actions', 'Shot actions', project ? shotActionPrompt(project, scene, { frame: true }) : ''),
    fromFrame ? addition('rework-frame', 'Rework the picked frame', REWORK_FRAME) : null,
    addition('plate-repairs', 'Plate repairs', unmet.length ? `Repair these visible plate mismatches while preserving the shot intent:\n${unmet.join('\n')}` : ''),
    addition('repair-notes', 'Repair notes', fixes ? `Fix these visible problems from the previous still while preserving the shot intent:\n${fixes}` : ''),
    note,
  ].filter(Boolean);
  return { prompt: [firstLine, ...tail.map((item) => item.text)].filter(Boolean).join('\n'), promptAdditions: [...sheet, cameraRule, ...storyboard, ...look, ...tail].filter(Boolean) };
}

const withGreybox = (input, greybox) => {
  const additions = greybox?.promptAdditions || [];
  return additions.length ? { prompt: [input.prompt, ...additions.map((a) => a.text)].filter(Boolean).join('\n'),
    promptAdditions: [...input.promptAdditions, ...additions] } : input;
};

export function musicVideoShotModelInput(project, scene, options = {}) {
  return withGreybox(composeShotModelInput(project, scene, options), options.greybox);
}

export function musicVideoFrameModelInput(project, scene, options = {}) {
  return withGreybox(composeFrameModelInput(project, scene, options), options.greybox);
}
