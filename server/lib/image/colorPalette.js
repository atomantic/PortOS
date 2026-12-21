/** Collapse RGB bytes into a small share-weighted palette. Shared by mood-board taste extraction and look comparison. */

const MAX_COLORS = 8;

function hexByte(n) {
  return n.toString(16).padStart(2, '0');
}

/** Collapse RGB bytes into at most `maxColors` bands, widest share first. */
export function quantizePalette(rgb, maxColors = MAX_COLORS) {
  if (!rgb || rgb.length < 3) return [];
  const buckets = new Map();
  const pixels = Math.floor(rgb.length / 3);
  for (let i = 0; i < pixels; i++) {
    const r = rgb[i * 3] >> 4;
    const g = rgb[i * 3 + 1] >> 4;
    const b = rgb[i * 3 + 2] >> 4;
    const key = (r << 8) | (g << 4) | b;
    const cur = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    cur.n += 1;
    cur.r += rgb[i * 3];
    cur.g += rgb[i * 3 + 1];
    cur.b += rgb[i * 3 + 2];
    buckets.set(key, cur);
  }
  return [...buckets.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, maxColors)
    .map((bucket) => {
      const r = Math.round(bucket.r / bucket.n);
      const g = Math.round(bucket.g / bucket.n);
      const b = Math.round(bucket.b / bucket.n);
      return {
        hex: `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`,
        share: Math.round((bucket.n / pixels) * 1000) / 1000,
      };
    });
}
