// Derive approximate camera-space normals from an existing relative (inverse) depth image.

const MAX_PIXELS = 4_194_304;

// A three-tap average dampens steps introduced by the browser's 8-bit canvas.
// The slope multiplier is a visual scale, not a calibration to metric depth.
// Image coordinates run down; the resulting normal uses +Y up and +Z forward.
export function relativeDepthNormals(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width * height > MAX_PIXELS || rgba.length !== width * height * 4) {
    throw new Error('Depth map dimensions exceed the browser normals limit.');
  }
  const value = (x, y) => rgba[(Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))) * 4] / 255;
  const averaged = (x, y, dx, dy) => (value(x - dx, y - dy) + 2 * value(x, y) + value(x + dx, y + dy)) / 4;
  const result = new Uint8ClampedArray(rgba.length);
  const scale = Math.max(width, height) * 0.1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (averaged(x + 1, y, 0, 1) - averaged(x - 1, y, 0, 1)) * scale;
      const dy = (averaged(x, y + 1, 1, 0) - averaged(x, y - 1, 1, 0)) * scale;
      const length = Math.hypot(dx, dy, 1);
      const i = (y * width + x) * 4;
      result[i] = (1 - dx / length) * 127.5;
      result[i + 1] = (1 + dy / length) * 127.5;
      result[i + 2] = (1 + 1 / length) * 127.5;
      result[i + 3] = 255;
    }
  }
  return result;
}

export async function makeApproximateNormalsFile(depthKey) {
  const image = new Image();
  image.src = `/data/images/${encodeURIComponent(depthKey)}`;
  await image.decode();
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (width * height > MAX_PIXELS || width < 2 || height < 2) throw new Error('Use a depth map no larger than 4 megapixels, at its original dimensions.');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Image canvas is unavailable.');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  pixels.data.set(relativeDepthNormals(pixels.data, width, height));
  context.putImageData(pixels, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Cannot encode the derived normals.');
  // The catalog's existing-map attachment records the original portrait lineage.
  return new File([blob], 'approximate-depth-normals.png', { type: 'image/png' });
}
