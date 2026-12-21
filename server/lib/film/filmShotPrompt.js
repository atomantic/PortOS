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
import { cameraPromptAdditions } from './camera/filmCameraSetups.js';

/** What a shot's prompt starts as until the director edits it. */
export const scriptShotPrompt = (shot) => [shot.heading, shot.direction, shot.action].filter(Boolean).join('\n');

/** The speakers named in a shot's dialogue, without "(V.O.)"-style notes. */
export function shotSpeakers(shot) {
  const names = (shot.blocks || []).map((line) => String(line.name || '').replace(/\([^)]*\)/g, '').trim()).filter(Boolean);
  return [...new Set(names)];
}

const sheetFile = (character) => readSheetPointer(character, LEGACY_SHEET_VARIANT_ID) || listSheetPointers(character)[0]?.filename || null;

/**
 * `{ prompt, additions, chips, referenceFiles, references }` for one shot. `chips` lists every addition the cast, place,
 * style, the shot's effective camera setup (`filmShotCamera`, #25113) and its `screenTravel` (#25030) could make
 * (`{ id, label, text, dropped }`); an id in `dropped` is left out of `prompt` and the references. `prompt` is exactly
 * what is sent and `additions` the labelled parts of it.
 */
export function composeShotPrompt({ title, shot, text, worldStyle = '', characters = [], places = [], dropped = [], screenTravel = null, mirrored = false, camera = null }) {
  const out = new Set(dropped);
  // Speakers first, then anyone the shot's action, direction or prompt names (silent characters), once each.
  const matchedCharacters = [...matchSceneCharacters(shotSpeakers(shot), buildCharByKey(characters))];
  const seen = new Set(matchedCharacters.map((character) => character.id));
  for (const character of matchCharactersInText([shot.action, shot.direction, text].filter(Boolean).join(' '), characters)) {
    if (!seen.has(character.id)) { seen.add(character.id); matchedCharacters.push(character); }
  }
  const matchedPlace = matchScenePlace(shot.heading, buildPlaceByKey(places)) || matchPlacesInText(shot.heading, places)[0] || null;
  const kept = matchedCharacters.filter((character) => !out.has(`char:${character.id}`));
  const parts = buildScenePromptParts(
    out.has('scene-title') ? '' : title,
    { visualPrompt: text },
    kept,
    out.has('scene-style') ? '' : worldStyle,
    out.has('scene-setting') ? null : matchedPlace,
  );
  const travelText = screenTravelPromptText(screenTravel, { mirrored });
  const direction = [...cameraPromptAdditions(camera), ...(travelText ? [{ id: 'screen-travel', label: 'Screen travel', text: travelText }] : [])];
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
  const references = [];
  for (const character of kept) {
    const filename = sheetFile(character);
    if (filename && !references.some((reference) => reference.filename === filename)) references.push({ name: character.name, filename });
  }
  return { prompt, additions, chips, referenceFiles: references.map((reference) => reference.filename), references };
}
