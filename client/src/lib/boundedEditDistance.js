// Test whether two strings are within a bounded Damerau-Levenshtein distance.

function withinOneEdit(left, right) {
  if (left.length > right.length) return withinOneEdit(right, left);
  const length = left.length;
  let index = 0;
  while (index < length && left[index] === right[index]) index += 1;

  if (left.length < right.length) {
    // Skip the inserted character in the longer string.
    let tail = index;
    while (tail < length && left[tail] === right[tail + 1]) tail += 1;
    return tail === length;
  }
  if (index === length) return true;
  // A matching tail after the first mismatch is a substitution. An adjacent
  // swap must cross-match both characters and leave the rest of the tail equal.
  if (left[index + 1] === right[index] && left[index] === right[index + 1]) index += 1;
  index += 1;
  while (index < length && left[index] === right[index]) index += 1;
  return index === length;
}

export function isWithinEditDistance(left, right, limit) {
  const lengthDifference = Math.abs(left.length - right.length);
  if (lengthDifference > limit) return false;
  if (limit === 0) return left === right;
  if (lengthDifference <= 1 && withinOneEdit(left, right)) return true;
  if (limit === 1) return false;

  // Only the diagonal band can reach the bound. Remember prior character
  // positions so a swap can overlap an insertion/deletion (e.g. ca → abc).
  const stride = 2 * limit + 1;
  const outside = limit + 1;
  const distance = new Uint32Array((left.length + 1) * stride).fill(outside);
  // Prefix lengths (row, column) have column - row displacement in the band.
  const offsetOf = (row) => row * (stride - 1) + limit;
  for (let column = 0; column <= Math.min(limit, right.length); column += 1) {
    distance[limit + column] = column;
  }
  const lastRows = new Map();
  for (let row = 1; row <= left.length; row += 1) {
    const offset = offsetOf(row);
    const char = left[row - 1];
    let lastColumn = 0;
    let rowMinimum = outside;
    if (row <= limit) {
      distance[offset] = row;
      rowMinimum = row;
    }
    for (let column = Math.max(1, row - limit); column <= Math.min(right.length, row + limit); column += 1) {
      const other = right[column - 1];
      const previousRow = lastRows.get(other);
      const equal = char === other;
      const swap = previousRow && lastColumn && Math.abs(previousRow - lastColumn) <= limit
        ? distance[offsetOf(previousRow - 1) + lastColumn - 1] + row - previousRow + column - lastColumn - 1
        : outside;
      const cell = offset + column;
      const value = Math.min(
        column > row - limit ? distance[cell - 1] + 1 : outside,
        column < row + limit ? distance[cell - stride + 1] + 1 : outside,
        distance[cell - stride] + Number(!equal),
        swap,
      );
      distance[cell] = value;
      rowMinimum = Math.min(rowMinimum, value);
      if (equal) lastColumn = column;
    }
    if (rowMinimum > limit) return false;
    lastRows.set(char, row);
  }
  return distance[offsetOf(left.length) + right.length] <= limit;
}
