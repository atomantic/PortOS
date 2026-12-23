/**
 * Format seconds as an M:SS.ss timecode, rounding before the minute split so it never prints "0:60".
 *
 * Browser-safe: no imports. Negative or non-finite input renders as zero.
 */
export function formatTimecode(seconds, digits = 2) {
  const scale = 10 ** digits;
  const units = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * scale) : 0;
  const minutes = Math.floor(units / (60 * scale));
  const rest = (units - minutes * 60 * scale) / scale;
  return `${minutes}:${rest.toFixed(digits).padStart(digits ? 3 + digits : 2, '0')}`;
}
