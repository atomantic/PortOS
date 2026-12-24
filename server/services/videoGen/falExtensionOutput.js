/** Keeps just the generated interval from a measured Seedance extension, before publishing the new take. */
import { probeVideoGeometry, trimVideoFromFrame } from '../../lib/ffmpeg.js';

// The delivered file does not change, so checking the render again cannot give a usable take.
const unusable = (message) => Object.assign(new Error(message), { noResult: true });

export async function prepareFalExtensionOutput(path, { source, seconds, direction }) {
  const measured = await probeVideoGeometry(path);
  const mismatch = 'Could not verify the extension output dimensions against its source';
  if (!measured) throw new Error(mismatch);
  if (Math.abs((measured.width / measured.height) / (source.width / source.height) - 1) > 0.02) throw unusable(mismatch);
  const { fps, numFrames } = measured;
  const generatedFrames = Math.round(seconds * fps);
  // Encoders can include one extra boundary frame. Use decoded video timing, not the container's audio tail.
  if (Math.abs(numFrames - generatedFrames) <= 1) return;
  const sourceFrames = numFrames - generatedFrames;
  // fal can condition a long forward extension on the last 30.2s of its source.
  const possibleSourceLengths = [source.durationSec, Math.min(source.durationSec, 30.2)];
  if (!possibleSourceLengths.some((length) => Math.abs(sourceFrames - Math.round(length * fps)) <= 1)) {
    throw unusable('Could not identify the generated interval in the extension output');
  }
  const startFrame = direction === 'before' ? 0 : sourceFrames;
  const result = await trimVideoFromFrame(path, path, { startFrame, endFrame: startFrame + generatedFrames, fps });
  if (!result.ok) throw new Error(`Could not keep the generated extension interval: ${result.reason}`);
}
