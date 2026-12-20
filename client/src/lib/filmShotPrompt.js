// Compose a Film shot's visual prompt from the director's text plus the work's world style, title, place and cast.
// Reuses the Writers Room storyboard composer so the same additions read the same way.

import {
  buildCharByKey, buildPlaceByKey, buildScenePromptParts, matchPlacesInText, matchSceneCharacters, matchScenePlace,
} from './scenePrompt.js';
import { listSheetPointers, LEGACY_SHEET_VARIANT_ID, readSheetPointer } from './sheetPointers.js';

/** What a shot's prompt starts as until the director edits it. */
export const scriptShotPrompt = (shot) => [shot.heading, shot.direction, shot.action].filter(Boolean).join('\n');

/** The speakers named in a shot's dialogue, without "(V.O.)"-style notes. */
export function shotSpeakers(shot) {
  const names = (shot.blocks || []).map((line) => String(line.name || '').replace(/\([^)]*\)/g, '').trim()).filter(Boolean);
  return [...new Set(names)];
}

const sheetFile = (character) => readSheetPointer(character, LEGACY_SHEET_VARIANT_ID) || listSheetPointers(character)[0]?.filename || null;

/**
 * `{ prompt, chips, referenceFiles }` for one shot. `chips` lists every addition the cast, place and
 * style could make (`{ id, label, text, dropped }`); an id in `dropped` is left out of `prompt` and
 * the references. `prompt` is exactly what is sent.
 */
export function composeShotPrompt({ title, shot, text, worldStyle = '', characters = [], places = [], dropped = [] }) {
  const out = new Set(dropped);
  const matchedCharacters = matchSceneCharacters(shotSpeakers(shot), buildCharByKey(characters));
  const matchedPlace = matchScenePlace(shot.heading, buildPlaceByKey(places)) || matchPlacesInText(shot.heading, places)[0] || null;
  const kept = matchedCharacters.filter((character) => !out.has(`char:${character.id}`));
  const { prompt } = buildScenePromptParts(
    out.has('scene-title') ? '' : title,
    { visualPrompt: text },
    kept,
    out.has('scene-style') ? '' : worldStyle,
    out.has('scene-setting') ? null : matchedPlace,
  );
  // The unfiltered parts give the chip text for an addition the director dropped, so it can be put back.
  const all = buildScenePromptParts(title, { visualPrompt: text }, [], worldStyle, matchedPlace).additions;
  const chips = all.map((addition) => ({ ...addition, dropped: out.has(addition.id) }));
  for (const character of matchedCharacters) {
    const description = (character.physicalDescription || character.description || '').trim();
    chips.push({ id: `char:${character.id}`, label: 'Character', text: description ? `${character.name}: ${description}` : character.name, dropped: out.has(`char:${character.id}`) });
  }
  const referenceFiles = [...new Set(kept.map(sheetFile).filter(Boolean))];
  return { prompt, chips, referenceFiles };
}
