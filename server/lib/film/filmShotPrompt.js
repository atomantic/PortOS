// Compose a Film shot's visual prompt from the director's text plus the work's world style, title, place and cast.
//
// Reuses the Writers Room storyboard composer so the same additions read the same way.
// Shared by the shot panel (client re-export) and the stills batch (server), so the prompt the panel
// shows is the prompt the batch sends.

import {
  buildCharByKey, buildPlaceByKey, buildScenePromptParts, matchCharactersInText, matchPlacesInText, matchSceneCharacters, matchScenePlace,
} from '../scenePrompt.js';
import { listSheetPointers, LEGACY_SHEET_VARIANT_ID, readSheetPointer } from '../sheetPointers.js';
import { screenTravelPromptText } from '../video/screenTravel.js';
import { shotViewText } from '../video/shotPromptViews.js';
import { cameraPromptAdditions } from './camera/filmCameraSetups.js';
import { filmDefaultTake } from './filmScript.js';

/** What a shot's prompt starts as until the director edits it. */
export const scriptShotPrompt = (shot) => [shot.heading, shot.direction, shot.action].filter(Boolean).join('\n');

/**
 * The editable motion text a clip made from a still starts as (#25114): the shot's action (else its direction)
 * and a final hold. The still already shows who and where, so nothing from the frame's description is repeated.
 */
export function suggestedMotionPrompt(shot) {
  const action = String(shot?.action || shot?.direction || '').replace(/\s+/g, ' ').trim();
  if (!action) return '';
  return `${/[.!?]$/.test(action) ? action : `${action}.`} Hold the final frame for one beat.`;
}

/** The still a clip of this shot starts from (its default still take), or null. A provisional shot files no take, so it has none. */
export const shotStartImage = (shot) => (shot?.estimated ? null : filmDefaultTake(shot, { kind: 'still' })?.filename ?? null);

/**
 * The motion text a clip of this shot sends (#25114), or null when the clip uses the full visual prompt: Motion
 * from still is off, or there is no start frame. The saved motion text, else the suggestion from the shot's action.
 * `saved` is the shot's finishing entry; the saved text is kept while the start frame is away.
 */
export function shotMotionText(shot, saved, { startImage = shotStartImage(shot) } = {}) {
  if (saved?.motionMode !== true || !startImage) return null;
  return shotViewText('clip', { motion: saved.motionPrompt, frame: suggestedMotionPrompt(shot) });
}

/** The speakers named in a shot's dialogue, without "(V.O.)"-style notes. */
export function shotSpeakers(shot) {
  const names = (shot.blocks || []).map((line) => String(line.name || '').replace(/\([^)]*\)/g, '').trim()).filter(Boolean);
  return [...new Set(names)];
}

/** The cast a shot involves (speakers first, then anyone its action, direction or `text` names or a `picked` reference shows, once each) and its place. */
export function matchShotCast(shot, text, { characters = [], places = [], picked = null }) {
  const matched = [...matchSceneCharacters(shotSpeakers(shot), buildCharByKey(characters))];
  const seen = new Set(matched.map((character) => character.id));
  const pickedNames = (role) => (picked ?? []).filter((reference) => reference.role === role).map((reference) => reference.name).join('. ');
  const named = [shot.action, shot.direction, text].filter(Boolean).join(' ');
  for (const character of [...matchCharactersInText(named, characters), ...matchCharactersInText(pickedNames('character'), characters)]) {
    if (!seen.has(character.id)) { seen.add(character.id); matched.push(character); }
  }
  return { characters: matched, place: matchScenePlace(shot.heading, buildPlaceByKey(places)) || matchPlacesInText(shot.heading, places)[0]
    || matchPlacesInText(pickedNames('set'), places)[0] || null };
}

/** The sheet the director or bible chose for a character, or null. */
export const explicitSheetFile = (character) => readSheetPointer(character, LEGACY_SHEET_VARIANT_ID) || listSheetPointers(character)[0]?.filename || null;

// `guideSheets` (from `loadWorkCast`) stands in only when there is exactly one; several wait for the director's choice.
const sheetFile = (character) => explicitSheetFile(character) || (character.guideSheets?.length === 1 ? character.guideSheets[0].filename : null);

/**
 * `{ prompt, additions, chips, referenceFiles, references, guideChoices, motion }` for one shot. `chips` lists every addition the cast, place,
 * style, the shot's effective camera setup (`filmShotCamera`, #25113) and its `screenTravel` (#25030) could make
 * (`{ id, label, text, dropped }`); an id in `dropped` is left out of `prompt` and the references. `prompt` is exactly
 * what is sent and `additions` the labelled parts of it.
 *
 * `motion` (a string, from `shotMotionText`) composes a clip made from a still (#25114): the director's motion text
 * as written, then the camera's support and move and the screen travel. The title, world style, place, cast
 * descriptions and the camera's composition are left out because the start frame already shows them, and no
 * automatic reference sheets are carried. `motion: true` comes back so callers can say which prompt was built.
 *
 * `picked` (a list, from the shot's finishing) replaces the automatic sheets with the director's own references, and
 * the cast and place they show join the ones the text names.
 */
export function composeShotPrompt({ title, shot, text, worldStyle = '', characters = [], places = [], dropped = [], screenTravel = null, mirrored = false, camera = null, motion = null, picked = null }) {
  const chosen = picked?.map(({ name, filename }) => ({ name, filename }));
  const out = new Set(dropped);
  const travelText = screenTravelPromptText(screenTravel, { mirrored });
  const travel = travelText ? [{ id: 'screen-travel', label: 'Screen travel', text: travelText }] : [];
  if (typeof motion === 'string') {
    const direction = [...cameraPromptAdditions(camera, { motion: true }), ...travel];
    const sent = direction.filter((addition) => !out.has(addition.id));
    return {
      prompt: [motion.trim(), ...sent.map((addition) => addition.text)].filter(Boolean).join(' '),
      additions: sent,
      chips: direction.map((addition) => ({ ...addition, dropped: out.has(addition.id) })),
      referenceFiles: (chosen ?? []).map((reference) => reference.filename),
      references: chosen ?? [],
      guideChoices: [],
      motion: true,
    };
  }
  const { characters: matchedCharacters, place: matchedPlace } = matchShotCast(shot, text, { characters, places, picked });
  const kept = matchedCharacters.filter((character) => !out.has(`char:${character.id}`));
  const parts = buildScenePromptParts(
    out.has('scene-title') ? '' : title,
    { visualPrompt: text },
    kept,
    out.has('scene-style') ? '' : worldStyle,
    out.has('scene-setting') ? null : matchedPlace,
  );
  const direction = [...cameraPromptAdditions(camera), ...travel];
  const sent = direction.filter((addition) => !out.has(addition.id));
  const prompt = [parts.prompt, ...sent.map((addition) => addition.text)].filter(Boolean).join(' ');
  const additions = [...parts.additions, ...sent];
  // The unfiltered parts give the chip text for an addition the director dropped, so it can be put back.
  const all = buildScenePromptParts(title, { visualPrompt: text }, [], worldStyle, matchedPlace).additions;
  const chips = [...all, ...direction].map((addition) => ({ ...addition, dropped: out.has(addition.id) }));
  for (const character of matchedCharacters) {
    const description = (character.physicalDescription || character.description || '').trim();
    chips.push({ id: `char:${character.id}`, label: 'Character', text: description ? `${character.name}: ${description}` : character.name, dropped: out.has(`char:${character.id}`) });
  }
  // One reference per sheet file, named for the first kept character that points at it.
  const references = chosen ?? [];
  for (const character of chosen ? [] : kept) {
    const filename = sheetFile(character);
    if (filename && !references.some((reference) => reference.filename === filename)) references.push({ name: character.name, filename });
  }
  const guideChoices = (chosen ? [] : kept).filter((character) => !explicitSheetFile(character) && character.guideSheets?.length > 1)
    .map((character) => ({ characterId: character.id, name: character.name, options: character.guideSheets }));
  return { prompt, additions, chips, referenceFiles: references.map((reference) => reference.filename), references, guideChoices, motion: false };
}
