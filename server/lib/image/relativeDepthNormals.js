/**
 * Derive approximate screen-space normals from a relative (inverse) depth image.
 *
 * Advisory shape guidance only: relative depth has no metric scale, so these
 * are not measured geometry or a tangent-space UV texture. Pure.
 */

// Bounds the synchronous pixel work of one locally computed map.
export const MAX_LOCAL_MAP_PIXELS = 4_194_304;

/**
 * RGB normals for one plane of depth samples (near = high, 0 to `max`).
 *
 * A three-tap average dampens quantization steps. The slope multiplier is a
 * visual scale, not a calibration to metric depth. Image coordinates run down;
 * the resulting normal uses +Y up and +Z forward.
 */
export function relativeDepthNormals(depth, width, height, max = 65535) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2
    || width * height > MAX_LOCAL_MAP_PIXELS || depth.length !== width * height) {
    throw new Error('Depth map dimensions exceed the local normals limit.');
  }
  const value = (x, y) => depth[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))] / max;
  const averaged = (x, y, dx, dy) => (value(x - dx, y - dy) + 2 * value(x, y) + value(x + dx, y + dy)) / 4;
  const result = new Uint8ClampedArray(depth.length * 3);
  const scale = Math.max(width, height) * 0.1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (averaged(x + 1, y, 0, 1) - averaged(x - 1, y, 0, 1)) * scale;
      const dy = (averaged(x, y + 1, 1, 0) - averaged(x, y - 1, 1, 0)) * scale;
      const length = Math.hypot(dx, dy, 1);
      const i = (y * width + x) * 3;
      result[i] = (1 - dx / length) * 127.5;
      result[i + 1] = (1 + dy / length) * 127.5;
      result[i + 2] = (1 + 1 / length) * 127.5;
    }
  }
  return result;
}
