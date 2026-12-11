/**
 * Shared panel wording and ruler scale for the face, headless-front and back photographic sheets.
 *
 * The comparison sheet (two people, services/catalog/catalogComparisonSheet.js)
 * and the single-character standard sheet (services/universeCharacterSheet.js)
 * draw the same three panels per person: one large face, a headless FRONT and a
 * BACK, measured by a ruler beside the standing figures. Keeping the panel text
 * and the ruler arithmetic in one place keeps a person's half of a comparison
 * sheet and their own standard sheet drawn to one standard.
 */

export const FACE_PORTRAIT_FRAMING = 'showing the whole head with a little space above the hair, the chin, the full neck and the collar, relaxed natural expression, looking at the camera';
export const HEADLESS_FRONT_VIEW = 'FRONT, a full-body standing view from the front with the head absent, the figure ending cleanly at the neck inside the collar like a headless display mannequin, with no face and no hair';
export const BACK_VIEW = 'BACK, a full-body standing view from behind, including the back of the head and hair';

export const RIGHT_BODY_RULER = 'Place one vertical ruler at the far right, in clear space just to the right of the full-body BACK view. It measures standing body height only; do not put a ruler, ticks or height labels beside the face portrait.';

const feetAndInches = (inches) => `${Math.floor(inches / 12)} ft${inches % 12 ? ` ${inches % 12} in` : ''}`;
const intervals = (value) => String(Math.round(value * 10) / 10);

/** A shared imperial scale, independent of the units on the character record. */
export function rulerScaleLine(people) {
  const single = people.length === 1;
  const ruler = single ? 'The ruler' : 'Each ruler';
  const measured = people.filter((person) => Number.isFinite(person.height?.cm));
  const tallest = measured.length ? Math.max(...measured.map((person) => person.height.cm)) : null;
  const top = tallest === null ? 8 : Math.ceil((tallest / 2.54 + 6) / 12);
  const marks = Array.from({ length: top + 1 }, (_, foot) => `${foot} ft`).join(', ');
  const align = measured.map((person) => {
    const inches = Math.round(person.height.cm / 2.54);
    return `on ${person.name}'s ruler, place a small "${person.name}: ${feetAndInches(inches)}" label at ${intervals(inches / 12)} of the ${top} intervals up from the floor, aligned with the crown of the standing BACK view`;
  });
  return [
    `${ruler} is visibly titled "FULL-BODY HEIGHT (ft / in)" and runs from 0 ft at the shared floor line to ${top} ft, well above the tallest standing body, in ${top} equal one-foot intervals.`,
    `Label the long ticks at every whole foot (${marks}). Label shorter ticks at each half foot using feet and inches (for example, "1 ft 6 in"). No metric markings or other ticks.`,
    align.length ? `Standing height labels: ${align.join('; ')}. Keep each label inside the ruler column, never over the figure or portrait.` : '',
    measured.length < people.length ? 'Do not add a person-specific height label for any unmeasured figure.' : '',
  ].filter(Boolean).join(' ');
}

/**
 * One person's description block. `heading` opens it ("LEFT HALF: Ana." on a
 * comparison sheet); `common` is extractCharacterPromptCommon's field bag and
 * `height` resolveHeight's result or null.
 */
export function sheetPersonBlock(heading, { common, height }) {
  const { age, physical, visualIdentity, special, wardrobeLine, propsLine } = common;
  return [
    heading,
    age ? `Age: ${age}, and they look exactly that age.` : '',
    height ? `Height: ${height.text}.` : '',
    physical ? `Physical description: ${physical}` : '',
    visualIdentity ? `Facial identity: ${visualIdentity}` : '',
    special ? `Distinctive traits: ${special}` : '',
    wardrobeLine ? `Wardrobe, identical in every view: ${wardrobeLine}.` : '',
    propsLine ? `Carried or worn where natural: ${propsLine}.` : '',
  ].filter(Boolean).join(' ');
}
