// Places pins in full-width rows of whole pictures, left to right in board order, like a contact sheet.

export const PIN_GAP = 8;
// Room for the pin's menu button and its remove question.
export const NARROWEST_PIN = 64;

/**
 * The size of each pin's picture, in board order, from its `shapes` entry (width / height).
 *
 * Pictures in a row share a height and the row fills `width`, so nothing is cropped and the reading
 * order is the board order. Few pins get large pictures and many pins get smaller ones, down to an
 * area that still reads as a picture. A row's breaks depend only on the pins before it, so a new pin
 * at the end leaves the rest in place.
 */
export function pinSizes(shapes, width, screenHeight) {
  const count = shapes.length;
  if (!count || !(width > 0)) return [];
  const usual = shapes.reduce((sum, shape) => sum + shape, 0) / count;
  const area = Math.max(40000 + width * 30, (width * screenHeight * 0.9) / count);
  // Aim for rows that hold a whole number of usual-shaped pins, so a board of same-shaped stills lines up.
  const across = Math.min(count, Math.max(1, Math.ceil(width / (Math.sqrt(area * usual) + PIN_GAP) - 0.25)));
  const tallest = Math.max(200, screenHeight * 0.8);
  const target = Math.min(tallest, (width - PIN_GAP * (across - 1)) / (across * usual));

  const sizes = [];
  let row = [];
  const fullHeight = (pins) => (width - PIN_GAP * (pins.length - 1)) / pins.reduce((sum, shape) => sum + shape, 0);
  // A row that cannot fill the width keeps about the usual height, but no pin becomes a sliver.
  const placeShort = () => place(Math.min(fullHeight(row), Math.max(target, NARROWEST_PIN / Math.min(...row))));
  const place = (height) => {
    for (const shape of row) sizes.push({ width: Math.floor(height * shape * 10) / 10, height: Math.round(height) });
    row = [];
  };
  for (const shape of shapes) {
    const before = row.length ? fullHeight(row) : Infinity;
    const after = fullHeight([...row, shape]);
    // Break where the row's height is nearest the target: before this pin, or after it.
    if (after < target && before / target < target / after) place(before);
    // A panorama beside a tall picture would squeeze it to a sliver, so the panorama starts a row.
    else if (row.length && after * Math.min(...row, shape) < NARROWEST_PIN) placeShort();
    row.push(shape);
    if (fullHeight(row) <= target) place(fullHeight(row));
  }
  // An almost full last row reaches the edge; a short one keeps the usual height.
  if (row.length && fullHeight(row) < target * 1.25) place(fullHeight(row));
  else if (row.length) placeShort();
  return sizes;
}
