/**
 * Music Video — Cast & Sets image plan (pure): the reference images the check-in needs, their prompts and conditioning, and what approval writes.
 *
 * Music Video — Cast & Sets image plan (pure): which reference images the
 * check-in needs, the prompt for each, what each one is conditioned on, which
 * ones a revision has to redo, and what the approved result becomes on the
 * project (visual-spec references + concept subjects).
 *
 * The prompts generalize the hand-made check-in's templates:
 *   - `character`   — the canonical character sheet (one face, a headless front
 *                     and a back; five views for an older direction). First, and every
 *                     image of the protagonist after it uses it as reference #1.
 *                     Its references are the director's own character
 *                     identity images (`refImages`); mood board images are
 *                     outside inspiration and only reach it as text.
 *   - `expressions` — the protagonist's face sheet: a row of head angles (front,
 *                     both 3/4s, both profiles) over a row of the moods the direction found in
 *                     the story (`protagonist.expressions`); a direction saved
 *                     before those existed keeps the 2×3 performance sheet.
 *   - `form:<id>`   — one more character sheet per other age the story shows
 *                     the protagonist at, conditioned on the canonical sheet and,
 *                     when the form is bound to a fixed-casting subject
 *                     (`form.subjectId`), on that subject's own reference image.
 *   - `looks`       — the wardrobe lookbook, one panel per look.
 *   - `props`       — one prop sheet of every recurring object the characters
 *                     carry, use or ride (`direction.props`): cameras, bikes,
 *                     instruments. Shots that show one are conditioned on it.
 *   - `face:<id>`   — the same face sheet for each supporting cast member, built
 *                     on their cast sheet. Close-up shots condition on face sheets
 *                     (musicVideoConditioning.js).
 *   - `set:<id>`    — one EMPTY plate per set: any sentence of the description,
 *                     lighting or look that puts a person in it is dropped. Plates do
 *                     not depend on the character, so they render alongside it. A
 *                     memory set's own `era` and `look` replace the project look.
 *   - `test:<n>`    — the protagonist in a set: conditioned on that set's plate,
 *                     the character sheet and the looks sheet — or, for a test
 *                     at another age (`test.formId`), that age's form sheet. A
 *                     test takes the era and look of its form, else of its set.
 *
 * A `procedural` direction (see castAndSetsDirection.js) plans none of the
 * photographic sheets, expression/looks sheets or tests: the characters are
 * built in code, so the only images are the set plates, each with an
 * intentional `role` (background, texture, decoration or cutout) that shapes
 * its prompt. A code-only project plans no images at all.
 */

import { MUSIC_VIDEO_MAX_SUBJECTS } from '../../../lib/musicVideo/musicVideoLimits.js';
import { FACE_SHEET_ANGLE_TEMPLATE, FACE_SHEET_TEMPLATE_INSTRUCTION } from '../../../lib/faceSheetAngleTemplate.js';
import { trimTo } from '../../../lib/textUtils.js';
import { heightScaleLine, resolveHeight } from '../../../lib/characterHeight.js';
import { RIGHT_BODY_RULER, rulerScaleLine } from '../../../lib/characterSheetLayout.js';
import { isOutsideMusicVideoReference, MUSIC_VIDEO_MAX_REFERENCE_CHOICES } from '../../../lib/musicVideo/musicVideoConditioning.js';
// A sentence naming a person or the protagonist puts someone in an empty plate.
import { withoutPeople } from '../../../lib/musicVideo/musicVideoCreativeContext.js';
import { peopleLightLine, subjectLightLine } from '../../../lib/musicVideo/musicVideoSnapshotLight.js';
import { CAST_SETS_SUBJECT_PREFIX, fixedCasting, fixedSupportingCast, formSubjects, leadingAge, musicVideoLipSyncs, songSections, subjectNameParts } from './castAndSetsDirection.js';

export const CAST_SETS_IMAGE_SIZE = Object.freeze({ width: 1536, height: 1024 });
// Autopilot's own planning budgets: a director adding items by hand is bound only by the per-video limits.
const MAX_REFERENCES = 24;
const MAX_SUBJECTS = 24;
export const CAST_SETS_REF_PREFIX = 'mvr-cs-';
export { CAST_SETS_SUBJECT_PREFIX };

// Scene plates and in-set frames carry film stock, lighting and grading.
const PHOTO = 'photorealistic, editorial photography';
const FLAT_GRAY_PEOPLE = 'Flat 18% neutral gray color field, uniform corner-to-corner: not a physical room, backdrop, floor or wall; no seam, gradient or vignette. Flat, shadowless frontal illumination with matched frontal fill in every panel: zero cast, contact, floor or ambient-occlusion shadow, zero light bleed outside the silhouette. Natural true skin tone and wardrobe colors, without cool-shifting; identical skin value and hue across front, rear and face panels, never darken the rear panel. Everything in sharp focus, no depth-of-field blur.';
const FLAT_GRAY_SHEET_CLOSE = `${FLAT_GRAY_PEOPLE} Render no text, no labels, no captions, no numbering anywhere in the image`;
const FLAT_GRAY_SUBJECT_SHEET_CLOSE = 'Flat 18% neutral gray color field, uniform corner-to-corner: not a physical room, backdrop, floor or wall; no seam, gradient or vignette. Flat, shadowless frontal illumination with matched frontal fill in every panel: zero cast, contact, floor or ambient-occlusion shadow, zero light bleed outside the silhouette. Natural true surface, finish and material colors, without cool-shifting; identical color value and hue across all panels, never darken the rear panel. Everything in sharp focus, no depth-of-field blur. Render no text, no labels, no captions, no numbering anywhere in the image';
const NON_HUMAN_VIEWS = 'Four orthographic turnaround views side by side on one sheet, left to right: FRONT, 3/4 FRONT, SIDE PROFILE, and REAR view of the complete subject at one consistent scale. No people, no human body, no hands, no clothing, no extra angles';
const SQUARE_FRONT = 'FRONT views dead-on orthographic: shoulders and hips square to the lens and level, weight even across both feet, regardless of how the figure stands in the reference';
const SQUARE_FACE = 'FACE close-ups and FRONT face panels dead-on orthographic and level, eyes level and face square to the lens, regardless of how the face is angled in the reference; keep the other explicitly requested head angles and mood poses';
const FIVE_VIEWS = `Five views: FRONT, 3/4, PROFILE, BACK full-body, plus a FACE close-up. ${SQUARE_FRONT}. BACK view dead-on orthographic from directly behind, shoulders and hips square and level, weight even across both feet, no glance back, regardless of how the figure stands in the reference. ${SQUARE_FACE}`;
const SQUARE_BACK = 'BACK view dead-on orthographic from directly behind, shoulders and hips square and level, weight even across both feet, no glance back, regardless of how the figure stands in the reference';
// The standard people sheet: one half of the catalog comparison sheet
// (catalogComparisonSheet.js) for a single person. One face only, so a model
// conditioned on it never mixes several renderings of the head; the headless
// FRONT and the BACK carry build, wardrobe and height.
const STANDARD_VIEWS = `Three panels side by side on one sheet, left to right: (1) FACE, one large head-and-shoulders portrait filling the full sheet height, showing the whole head with a little space above the hair, the chin, the full neck and the collar, relaxed natural expression, looking at the camera; it is the only face on the sheet; (2) FRONT, a full-body standing view from the front with the head absent, the figure ending cleanly at the neck inside the collar like a headless display mannequin, with no face and no hair; (3) BACK, a full-body standing view from behind, including the back of the head and hair. Both standing figures share one floor line and one scale, arms relaxed at the sides, the whole body visible to the soles. ${SQUARE_FRONT}. ${SQUARE_BACK}. The FACE portrait dead-on and level, eyes level and face square to the lens, regardless of how the face is angled in the reference. One face only: no extra angles, no expression rows, no other people`;
// A direction drafted before the standard (no `sheetLayout`) keeps the five-view
// sheet, so revising an older check-in re-renders only what the revision changed.
// Layouts: 'standard' | 'five-view' (musicVideoCastAndSetsDirectionEditSchema).
const sheetViews = (direction) => direction.sheetLayout === 'standard'
  ? (name, height, medium) => join(STANDARD_VIEWS, RIGHT_BODY_RULER, rulerScaleLine([{ name, height }]),
    medium, FLAT_GRAY_PEOPLE, 'Render only the ruler title, its tick labels, and any specified standing height label. No other text, captions or numbering.')
  : (_name, _height, medium) => join(FIVE_VIEWS, medium, FLAT_GRAY_SHEET_CLOSE);
// Select only known rendering media, never rewrite or forward the mixed scene
// look to identity sheets. Authored look text remains intact on scene frames.
const SHEET_MEDIA = /\b(?:watercolou?r(?: illustration)?|oil painting|gouache|pencil drawing|charcoal drawing|ink drawing|hand[- ]drawn(?: animation| illustration)?|(?:2d|3d)(?: animation| animated| render(?:ing)?)|cel[- ]shaded(?: animation)?|stop[- ]motion|claymation|anime|cartoon|comic[- ]book(?: illustration)?|pixel art|digital illustration|vector illustration|animation|animated|illustration|illustrated|non[- ]photorealistic|(?:(?!(?:no|not|without|a|an|the|and|or)\b)[a-z][a-z-]*\s+)?(?:painting|drawing|illustration|animation))\b/gi;
function sheetMedium(look, fallback = PHOTO) {
  const text = String(look || '');
  const { media } = [...text.matchAll(SHEET_MEDIA)].reduce((state, match) => {
    const gap = text.slice(state.end, match.index);
    const negated = /\b(?:no|not|without)\s+(?:(?:a|an|the)\s+)?$/i.test(gap)
      || (state.negated && /^(?:\s*(?:,|\/|&|\band\b|\bor\b))+\s*$/i.test(gap));
    return { media: negated ? state.media : [...state.media, match[0]], end: match.index + match[0].length, negated };
  }, { media: [], end: 0, negated: false });
  return media.length
    ? `Rendering medium: ${[...new Set(media)].join(', ')}. Retain this rendering medium only; omit scene lighting, color grading, film stock and grain`
    : fallback;
}
// Explicit artist input is never inferred, trimmed or rewritten. The bounded
// recognizer above is only the compatibility fallback for older directions.
const explicitSheetMedium = (medium) => `Rendering medium: ${medium}. Retain this rendering medium only; omit scene lighting, color grading, film stock and grain`;
// Identity and wardrobe sheets define the person; recurring objects have their
// own sheet, even when a legacy signature or wardrobe mentions carrying one.
const EMPTY_HANDS = 'Hands empty and relaxed, holding no device or carried object. Carried props are drawn on the prop sheet. Use wardrobe descriptions for worn clothing and accessories only, drawn as worn (a watch on the wrist, a camera hanging from its wrist strap), never gripped in a hand; never put a carried object from the description or reference images in their hands';
// Stacked, interlocked or piled look-alike objects are where image models fuse
// geometry (chairs molded into a table), and every shot on the set copies it.
const PLAUSIBLE_SET = 'Compose continuous concrete foreground, midground and background depth planes. Light comes from a physical in-world source with direction, quality and color temperature; avoid unspecified studio fixtures such as softboxes, C-stands or beauty dishes, while preserving explicitly requested or story-appropriate in-world fixtures. Preserve atmosphere explicitly requested by the director; otherwise no fog, mist, haze, smoke plumes or volumetric shafts unless physically produced by an in-frame source named in the set description. Unless the set description or revision deliberately calls for another arrangement, keep every object solid, separate and physically supported: furniture stands upright on its own legs, nothing stacked, interlocked or piled on like objects. Keep new details consistent with the described place and its era; preserve explicitly requested or intentionally unusual details';
const sentence = (s) => {
  const t = String(s || '').trim();
  return t && !/[.!?]$/.test(t) ? `${t}.` : t;
};
const join = (...parts) => parts.map(sentence).filter(Boolean).join(' ');

function identity(p, { includeSignature = true } = {}) {
  return [p.face && `face: ${p.face}`, p.hair && `hair: ${p.hair}`,
    includeSignature && p.signature && `signature: ${p.signature} (keep physical and worn details; carried objects belong on the prop sheet)`].filter(Boolean).join('; ');
}

function nonHumanIdentity(p, { includeSignature = true } = {}) {
  return [p.face, p.hair, includeSignature && p.signature && `signature detail: ${p.signature}`].filter(Boolean).join('; ');
}

const EXPLICIT_PROTAGONIST_KINDS = Object.freeze({
  human: 'human',
  person: 'human',
  vehicle: 'vehicle',
  drone: 'vehicle',
  aircraft: 'vehicle',
  spacecraft: 'vehicle',
  ship: 'vehicle',
  robot: 'robot',
  android: 'robot',
  mech: 'robot',
  mecha: 'robot',
  machine: 'robot',
  droid: 'robot',
  creature: 'creature',
  animal: 'creature',
  monster: 'creature',
  object: 'object',
  prop: 'object',
  'non-human': 'object',
  nonhuman: 'object',
});

const EXPLICIT_NON_HUMAN_CUE = /\b(?:not a (?:human|person)|no human(?: body| face)?|non-?human|unmanned|inanimate)\b/i;
const HUMAN_SUBJECT_NOUN = /\b(?:woman|women|man|men|girl|girls|boy|boys|teen(?:ager)?s?|kid|kids|child|children|person|people|human|singer|vocalist|musician|guitarist|drummer|bassist|pianist|rapper|dj|dancer|actor|actress|pilot|driver|operator|mechanic|engineer|astronaut|soldier|sailor|nurse|doctor|teacher|student|artist|painter|poet|writer|photographer|detective|courier|rider|cyclist|skater|surfer|mother|mom|father|dad|sister|brother|daughter|son|lady|gentleman|guy|dude|female|male|non-?binary|youth|adult|elder)\b/i;
const HUMAN_APPEARANCE = /\b(?:freckles|eyebrows?|eyelashes|stubble|beard|mustache|moustache|ponytail|pigtails?|braids?|bangs|dreadlocks|afro|buzzcut|mullet|pompadour|perm|brunette|blonde|ginger hair|auburn hair|shoulder-length|parted hair|skin tone|sunburned|pale skin|olive skin|dark skin|brown skin|warm skin|tan skin|complexion)\b/i;
const NON_HUMAN_CATEGORIES = [
  ['vehicle', /\b(?:drones?|uavs?|quadcopters?|missiles?|rockets?|spacecrafts?|spaceships?|starships?|shuttles?|satellites?|probes?|rovers?|vehicles?|cars?|sedans?|coupes?|trucks?|pickups?|vans?|bus(?:es)?|taxis?|cabs?|trains?|locomotives?|trams?|trolleys?|subways?|planes?|airplanes?|aircraft|jets?|helicopters?|choppers?|airships?|blimps?|zeppelins?|boats?|ships?|vessels?|yachts?|submarines?|ferries|ferry|barges?|tanks?|motorcycles?|motorbikes?|scooters?|bicycles?|bikes?|tricycles?|wagons?|carriages?|sleds?|sleighs?|hovercrafts?|skiffs?)\b/i],
  ['robot', /\b(?:robots?|bots?|androids?|automatons?|mechs?|mechas?|cyborgs?|droids?|machines?|machinery|turrets?|golems?|constructs?|cybernetic|clockwork)\b/i],
  ['creature', /\b(?:cats?|kittens?|dogs?|pupp(?:y|ies)|hounds?|wol(?:f|ves)|fox(?:es)?|bears?|deer|stags?|horses?|mares?|stallions?|pon(?:y|ies)|birds?|crows?|ravens?|owls?|hawks?|eagles?|sparrows?|pigeons?|doves?|swans?|ducks?|geese|goose|chickens?|roosters?|fish|whales?|dolphins?|sharks?|octopus(?:es)?|squids?|crabs?|lobsters?|frogs?|toads?|turtles?|tortoises?|lizards?|snakes?|serpents?|dragons?|phoenix(?:es)?|griffins?|unicorns?|monsters?|creatures?|beasts?|critters?|animals?|insects?|beetles?|ants?|bees?|wasps?|butterfl(?:y|ies)|moths?|spiders?|firefl(?:y|ies)|mammals?|reptiles?|amphibians?|rodents?|mice|mouse|rats?|rabbits?|hares?|squirrels?|raccoons?|possums?|otters?|seals?|penguins?|monkeys?|apes?|chimps?|gorillas?|lions?|tigers?|panthers?|leopards?|cheetahs?|elephants?|giraffes?|zebras?|sheep|lambs?|goats?|pigs?|cows?|bulls?|boars?|bats?|hedgehogs?|ferrets?|weasels?|badgers?|coyotes?|hyenas?|jackals?|elk|moose|reindeer|camels?|llamas?|alpacas?|kangaroos?|koalas?|sloths?|pandas?)\b/i],
  ['object', /\b(?:puppets?|marionettes?|dolls?|plush(?:ies?)?|mannequins?|statues?|sculptures?|figurines?|scarecrows?|snowm[ae]n|balloons?|kites?|lanterns?|lamps?|candles?|clocks?|watches|compass(?:es)?|cameras?|radios?|televisions?|monitors?|computers?|terminals?|telephones?|typewriters?|pianos?|guitars?|violins?|turntables?|jukeboxes?|vending machines?|appliances?|toasters?|refrigerators?|books?|bottles?|jars?|vases?|teapots?|umbrellas?|suitcases?|trunks?|crates?|chests?|lockets?|mirrors?|crystals?|orbs?|spheres?|cubes?|monoliths?|totems?|skulls?|skeletons?|ghosts?|wisps?|flames?|trees?|flowers?|plants?|cact(?:us|i)|mushrooms?|boulders?)\b/i],
];
const NON_HUMAN_ANATOMY = [
  ['vehicle', /\b(?:fuselages?|nose\s?cones?|hulls?|thrusters?|propellers?|rotors?|stabilizers?|tail\s?fins?|wingtips?|cockpits?|windshields?|headlights?|grilles?|bumpers?|fenders?|exhausts?|payloads?|warheads?|treads)\b/i],
  ['robot', /\b(?:chassis|optical sensors?|sensor arrays?|led (?:strip|eye|display|matrix)|crt (?:screen|monitor)|pistons?|servos?|hydraulics?|antennas?|aerials?|casing|armou?r plating|riveted|welded)\b/i],
  ['creature', /\b(?:snouts?|muzzles?|whiskers|beaks?|feathers?|plumage|carapaces?|mandibles?|tentacles?|paws|hooves|claws|antlers|furry|feathered|scaled|fur|pelt)\b/i],
];

const subjectHead = (text) => String(text || '')
  .split(/[.!?\n;]/)[0]
  .split(/\b(?:who|that|which|carrying|holding|driving|riding|piloting|operating|building|fixing|watching|chasing|drifting|flying|hovering|floating|roaming|wandering|standing|sitting|walking|running|living|working|wearing|with|without|in|on|at|by|from|for|of|near|past|over|through|among|beside|around|into|across)\b/i)[0]
  .trim();

const matchNonHumanCategory = (text, table = NON_HUMAN_CATEGORIES) => {
  for (const [kind, pattern] of table) {
    if (pattern.test(text)) return kind;
  }
  return null;
};

/**
 * Classify whether the protagonist is a human person or a non-human subject
 * ('vehicle' | 'robot' | 'creature' | 'object') so Cast & Sets sheets and
 * in-set test frames never wrap a drone, robot, animal or object in human
 * fashion lookbook or wardrobe prompts.
 */
export function protagonistSubjectKind(protagonist, project = null) {
  const p = protagonist || {};
  for (const raw of [p.kind, p.subjectKind, p.entityKind, typeof p.form === 'string' ? p.form : '']) {
    const key = String(raw || '').trim().toLowerCase();
    if (key && EXPLICIT_PROTAGONIST_KINDS[key]) return EXPLICIT_PROTAGONIST_KINDS[key];
  }
  const subjects = Array.isArray(project?.concept?.subjects) ? project.concept.subjects : [];
  const leadName = String(p.name || '').trim().toLowerCase();
  const matchedSubject = subjects.find((s) => s?.role === 'protagonist')
    || (leadName ? subjects.find((s) => String(s?.name || '').trim().toLowerCase() === leadName) : null)
    || null;
  const name = String(p.name || matchedSubject?.name || '').trim();
  const description = String(p.description || matchedSubject?.description || '').trim();
  const faceHair = [p.face, p.hair].filter(Boolean).join('. ');
  const allText = [name, description, faceHair, matchedSubject?.description].filter(Boolean).join('. ');
  if (matchedSubject?.kind === 'object') {
    return matchNonHumanCategory(allText) || matchNonHumanCategory(allText, NON_HUMAN_ANATOMY) || 'object';
  }
  if (EXPLICIT_NON_HUMAN_CUE.test(allText)) {
    return matchNonHumanCategory(allText) || matchNonHumanCategory(allText, NON_HUMAN_ANATOMY) || 'object';
  }
  const heads = [subjectHead(p.description), subjectHead(matchedSubject?.description)].filter(Boolean);
  for (const head of heads) {
    if (HUMAN_SUBJECT_NOUN.test(head)) return 'human';
    const kind = matchNonHumanCategory(head);
    if (kind) return kind;
  }
  if (HUMAN_APPEARANCE.test(faceHair)) return 'human';
  const anatomyKind = matchNonHumanCategory(faceHair, NON_HUMAN_ANATOMY);
  if (anatomyKind) return anatomyKind;
  if (name && !HUMAN_SUBJECT_NOUN.test(name)) {
    const nameKind = matchNonHumanCategory(name);
    if (nameKind) return nameKind;
  }
  return 'human';
}

/**
 * The director's own identity references for the protagonist: the project's
 * character references flagged to condition frames (their uploads or images
 * PortOS rendered), never a mood board import or Pinterest pin, and never an
 * earlier Cast & Sets output (the sheet would condition on itself).
 */
function identityImages(project, exclude = new Set()) {
  return [...new Set((project?.visualSpec?.references || [])
    .filter((r) => r?.role === 'character' && r.condition && r.imageId && !exclude.has(r.imageId)
      && !String(r.id || '').startsWith(CAST_SETS_REF_PREFIX) && !isOutsideMusicVideoReference(r))
    .map((r) => r.imageId))].slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES);
}

/**
 * Each protagonist form's binding: `{ subjectId, images, imageId }` when it
 * names a fixed-casting subject with images (its Casting images, else the
 * reference labeled with its name, `imageId`), `{ subjectId, missing }` when
 * the subject is gone or unlinked (`'subject'`) or has none (`'image'`).
 * A missing binding conditions on nothing extra; it never borrows another image.
 */
function formBindings(project, forms, catalogLikeness) {
  const subjects = formSubjects(project);
  return new Map(forms.filter((f) => f.subjectId).map((f) => {
    const subject = subjects.find((s) => s.id === f.subjectId);
    if (!subject) return [f.id, { subjectId: f.subjectId, missing: 'subject', reserved: unlinkedSubjectImage(project, f) }];
    const catalog = catalogLikeness[subject.id]?.images || [];
    const images = (catalog.length ? catalog : [subject.imageId].filter(Boolean)).slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES - 1);
    return [f.id, images.length ? { subjectId: f.subjectId, images, imageId: subject.imageId } : { subjectId: f.subjectId, missing: 'image' }];
  }));
}

// The reference still labeled for a bound subject that was since unlinked or
// removed (by the name recorded on the form): it shows that other age, so it
// stays off the present-day sheet too.
function unlinkedSubjectImage(project, form) {
  const subject = (project?.concept?.subjects || []).find((s) => s?.id === form.subjectId && s.kind === 'character');
  const name = String(subject?.name || form.subjectName || '').trim().toLowerCase();
  if (!name) return null;
  return (project?.visualSpec?.references || []).find((r) => r?.imageId && r.role === 'character' && String(r.label || '').trim().toLowerCase() === name)?.imageId || null;
}

// A memory's period, so the model dresses the frame in it rather than the present story's.
const eraLine = (era) => (era ? `Era: ${era}, with period-correct buildings, vehicles, signage and props` : '');

function rulesLine(p) {
  return (p.rules || []).length ? `Rules: ${p.rules.join('; ')}` : '';
}

/** How much of the song each set covers, in seconds (for ordering / conditioning). */
export function setCoverage(project, direction) {
  const sections = songSections(project);
  const bySection = new Map(sections.map((s) => [s.index, s.endSec - s.startSec]));
  const cover = new Map((direction?.sets || []).map((s) => [s.id, 0]));
  for (const entry of direction?.songMap || []) {
    if (cover.has(entry.setId)) cover.set(entry.setId, cover.get(entry.setId) + (bySection.get(entry.section) || 0));
  }
  return cover;
}

/** The in-set tests to render: the direction's own, topped up to two from the most-used sets. A procedural direction has none. */
export function plannedTests(project, direction) {
  if (direction?.medium === 'procedural') return [];
  // A test at an age the direction no longer has is never re-cast as the adult.
  const formIds = new Set((direction?.protagonist?.forms || []).map((f) => f.id));
  const tests = (direction?.tests || []).filter((t) => !t.formId || formIds.has(t.formId)).slice(0, 4);
  // The director edited the list: what they kept is the plan.
  if (tests.length >= 2 || direction?.testsFixed) return tests;
  const cover = setCoverage(project, direction);
  const ranked = [...(direction?.sets || [])].sort((a, b) => (cover.get(b.id) || 0) - (cover.get(a.id) || 0));
  const look = direction?.looks?.[0]?.name || '';
  const nonHuman = protagonistSubjectKind(direction?.protagonist, project) !== 'human';
  for (const set of ranked) {
    if (tests.length >= 2) break;
    if (tests.some((t) => t.setId === set.id)) continue;
    const action = nonHuman
      ? `positioned naturally in the ${set.name}`
      : (musicVideoLipSyncs(project) ? 'performing the song straight to camera' : 'lost in a quiet moment, unaware of the camera');
    tests.push({ setId: set.id, look, action, caption: set.sections?.[0] || set.name });
  }
  return tests;
}

const PROCEDURAL_ROLE_PROMPTS = {
  background: (set) => join('Layered illustration background plate for a code-animated music video, flat graphic shading, no characters, no text', set.description),
  texture: (set) => join('Seamless tileable surface texture, flat even light, no objects, no characters, no text', set.description),
  decoration: (set) => join('A single isolated decorative element centered on a plain flat backdrop with generous margin, no text', set.description),
  cutout: (set) => join('A single isolated subject on a plain flat backdrop with clean edges, ready to cut out and composite, no text', set.description),
};

/** The procedural plan: one role-prompted plate per set, no photographic character work. */
function buildProceduralImagePlan(direction, { revisionNotes = {}, greyboxes = {} } = {}) {
  const style = withoutPeople(trimTo(direction.look, 500), direction.protagonist?.name);
  const world = direction.world || {};
  const plan = {};
  for (const set of direction.sets || []) {
    const key = `set:${set.id}`;
    const role = set.imageRole || 'background';
    // Only a cutout plate is meant to hold a subject.
    const clean = (text) => (role === 'cutout' ? text : withoutPeople(text, direction.protagonist?.name));
    const lighting = clean(set.lighting || '');
    plan[key] = {
      key,
      kind: 'plate',
      ...(set.setReference?.greyboxShotId ? { refImages: [greyboxes[set.id]?.reference.imageId].filter(Boolean) } : {}),
      role,
      label: set.name,
      setId: set.id,
      ...(set.setReference?.greyboxShotId ? { setReference: set.setReference } : {}),
      deps: [],
      refKeys: [],
      prompt: join(
        (PROCEDURAL_ROLE_PROMPTS[role] || PROCEDURAL_ROLE_PROMPTS.background)({ ...set, description: clean(set.description) || set.name }),
        lighting && `Lighting: ${lighting}`,
        role === 'background' && world.depth && `Depth: ${world.depth}`,
        style && `Look: ${style}`,
        revisionNotes[key] && `Revision: ${revisionNotes[key]}`,
      ),
    };
  }
  return plan;
}

const expressionGrid = (n) => (n === 0 || n > 4 ? '2 rows x 3 columns' : n === 4 ? '2 rows x 2 columns' : `1 row x ${n} columns`);
// The angle row every face sheet opens with, so a close-up at any angle has a view of the same face.
const FACE_SHEET_ANGLES = 'TOP ROW, five tight head-and-shoulders views with a neutral face: FRONT, 3/4 LEFT, PROFILE LEFT, 3/4 RIGHT, PROFILE RIGHT';
const CAST_FACE_MOODS = '1) open laugh; 2) shy half-smile; 3) startled; 4) concentrating; 5) quiet and thoughtful';

const heightLine = (height) => (height ? `Height: ${height.text}` : '');

function resolveCastLikeness(project, p, catalogLikeness) {
  const forms = p.forms || [];
  const bindings = formBindings(project, forms, catalogLikeness);
  const boundSubjects = new Set([...bindings.values()].map((b) => b.subjectId));
  // A linked catalog record's images (castAndSetsCatalogLikeness.js), else the
  // reference labeled with its name, condition the sheet or plate of the
  // protagonist, cast member or set the direction kept it as: by name, or by
  // the name without its age qualifier ("Nora (17)" is Nora), where the
  // protagonist prefers its own subject over one an age form is bound to.
  const fixed = fixedCasting(project);
  const baseName = (name) => subjectNameParts(name).base.toLowerCase();
  const fixedFor = (kind, name, { protagonist = false } = {}) => {
    const key = String(name || '').trim().toLowerCase();
    const ofKind = fixed.filter((f) => f.kind === kind);
    const exact = ofKind.find((f) => f.name.toLowerCase() === key);
    const based = ofKind.filter((f) => baseName(f.name) === baseName(key));
    if (!protagonist) return exact || based[0] || null;
    // The designated protagonist wins a name another subject shares (a
    // supporting child "Nora" beside "Nora (17)"); never an age-bound subject.
    return based.find((f) => f.role === 'protagonist')
      || (exact && !boundSubjects.has(exact.id) ? exact : null)
      || based.find((f) => !boundSubjects.has(f.id)) || null;
  };
  const fixedImages = (f) => {
    const catalog = f && catalogLikeness[f.id]?.images;
    return (catalog?.length ? catalog : [f?.imageId].filter(Boolean)).slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES);
  };
  const protagonistSubject = fixedFor('character', p.name, { protagonist: true });
  // An age-specific reference grounds its own form, never the present-day sheet.
  const formImages = new Set([...bindings.values()].map((b) => b.imageId || b.reserved).filter(Boolean));
  const identities = [...new Set([...fixedImages(protagonistSubject), ...identityImages(project, formImages)].filter((id) => id && !formImages.has(id)))].slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES);
  // An age form no subject is bound to: that age's own Casting images of the protagonist's record.
  const protagonistForms = catalogLikeness[protagonistSubject?.id]?.forms || [];
  const ageImages = (form) => {
    const age = leadingAge(form.age);
    return age === null ? [] : (protagonistForms.find((f) => f.age === age)?.images || []).slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES - 1);
  };
  // Each person's height, the scale cue a sheet composited into a set lacks: the
  // direction's own, else the linked Casting record's, else a child age's median.
  const protagonistHeight = resolveHeight(p.height || catalogLikeness[protagonistSubject?.id]?.height);
  const formHeight = (form) => resolveHeight(form.height || catalogLikeness[form.subjectId]?.height
    || protagonistForms.find((f) => f.age !== null && f.age === leadingAge(form.age))?.height, form.age);
  const supportingCharacter = (cast) => {
    const subject = fixedFor('character', cast.name);
    return {
      images: fixedImages(subject),
      height: resolveHeight(cast.height || catalogLikeness[subject?.id]?.height),
    };
  };
  const placeImages = (name) => fixedImages(fixedFor('place', name));
  return { forms, bindings, identities, ageImages, protagonistHeight, formHeight, supportingCharacter, placeImages };
}

function castPlanContext(project, direction, revisionNotes, catalogLikeness) {
  const p = direction.protagonist || {};
  const subjectKind = protagonistSubjectKind(p, project);
  const nonHuman = subjectKind !== 'human';
  const subjectName = p.name || `the ${subjectKind}`;
  const peopleSheet = sheetViews(direction);
  const looks = direction.looks || [];
  const style = trimTo(direction.look, 500) || trimTo(project?.concept?.style, 500);
  const peopleMedium = direction.renderingMedium
    ? explicitSheetMedium(direction.renderingMedium)
    : sheetMedium(direction.look, sheetMedium(project?.concept?.style));
  const note = (key) => (revisionNotes[key] ? `Revision: ${revisionNotes[key]}` : '');
  const lipSyncs = musicVideoLipSyncs(project);
  return {
    p, subjectKind, nonHuman, subjectName, peopleSheet, looks, style, peopleMedium, note, lipSyncs,
    ...resolveCastLikeness(project, p, catalogLikeness),
  };
}

function buildCharacterSheet({ p, nonHuman, subjectKind, subjectName, identities, protagonistHeight, looks, peopleMedium, peopleSheet, note }) {
  const firstLook = looks[0];
  return {
    key: 'character',
    kind: 'character',
    label: 'Character sheet',
    deps: [],
    refKeys: [],
    refImages: identities,
    prompt: nonHuman ? join(
      `Reference sheet of ONE consistent non-human ${subjectKind}, ${subjectName}: ${p.description || ''}`,
      `NOT a human person: show only ${subjectName} itself, with no human body, no human face and no clothing`,
      identities.length && 'The SAME subject as the identity reference images: keep its exact silhouette, proportions, markings and finish',
      nonHumanIdentity(p),
      heightLine(protagonistHeight),
      firstLook && `State (${firstLook.name}): ${firstLook.description}`,
      rulesLine(p),
      NON_HUMAN_VIEWS,
      peopleMedium,
      FLAT_GRAY_SUBJECT_SHEET_CLOSE,
      note('character'),
    ) : join(
      `Character reference sheet of ONE consistent person, ${p.name || 'the protagonist'}: ${p.description || ''}`,
      identities.length && 'The SAME person as the identity reference images: keep their face, hair and build exactly',
      identity(p),
      heightLine(protagonistHeight),
      firstLook && `Wearing ${firstLook.description}`,
      rulesLine(p),
      EMPTY_HANDS,
      peopleSheet(subjectName, protagonistHeight, peopleMedium),
      note('character'),
    ),
  };
}

function buildExpressionSheet({ p, nonHuman, subjectKind, subjectName, identities, peopleMedium, lipSyncs, note }) {
  const moods = (p.expressions || []).slice(0, 6);
  return nonHuman ? {
    key: 'expressions',
    kind: 'expressions',
    label: 'Detail sheet',
    deps: ['character'],
    refKeys: ['character'],
    refImages: identities,
    prompt: join(
      `Detail and angle reference sheet of the SAME ${subjectName} as the reference sheet, with separate panels. TOP ROW, five tight views of the subject from different angles: FRONT, 3/4 LEFT, SIDE PROFILE LEFT, 3/4 RIGHT, SIDE PROFILE RIGHT${moods.length ? `. BELOW IT, a ${expressionGrid(moods.length)} grid of tight detail views showing each state or variation` : ''}`,
      `NOT a human person: show only ${subjectName} itself (${subjectKind}), with no human body, no human face and no clothing`,
      nonHumanIdentity(p),
      moods.length && `Panels: ${moods.map((mood, i) => `${i + 1}) ${mood}`).join('; ')}`,
      'Consistent design, silhouette, markings and finish across all panels',
      peopleMedium,
      FLAT_GRAY_SUBJECT_SHEET_CLOSE,
      note('expressions'),
    ),
  } : {
    key: 'expressions',
    kind: 'expressions',
    label: 'Face sheet',
    deps: ['character'],
    refKeys: ['character'],
    refTemplates: [FACE_SHEET_ANGLE_TEMPLATE],
    refImages: identities,
    prompt: join(
      FACE_SHEET_TEMPLATE_INSTRUCTION,
      `Face reference sheet of the SAME person as the character reference, with separate panels. ${FACE_SHEET_ANGLES}. BELOW IT, a ${expressionGrid(moods.length)} grid of tight close-ups of the moods`,
      identity(p),
      moods.length
        ? `Panels: ${moods.map((mood, i) => `${i + 1}) ${mood}`).join('; ')}`
        : lipSyncs ? `Panels: 1) singing full-voice with mouth wide open, eyes closed; 2) whispering close to the lens; 3) sly half-smile, eyes locked on camera; 4) ${p.gesture || 'a signature gesture toward the camera'}; 5) fingertips at parted lips, eyes half-lidded; 6) head tilted back, eyes shut`
          : 'Panels: 1) eyes closed, head bowed; 2) thoughtful gaze aside; 3) gentle smile; 4) quiet resolve; 5) eyes lowered; 6) head tilted back, eyes shut',
      !lipSyncs && 'Mouth closed in every panel: nobody is singing or speaking',
      'Consistent identity across all panels',
      SQUARE_FACE,
      peopleMedium,
      FLAT_GRAY_SHEET_CLOSE,
      note('expressions'),
    ),
  };
}

function buildPropSheet(props, { style, note }) {
  return {
    key: 'props',
    kind: 'props',
    label: 'Props',
    deps: [],
    refKeys: [],
    prompt: join(
      `Photographic prop reference sheet of ${props.length} object${props.length > 1 ? 's' : ''} on a seamless dark grey paper backdrop, each in its own panel with a small typewriter caption of its name, shown from the angle that reads it best`,
      ...props.map((item) => `${item.name.toUpperCase()}${item.owner ? ` (${item.owner})` : ''}: ${item.description}`),
      'Every object exactly as described, real and photographed with honest wear, nobody in frame, no brand names, logos or text on any object',
      style && `Look: ${style}`,
      `${PHOTO}, even studio light`,
      note('props'),
    ),
  };
}

function buildLooksSheet({ p, nonHuman, subjectName, looks, identities, peopleMedium, note }) {
  return {
    key: 'looks',
    kind: 'looks',
    label: 'Looks',
    deps: ['character'],
    refKeys: ['character'],
    refImages: identities,
    prompt: nonHuman ? join(
      `State reference sheet of the SAME ${subjectName} as the reference sheet, ${looks.length} full-view panels side by side showing each distinct state or configuration`,
      'Keep the exact same design, silhouette and proportions from the references, changing only the surface condition, state or configuration described for each panel so no two panels are identical',
      `The same ${subjectName} alone in every panel: NOT a human person, no human body, no clothing and nobody else in frame`,
      nonHumanIdentity(p),
      rulesLine(p),
      ...looks.map((l, i) => `Panel ${i + 1} from the left shows ${l.name}: ${l.description}`),
      'Show the complete subject cleanly centered in each panel at one consistent scale and orthographic angle',
      peopleMedium,
      FLAT_GRAY_SUBJECT_SHEET_CLOSE,
      note('looks'),
    ) : join(
      `Fashion lookbook sheet of the SAME person as the character reference, ${looks.length} full-body panels side by side`,
      // The character sheet wears the first look; without this the model copies
      // that outfit into every panel.
      'Take only the face, hair and build from the references, never their clothing: each panel wears its own outfit below, and no two panels share an outfit',
      'The same one person alone in every panel, nobody else in frame',
      identity(p),
      rulesLine(p),
      ...looks.map((l, i) => `Panel ${i + 1} from the left wears ${l.name}: ${l.description}`),
      EMPTY_HANDS,
      SQUARE_FRONT,
      peopleMedium,
      FLAT_GRAY_SHEET_CLOSE,
      note('looks'),
    ),
  };
}

function addFormSheets(plan, direction, context) {
  const { p, forms, bindings, ageImages, formHeight, nonHuman, subjectKind, subjectName, peopleMedium, peopleSheet, note } = context;
  // Other ages: the same person younger or older, each on their own sheet,
  // conditioned on the canonical one so the face carries across the years.
  for (const form of forms) {
    const key = `form:${form.id}`;
    const binding = bindings.get(form.id);
    const formRefs = binding ? binding.images || [] : ageImages(form);
    const height = formHeight(form);
    const medium = form.renderingMedium ? explicitSheetMedium(form.renderingMedium)
      : direction.renderingMedium ? peopleMedium : sheetMedium(form.look, peopleMedium);
    plan[key] = {
      key,
      kind: 'form',
      label: `${p.name || 'Protagonist'} · ${form.label}`,
      formId: form.id,
      ...(binding ? { subjectId: binding.subjectId, ...(binding.missing ? { bindingMissing: binding.missing } : {}) } : {}),
      deps: ['character'],
      refKeys: ['character'],
      ...(formRefs.length ? { refImages: formRefs } : {}),
      prompt: nonHuman ? join(
        `Reference sheet of ${subjectName} (${form.label}${form.age ? `, ${form.age}` : ''}): the SAME ${subjectKind} as the reference sheet in another variant or period`,
        `NOT a human person: show only ${subjectName} itself, with no human body, no human face and no clothing`,
        formRefs.length && 'The SAME subject as the variant reference images: keep its silhouette, markings and build exactly',
        form.description,
        heightLine(height),
        'Keep its core identity and silhouette consistent with the reference sheet while showing the described changes',
        form.hair && form.hair,
        form.wardrobe && `State: ${form.wardrobe}`,
        rulesLine(p),
        form.era && `Era: ${form.era}`,
        NON_HUMAN_VIEWS,
        medium,
        FLAT_GRAY_SUBJECT_SHEET_CLOSE,
        note(key),
      ) : join(
        `Character reference sheet of ${p.name || 'the protagonist'}${form.age ? ` at age ${form.age}` : ''}: the SAME person as the character reference, at a different age`,
        formRefs.length && 'The SAME person as the age reference images: keep their face, hair and build at this age exactly',
        form.description,
        heightLine(height),
        'Keep what does not change with age: eye color and shape, brows, skin tone, distinguishing marks',
        form.hair && `hair: ${form.hair}`,
        form.wardrobe && `Wearing ${form.wardrobe}`,
        rulesLine(p),
        EMPTY_HANDS,
        form.era && `Era: ${form.era}`,
        peopleSheet(subjectName, height, medium),
        note(key),
      ),
    };
  }
}

function addSupportingCastSheets(plan, cast, { p, supportingCharacter, peopleSheet, peopleMedium, lipSyncs, note }) {
  // Supporting cast: each recurring person gets their own photographic sheet,
  // the same layout as the protagonist's, so shots naming them keep them.
  for (const c of cast) {
    const key = `cast:${c.id}`;
    const { images: castImages, height } = supportingCharacter(c);
    plan[key] = {
      key,
      kind: 'cast',
      label: c.name,
      castId: c.id,
      deps: [],
      refKeys: [],
      ...(castImages.length ? { refImages: castImages } : {}),
      prompt: join(
        `Character reference sheet of ONE consistent person, ${c.name}${c.role ? `, the ${c.role}` : ''}: ${c.description || ''}`,
        castImages.length && 'The SAME person as the reference images: keep their face, hair and build exactly',
        identity(c),
        heightLine(height),
        c.wardrobe && `Wearing ${c.wardrobe}`,
        EMPTY_HANDS,
        p.name && `A different person from ${p.name}`,
        peopleSheet(c.name, height, peopleMedium),
        note(key),
      ),
    };
    const faceKey = `face:${c.id}`;
    plan[faceKey] = {
      key: faceKey,
      kind: 'face',
      label: `${c.name} face sheet`,
      castId: c.id,
      deps: [key],
      refKeys: [key],
      refTemplates: [FACE_SHEET_ANGLE_TEMPLATE],
      prompt: join(
        FACE_SHEET_TEMPLATE_INSTRUCTION,
        `Face reference sheet of the SAME person as the cast sheet, ${c.name}, with separate panels. ${FACE_SHEET_ANGLES}. BOTTOM ROW, five close-ups of their moods, front or near-front`,
        identity(c),
        `Panels: ${CAST_FACE_MOODS}`,
        !lipSyncs && 'Mouth closed or relaxed in every panel: nobody is singing or speaking',
        'Consistent identity across all panels, nothing held in the hands',
        SQUARE_FACE,
        peopleMedium,
        FLAT_GRAY_SHEET_CLOSE,
        note(faceKey),
      ),
    };
  }
}

function addSetPlates(plan, direction, greyboxes, { p, style, placeImages, note }) {
  const plateStyle = withoutPeople(style, p.name);
  for (const set of direction.sets || []) {
    const key = `set:${set.id}`;
    const plateLight = withoutPeople(set.lighting, p.name);
    // A memory set is shot on its own era's stock, not the present story's.
    const setLook = withoutPeople(set.look, p.name) || plateStyle;
    const greyboxImage = greyboxes[set.id]?.reference.imageId;
    const images = greyboxImage ? [greyboxImage] : placeImages(set.name);
    plan[key] = {
      key,
      kind: 'plate',
      label: set.name,
      setId: set.id,
      ...(set.setReference?.greyboxShotId ? { setReference: set.setReference } : {}),
      deps: [],
      refKeys: [],
      ...(images.length ? { refImages: images } : {}),
      prompt: join(
        'Empty set plate, no people',
        images.length && 'The same location as the reference images',
        withoutPeople(set.description, p.name) || set.name,
        eraLine(set.era),
        plateLight && `Lighting: ${plateLight}`,
        setLook && `Look: ${setLook}`,
        PLAUSIBLE_SET,
        direction.renderingMedium ? `Rendering medium: ${direction.renderingMedium}. Use this medium for the set` : 'Photorealistic music video location still',
        note(key),
      ),
    };
  }
}

function buildNonHumanTestPrompt({ scene, form, look, action, height, era, lighting, testLook, revision }, { p, subjectName, subjectKind }) {
  const description = nonHumanIdentity(p, { includeSignature: false });
  return join(
    scene,
    form
      ? `Place ${subjectName} from the ${form.label} reference sheet in it (${[form.age && `${subjectName} (${form.age})`, form.description].filter(Boolean).join('; ') || form.label}). Show ${subjectName} itself as a ${subjectKind}, NOT a human person and with no human body or clothing`
      : `Place ${subjectName} from the reference sheet in it${description ? ` (${description})` : ''}. Show ${subjectName} itself as a ${subjectKind}, NOT a human person and with no human body or clothing`,
    form ? form.wardrobe && `In state: ${form.wardrobe}` : look && `In state ${look.name}: ${look.description}`,
    action,
    heightScaleLine(form ? `${subjectName} (${form.label})` : subjectName, height),
    era ? eraLine(era) : form && `The place as it was during ${form.age || form.label}, with period-correct buildings, vehicles and props`,
    lighting && `Light: ${lighting}`,
    subjectLightLine([testLook], { always: true }),
    testLook && `Look: ${testLook}`,
    revision,
  );
}

function buildHumanTestPrompt({ scene, form, look, action, height, era, lighting, testLook, revision }, p) {
  const subjectName = p.name || 'the protagonist';
  return join(
    scene,
    // Test actions may use a prop, and legacy cards match their exact saved
    // prompt. Keep sheet-only signature instructions out of these frames.
    form
      ? `Place the person from the ${form.label} character sheet in it (${[form.age && `${subjectName} at age ${form.age}`, form.hair && `hair: ${form.hair}`].filter(Boolean).join('; ') || form.label})`
      : `Place the person from the character sheet in it (${identity(p, { includeSignature: false })})`,
    form ? form.wardrobe && `Wearing ${form.wardrobe}` : look && `Wearing ${look.description}`,
    action,
    heightScaleLine(form ? `${subjectName} ${form.age ? `at age ${form.age}` : `(${form.label})`}` : subjectName, height),
    era ? eraLine(era) : form && `The place as it was when ${subjectName} was ${form.age || form.label}, with period-correct buildings, vehicles and props`,
    lighting && `Light: ${lighting}`,
    // A test frame puts a person into a plate: lit apart from it, they read as pasted in.
    // Judged on the look this frame uses (an era's own look overrides the project's).
    peopleLightLine([testLook], { always: true }),
    // Identity sheets carry no film stock; every frame takes its scene look.
    testLook && `Look: ${testLook}`,
    revision,
  );
}

function addTestFrames(plan, project, direction, context) {
  const { p, looks, forms, nonHuman, style, formHeight, protagonistHeight, note } = context;
  const firstLook = looks[0];
  plannedTests(project, direction).forEach((test, i) => {
    const set = (direction.sets || []).find((s) => s.id === test.setId);
    const look = looks.find((l) => l.name === test.look) || firstLook;
    // A test at another age is that age's sheet in the set: the present-day
    // character and looks sheets would condition the wrong person.
    const form = test.formId ? forms.find((f) => f.id === test.formId) : null;
    const key = `test:${i + 1}`;
    // A memory frame takes the period and film stock of the age it shows, else
    // of its set; the present story's look would render a 1965 memory in 1985 color.
    const era = form?.era || set?.era || '';
    const testLook = form?.look || set?.look || style;
    const medium = form?.renderingMedium || direction.renderingMedium;
    const scene = `${medium ? `Music video still. Rendering medium: ${medium}` : 'Photorealistic music video still'}, wide 16:9. Recreate the ${set?.name || 'set'} from the set plate reference, same camera angle and light`;
    const height = form ? formHeight(form) : protagonistHeight;
    const frame = { scene, form, look, height, era, testLook, action: test.action, lighting: set?.lighting, revision: note(key) };
    plan[key] = {
      key,
      kind: 'test',
      label: test.caption || set?.name || `Test ${i + 1}`,
      setId: test.setId,
      testIndex: i,
      test: { ...test },
      deps: (form ? [`form:${form.id}`, `set:${test.setId}`] : ['character', `set:${test.setId}`, 'looks']).filter((k) => plan[k]),
      refKeys: (form ? [`set:${test.setId}`, `form:${form.id}`] : [`set:${test.setId}`, 'character', 'looks']).filter((k) => plan[k]),
      prompt: nonHuman ? buildNonHumanTestPrompt(frame, context) : buildHumanTestPrompt(frame, p),
    };
  });
}

/**
 * Build the full image plan for a direction: `{ [key]: { key, kind, label,
 * prompt, deps, refKeys, refImages?, refTemplates?, setId?, testIndex? } }`. Shipped
 * `refTemplates` precede all identity references. `refKeys` name
 * other plan keys whose image is passed as a reference (in order), then
 * `refImages` (a linked catalog record's Casting images, else the reference
 * labeled with its name, then the director's character identity images)
 * follow: only the project's and catalog's own images, never mood board
 * images. `catalogLikeness` is castAndSetsCatalogLikeness.js's result. A
 * revision note for a key is appended to its prompt.
 */
export function buildCastAndSetsImagePlan(project, direction, { revisionNotes = {}, greyboxes = {}, catalogLikeness = {} } = {}) {
  if (direction.medium === 'procedural') return buildProceduralImagePlan(direction, { revisionNotes, greyboxes });
  const context = castPlanContext(project, direction, revisionNotes, catalogLikeness);
  const plan = {
    character: buildCharacterSheet(context),
    expressions: buildExpressionSheet(context),
  };
  if (direction.props?.length) plan.props = buildPropSheet(direction.props, context);
  plan.looks = buildLooksSheet(context);
  addFormSheets(plan, direction, context);
  addSupportingCastSheets(plan, direction.cast || [], context);
  addSetPlates(plan, direction, greyboxes, context);
  addTestFrames(plan, project, direction, context);
  return plan;
}

/**
 * The plan keys a revised direction must re-render: a key whose prompt or
 * references changed, plus everything that depends on a re-rendered key.
 * `force` adds keys the director flagged directly. A `keep` key (an image the
 * director edited or chose) is never re-rendered only because a dependency was.
 */
export function affectedImageKeys(previousPlan, nextPlan, force = [], keep = []) {
  const out = new Set(force.filter((k) => nextPlan[k]));
  for (const [key, item] of Object.entries(nextPlan)) {
    const before = previousPlan?.[key];
    if (!before || before.prompt !== item.prompt || before.refKeys.join('|') !== item.refKeys.join('|')
      || (before.refImages || []).join('|') !== (item.refImages || []).join('|')) out.add(key);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [key, item] of Object.entries(nextPlan)) {
      if (!out.has(key) && !keep.includes(key) && item.deps.some((d) => out.has(d))) { out.add(key); grew = true; }
    }
  }
  return [...out];
}

/** Map a note target ('character', 'set:<id>', 'test:2', 'looks', …) to plan keys; null for a direction-level note. */
export function noteImageKeys(target, plan) {
  if (!target) return null;
  const t = String(target).trim().toLowerCase();
  if (plan[t]) return [t];
  if (t === 'protagonist' || t === 'cast') return ['character'];
  if (t === 'wardrobe') return ['looks'];
  if ((t === 'prop' || t === 'object') && plan.props) return ['props'];
  if (t === 'expression' || t === 'face') return ['expressions'];
  const byName = Object.values(plan).find((item) => ['plate', 'cast', 'form', 'face'].includes(item.kind) && item.label.toLowerCase() === t);
  return byName ? [byName.key] : null;
}

// ---- applying an approved result ---------------------------------------------

const castFaceReferenceId = (c) => `${CAST_SETS_REF_PREFIX}face-${c.id}`.slice(0, 64);
const castReferenceId = (c) => `${CAST_SETS_REF_PREFIX}cast-${c.id}`.slice(0, 64);
const protagonistFaceReference = (p, images) => ({ id: `${CAST_SETS_REF_PREFIX}expressions`, imageId: images.expressions?.imageId, role: 'character', label: `${trimTo(p.name || 'Protagonist', 80)} — face sheet`, note: trimTo([p.face, p.hair].filter(Boolean).join('; '), 1000) });
const castFaceReference = (c, images) => ({ id: castFaceReferenceId(c), imageId: images[`face:${c.id}`]?.imageId, role: 'character', label: `${trimTo(c.name, 80)} — face sheet`, note: trimTo([c.face, c.hair].filter(Boolean).join('; '), 1000) });

/**
 * The visual-spec references the approved check-in contributes: the character
 * sheet first, then set plates by song coverage as conditioning candidates
 * after any the director flagged themselves. Each render takes as many as
 * its own renderer accepts. Supporting cast sheets condition only the shots
 * that feature them; the looks and expression sheets remain unconditioned
 * reference. Replaces any earlier Cast & Sets references; keeps the director's.
 * Room in the list is held for the sheets of the catalog-linked supporting
 * characters the director cast, so nothing else pushes one of them out.
 */
export function castAndSetsReferences(project, stage) {
  const existing = (project?.visualSpec?.references || []).filter((r) => !String(r.id || '').startsWith(CAST_SETS_REF_PREFIX));
  let room = Math.max(0, MAX_REFERENCES - existing.length);
  const images = stage?.images || {};
  const direction = stage?.direction || {};
  const fixed = new Set(fixedSupportingCast(project).map((f) => f.name.toLowerCase()));
  const isFixed = (c) => fixed.has(String(c.name || '').trim().toLowerCase()) && Boolean(images[`cast:${c.id}`]?.imageId);
  let held = (direction.cast || []).filter(isFixed).length;
  const out = [];
  const push = (ref, wantsCondition, { sheet = false } = {}) => {
    if (!ref.imageId || room - (sheet ? 0 : held) <= 0) return;
    room -= 1;
    out.push({ ...ref, condition: wantsCondition, use: 'reference' });
  };
  const p = direction.protagonist || {};
  push({ id: `${CAST_SETS_REF_PREFIX}character`, imageId: images.character?.imageId, role: 'character', label: `${p.name || 'Protagonist'} — character sheet`, note: trimTo([p.height && `Height: ${p.height}`, p.face, p.hair, p.signature].filter(Boolean).join('; '), 1000) }, true, { sheet: true });
  const cover = setCoverage(project, direction);
  const plates = [...(direction.sets || [])].sort((a, b) => (cover.get(b.id) || 0) - (cover.get(a.id) || 0));
  for (const set of plates) {
    // A procedural texture, decoration or cutout is a loose asset, not a look to condition frames on.
    const conditions = direction.medium !== 'procedural' || (set.imageRole || 'background') === 'background';
    push({ id: `${CAST_SETS_REF_PREFIX}set-${set.id}`.slice(0, 64), imageId: images[`set:${set.id}`]?.imageId, role: 'set', label: trimTo(set.name, 120), note: trimTo([set.era && `Era: ${set.era}`, set.description, set.lighting, set.look].filter(Boolean).join(' — '), 1000) }, conditions);
  }
  // Other-age sheets are reference only: a shot of the child is described in words and matched by eye.
  for (const form of p.forms || []) {
    const height = resolveHeight(form.height, form.age);
    push({ id: `${CAST_SETS_REF_PREFIX}form-${form.id}`.slice(0, 64), imageId: images[`form:${form.id}`]?.imageId, role: 'character', label: `${trimTo(p.name || 'Protagonist', 80)} — ${trimTo(form.label, 40)} sheet`, note: trimTo([form.age && `Age ${form.age}`, height && `Height: ${height.text}`, form.description, form.hair].filter(Boolean).join('; '), 1000) }, false);
  }
  // Cast sheets condition only the shots that feature them (musicVideoConditioningReferences).
  for (const c of direction.cast || []) {
    const sheet = isFixed(c);
    if (sheet) held -= 1;
    push({ id: castReferenceId(c), imageId: images[`cast:${c.id}`]?.imageId, role: 'character', label: `${trimTo(c.name, 80)} — cast sheet`, note: trimTo([c.role, c.height && `Height: ${c.height}`, c.face, c.hair, c.wardrobe].filter(Boolean).join('; '), 1000) }, false, { sheet });
  }
  // The prop sheet conditions only the shots that show a prop (musicVideoConditioningReferences).
  const props = direction.props || [];
  push({ id: CAST_SETS_PROPS_REF_ID, imageId: images.props?.imageId, role: 'prop', label: 'Props', note: trimTo(props.map((item) => `${item.name}: ${item.description}`).join(' | '), 1000) }, false);
  push({ id: `${CAST_SETS_REF_PREFIX}looks`, imageId: images.looks?.imageId, role: 'wardrobe', label: 'Looks', note: trimTo((direction.looks || []).map((l) => l.name).join(', '), 1000) }, false);
  push(protagonistFaceReference(p, images), false);
  // Extra cast face sheets use the remaining slots without displacing existing reference types.
  for (const c of direction.cast || []) {
    push(castFaceReference(c, images), false);
  }
  return [...existing, ...out];
}

export const CAST_SETS_PROPS_REF_ID = `${CAST_SETS_REF_PREFIX}props`;

/** Face sheets omitted only because the reference list was full at approval. */
export function castAndSetsOverflowFaceReferences(stage, references) {
  const images = stage?.images || {};
  const direction = stage?.direction || {};
  const published = new Set((references || []).map((ref) => ref.id));
  return [protagonistFaceReference(direction.protagonist || {}, images), ...(direction.cast || []).map((c) => castFaceReference(c, images))]
    .filter((ref) => ref.imageId && !published.has(ref.id))
    .map((ref) => ({ ...ref, condition: false, use: 'reference' }));
}

/**
 * The catalog-linked supporting characters whose rendered cast sheet is not in
 * `references` (castAndSetsReferences ran out of room): an approval must refuse
 * rather than publish a check-in that silently lost their sheets.
 */
export function fixedCastSheetsWithoutReference(project, stage, references) {
  const fixed = new Set(fixedSupportingCast(project).map((f) => f.name.toLowerCase()));
  return (stage?.direction?.cast || [])
    .filter((c) => {
      const imageId = stage.images?.[`cast:${c.id}`]?.imageId;
      return fixed.has(String(c.name || '').trim().toLowerCase()) && imageId
        && !(references || []).some((r) => r.id === castReferenceId(c) && r.imageId === imageId);
    })
    .map((c) => c.name);
}

/**
 * The concept subjects the check-in seeds: the protagonist, each supporting
 * cast member and one place per set. A subject the director authored (any id
 * outside the `cs-` namespace) is never replaced, and a Cast & Sets subject whose name matches one of the
 * director's is left out rather than duplicated.
 */
export function castAndSetsSubjects(project, stage) {
  const authored = (project?.concept?.subjects || []).filter((s) => !String(s.id || '').startsWith(CAST_SETS_SUBJECT_PREFIX));
  const taken = new Set(authored.map((s) => `${s.kind}:${String(s.name || '').trim().toLowerCase()}`));
  const direction = stage?.direction || {};
  const p = direction.protagonist || {};
  const ours = [];
  if (p.name) {
    ours.push({
      id: `${CAST_SETS_SUBJECT_PREFIX}protagonist`,
      kind: 'character',
      name: trimTo(p.name, 120),
      description: trimTo([p.description, p.construction, p.shapeLanguage, p.materials, p.palette, p.face, p.hair, p.signature, p.stillness && `stillness: ${p.stillness}`, p.movement && `movement: ${p.movement}`,
        (p.forms || []).length && `Also seen at: ${p.forms.map((f) => `${f.label} (${f.description})`).join('; ')}`].filter(Boolean).join('; '), 1000),
      role: 'protagonist',
    });
  }
  for (const c of direction.cast || []) {
    ours.push({
      id: `${CAST_SETS_SUBJECT_PREFIX}cast-${c.id}`.slice(0, 64),
      kind: 'character',
      name: trimTo(c.name, 120),
      description: trimTo([c.role, c.description, c.face, c.hair, c.wardrobe, c.stillness && `stillness: ${c.stillness}`, c.movement && `movement: ${c.movement}`].filter(Boolean).join('; '), 1000),
      role: 'supporting',
    });
  }
  for (const item of direction.props || []) {
    ours.push({
      id: `${CAST_SETS_SUBJECT_PREFIX}prop-${item.id}`.slice(0, 64),
      kind: 'object',
      name: trimTo(item.name, 120),
      description: trimTo([item.description, item.owner && `Used by ${item.owner}`].filter(Boolean).join('. '), 1000),
    });
  }
  for (const set of direction.sets || []) {
    ours.push({
      id: `${CAST_SETS_SUBJECT_PREFIX}set-${set.id}`.slice(0, 64),
      kind: 'place',
      name: trimTo(set.name, 120),
      description: trimTo([set.description, set.lighting && `Light: ${set.lighting}`].filter(Boolean).join(' '), 1000),
    });
  }
  // A re-approval keeps each subject's catalog link and keep-local choice.
  const previous = new Map((project?.concept?.subjects || []).map((s) => [s.id, s]));
  const fresh = ours
    .filter((s) => s.name && !taken.has(`${s.kind}:${s.name.toLowerCase()}`))
    .map((s) => {
      const prior = previous.get(s.id);
      if (prior?.kind !== s.kind) return s;
      return { ...s, ...(prior.ingredientId ? { ingredientId: prior.ingredientId } : {}), ...(prior.castForm ? { castForm: prior.castForm } : {}), ...(prior.localOnly ? { localOnly: true } : {}), ...(typeof prior.active === 'boolean' ? { active: prior.active } : {}) };
    });
  return [...authored, ...fresh.slice(0, MAX_SUBJECTS)].slice(0, MUSIC_VIDEO_MAX_SUBJECTS);
}
