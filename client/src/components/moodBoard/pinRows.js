// Places pins in full-width rows of whole pictures, left to right in board order, like a contact sheet.

export const PIN_GAP = 8;
// Room for the pin's menu button and its remove question.
export const NARROWEST_PIN = 64;

/**
 * The size of each pin's picture, in board order, from its `shapes` entry (width / height).
 *
 * Pictures in a row share a height and the row fills `width`, so nothing is cropped and the reading
 * order is the board order. Few pins get large pictures and many pins get smaller ones, down to an
 * area that still reads as a picture. From there on a row's breaks depend only on the pins before it,
 * so a new pin at the end leaves the rest in place.
 */
export function pinSizes(shapes, width, screenHeight) {
  const count = shapes.length;
  if (!count || !(width > 0)) return [];
  const usual = shapes.reduce((sum, shape) => sum + shape, 0) / count;
  const smallest = 40000 + width * 30;
  const share = (width * screenHeight * 0.9) / count;
  // Aim for rows that hold a whole number of usual-shaped pins, so a board of same-shaped stills lines up.
  const across = Math.min(count, Math.max(1, Math.ceil(width / (Math.sqrt(Math.max(smallest, share) * usual) + PIN_GAP) - 0.25)));
  const tallest = Math.max(200, screenHeight * 0.8);
  const target = Math.min(tallest, (width - PIN_GAP * (across - 1)) / (across * usual));

  const fullHeight = (pins) => (width - PIN_GAP * (pins.length - 1)) / pins.reduce((sum, shape) => sum + shape, 0);
  // The last row reaches the edge when that makes it no taller than `lastLimit`, else it keeps the usual height.
  const layOut = (pins, lastLimit) => {
    const sizes = [];
    let row = [];
    const place = (height) => {
      for (const shape of row) sizes.push({ width: Math.floor(height * shape * 10) / 10, height: Math.round(height) });
      row = [];
    };
    // A row that cannot fill the width keeps about the usual height, but no pin becomes a sliver.
    const placeShort = () => place(Math.min(fullHeight(row), Math.max(target, NARROWEST_PIN / Math.min(...row))));
    for (const shape of pins) {
      const before = row.length ? fullHeight(row) : Infinity;
      const after = fullHeight([...row, shape]);
      // Break where the row's height is nearest the target: before this pin, or after it.
      if (after < target && before / target < target / after) place(before);
      // A panorama beside a tall picture would squeeze it to a sliver, so the panorama starts a row.
      else if (row.length && after * Math.min(...row, shape) < NARROWEST_PIN) placeShort();
      row.push(shape);
      if (fullHeight(row) <= target) place(fullHeight(row));
    }
    const short = row.length > 0 && fullHeight(row) >= lastLimit;
    if (short) placeShort();
    else if (row.length) place(fullHeight(row));
    return { sizes, short };
  };

  const rows = layOut(shapes, target * 1.25);
  // On a board that fits about one screen, a short last row is a hole in the first view. Filling rows from
  // the end instead leaves the odd pins in the first row, where they fill the width as larger pictures.
  if (rows.short && share > smallest) {
    const fromEnd = layOut([...shapes].reverse(), Math.min(tallest, target * 2.2));
    if (!fromEnd.short) return fromEnd.sizes.reverse();
  }
  return rows.sizes;
}
