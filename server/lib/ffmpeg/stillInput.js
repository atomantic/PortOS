/** Input options that turn one picture file into a steady video stream for an ffmpeg filter graph. */

// ffmpeg opens GIF and AVIF with demuxers that reject `-loop` ("Option loop not found"),
// so those loop with `-stream_loop` instead. Every other picture keeps the image reader's `-loop`.
const STREAM_LOOP_EXT = /\.(gif|avif)$/i;

export function stillInputOptions(path, fps) {
  const loop = STREAM_LOOP_EXT.test(path) ? ['-stream_loop', '-1'] : ['-loop', '1'];
  return fps ? [...loop, '-framerate', String(fps)] : loop;
}
