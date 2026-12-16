/**
 * The style prompt a DAW session sends to Suno: the user's words as written,
 * then each session fact (tempo, key, meter, lanes) they left switched on.
 *
 * A pure leaf: the DAW drawer imports it to show the exact text before a send,
 * and the server composes the sent text with the same function.
 */

export const DAW_SUNO_STYLE_MAX = 1000;
// Suno's audio-upload window for a cover or extension source.
export const DAW_SUNO_INGREDIENT_MIN_SEC = 6;
export const DAW_SUNO_INGREDIENT_MAX_SEC = 120;
export const DAW_SUNO_CHIP_IDS = Object.freeze(['tempo', 'key', 'meter', 'lanes']);

/** The session facts offered as chips; `laneIds` narrows the lane list to an ingredient's lanes. */
export function dawSunoChips(session, laneIds = null) {
  const lanes = session.lanes.filter((lane) => lane.kind !== 'lyrics' && (!laneIds?.length || laneIds.includes(lane.id)));
  const [beats, unit] = session.timeSignature;
  const key = session.key?.trim();
  return [
    { id: 'tempo', label: 'Tempo', text: `${Math.round(session.bpm)} BPM` },
    key ? { id: 'key', label: 'Key', text: `key of ${key}` } : null,
    { id: 'meter', label: 'Meter', text: `${beats}/${unit} time` },
    lanes.length ? { id: 'lanes', label: 'Lanes', text: `built from ${lanes.map((lane) => lane.name).join(', ')}` } : null,
  ].filter(Boolean);
}

/** The exact style text sent: the written prompt first, then the chosen chips in chip order. */
export function composeDawSunoStyle({ stylePrompt = '', chips, chipIds = [] }) {
  const written = stylePrompt.trim();
  return [written, ...chips.filter((chip) => chipIds.includes(chip.id)).map((chip) => chip.text)].filter(Boolean).join(', ');
}
