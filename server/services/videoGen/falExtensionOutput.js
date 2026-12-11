/** Keeps just the generated interval from a measured Seedance extension, before publishing the new take. */
import { probeVideoGeometry, trimVideoFromFrame } from '../../lib/ffmpeg.js';

export async function prepareFalExtensionOutput(path, { source, seconds, direction }) {
  const measured = await probeVideoGeometry(path);
  if (!measured || Math.abs((measured.width / measured.height) / (source.width / source.height) - 1) > 0.02) {
    throw new Error('Could not verify the extension output dimensions against its source');
  }
  const { fps, numFrames } = measured;
  const generatedFrames = Math.round(seconds * fps);
  // Encoders can include one extra boundary frame. Use decoded video timing, not the container's audio tail.
  if (Math.abs(numFrames - generatedFrames) <= 1) return;
  const sourceFrames = numFrames - generatedFrames;
  // fal can condition a long forward extension on the last 30.2s of its source.
  const possibleSourceLengths = [source.durationSec, Math.min(source.durationSec, 30.2)];
  if (!possibleSourceLengths.some((length) => Math.abs(sourceFrames - Math.round(length * fps)) <= 1)) {
    throw new Error('Could not identify the generated interval in the extension output');
  }
  const startFrame = direction === 'before' ? 0 : sourceFrames;
  const result = await trimVideoFromFrame(path, path, { startFrame, endFrame: startFrame + generatedFrames, fps });
  if (!result.ok) throw new Error(`Could not keep the generated extension interval: ${result.reason}`);
}
