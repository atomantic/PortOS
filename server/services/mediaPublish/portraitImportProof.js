/** Exact decoded picture and presentation-clock proof for a previously authored
 * MP4. A fixed trusted replay is a verifier, never a replacement for its bytes.
 */
import { createHash } from 'node:crypto';
import { findFfmpeg, findFfprobe, runFfmpegProcess, FFMPEG_SCAN_TIMEOUT_MS } from '../../lib/ffmpeg.js';
import { portraitError } from './portraitDesignRender.js';
import { readMp4TrackSize } from '../../lib/video/mp4TrackSize.js';
import { PORTRAIT_WIDTH, PORTRAIT_HEIGHT } from '../../lib/film/portraitDesign.js';

async function decodedFrameDigest(path, count) {
  const bin = await findFfmpeg();
  if (!bin) throw portraitError('FFmpeg is required to verify the authored video.');
  const hash = createHash('sha256');
  let pending = '', seen = 0, failed = false;
  function line(raw) {
    if (!raw || raw.startsWith('#')) return;
    const columns = raw.split(',').map(value => value.trim());
    if (columns.length !== 6 || columns[0] !== '0' || !/^[a-f0-9]{64}$/i.test(columns[5])) { failed = true; return; }
    hash.update(columns[5].toLowerCase() + '\n');
    seen++;
    if (seen > count) failed = true;
  }
  const result = await runFfmpegProcess({ bin, args: ['-v','error','-xerror','-i',path,'-map','0:v:0','-an','-c:v','rawvideo','-pix_fmt','yuv420p','-fps_mode','passthrough','-f','framehash','-hash','sha256','-'],
    timeoutMs: FFMPEG_SCAN_TIMEOUT_MS, onStdout: chunk => {
      if (failed) return;
      const lines = (pending + chunk.toString()).split(/\r?\n/);
      pending = lines.pop();
      if (pending.length > 4096) { failed = true; return; }
      for (const row of lines) line(row.trim());
    } });
  if (pending) line(pending.trim());
  if (!result.ok || failed || seen !== count) throw portraitError('Cannot establish all decoded authored-portrait frame identities.');
  return hash.digest('hex');
}

async function clocks(path) {
  const bin = await findFfprobe();
  if (!bin) throw portraitError('FFprobe is required to verify authored video timing.');
  let output = '';
  const streams = await runFfmpegProcess({ bin, args: ['-v','error','-show_entries','stream=index,codec_type,codec_name,pix_fmt,width,height,color_range,color_space,color_transfer,color_primaries,chroma_location,field_order:stream_disposition=attached_pic,default:stream_side_data=side_data_type,rotation','-of','json',path],
    timeoutMs: FFMPEG_SCAN_TIMEOUT_MS, onStdout: chunk => { output += chunk.toString(); } });
  let layout;
  try { layout = JSON.parse(output).streams; } catch { /* refusal below */ }
  if (!streams.ok || !Array.isArray(layout) || layout.filter(stream => stream.codec_type === 'video').length !== 1
      || layout.some(stream => !['video','audio'].includes(stream.codec_type) || stream.disposition?.attached_pic
        || stream.side_data_list?.some(data => /display matrix/i.test(data.side_data_type || '') || (data.rotation !== undefined && data.rotation !== 0)))) throw portraitError('Authored portrait verification requires one ordinary video stream and only its original audio streams.');
  const frames = new Map(layout.map(stream => [stream.index, { type: stream.codec_type, times: [] }]));
  let pending = '', failed = false;
  const consume = line => {
    if (!line.trim()) return;
    const fields = Object.fromEntries(line.split('|').map(field => field.split('=', 2)));
    if (!fields.media_type) return; // optional frame side data, not a frame
    const row = frames.get(Number(fields.stream_index));
    const time = Number(fields.best_effort_timestamp_time);
    if (!row || !fields.best_effort_timestamp_time || !Number.isFinite(time) || row.type !== fields.media_type) { failed = true; return; }
    row.times.push(time);
  };
  const result = await runFfmpegProcess({ bin, args: ['-v','error','-show_frames','-show_entries','frame=media_type,stream_index,best_effort_timestamp_time','-of','compact=p=0:nk=0',path],
    timeoutMs: FFMPEG_SCAN_TIMEOUT_MS, onStdout: chunk => {
      if (failed) return;
      const lines = (pending + chunk.toString()).split(/\r?\n/);
      pending = lines.pop();
      if (pending.length > 4096) { failed = true; return; }
      for (const row of lines) consume(row);
    } });
  if (pending) consume(pending);
  if (!result.ok || failed || [...frames.values()].some(row => !row.times.length)) throw portraitError('Cannot establish exact source and authored presentation clocks.');
  const ordered = [...frames.values()].sort((a,b) => b.type.localeCompare(a.type));
  const display = layout.filter(stream => stream.codec_type === 'video').map(stream => ({
    codec: stream.codec_name, format: stream.pix_fmt, width: stream.width, height: stream.height, range: stream.color_range, space: stream.color_space,
    transfer: stream.color_transfer, primaries: stream.color_primaries, location: stream.chroma_location, field: stream.field_order
  }))[0];
  const defaults = layout.filter(stream => stream.codec_type === 'audio').map(stream => stream.disposition?.default ?? 0);
  return { ordered, display, defaults };
}

function compareClocks(source, candidate, frames) {
  if (source.length !== candidate.length) throw portraitError('Authored video stream counts differ.');
  let maxDrift = 0;
  for (const [index, before] of source.entries()) {
    const after = candidate[index];
    if (before.type !== after.type || before.times.length !== after.times.length
      || (before.type === 'video' && before.times.length !== frames)) throw portraitError('The authored clip changed frame or audio timing.');
    for (const [i, start] of before.times.entries()) maxDrift = Math.max(maxDrift, Math.abs(start - after.times[i]));
  }
  // A 1/1000 container clock and 24fps can differ by a single millisecond.
  // This is far below one frame or one AAC packet, and is not a duration-only
  // comparison. Every decoded audio/video timestamp must independently agree.
  if (maxDrift > 0.002) throw portraitError('The authored clip changed frame or audio timing.');
  return maxDrift;
}

export async function verifyAuthoredPortrait({ sourcePath, candidatePath, referencePath, frameCount }) {
  // A tkhd header can scale or transform the displayed video without changing
  // any decoded sample or timestamp. Check both containers before decoding.
  const displayTracks = await Promise.all([candidatePath, referencePath].map(path => readMp4TrackSize(path, { strictIdentity: true }).catch(() => null)));
  if (displayTracks.some(track => track?.width !== PORTRAIT_WIDTH || track?.height !== PORTRAIT_HEIGHT)) {
    throw portraitError('The authored portrait or replay has unexpected MP4 track display geometry or transform.');
  }
  // At most two concurrent decoders on a workstation, even for long masters.
  const [referenceDigest, candidateDigest] = await Promise.all([
    decodedFrameDigest(referencePath, frameCount), decodedFrameDigest(candidatePath, frameCount),
  ]);
  const [sourceClock, candidateClock] = await Promise.all([clocks(sourcePath), clocks(candidatePath)]);
  const referenceClock = await clocks(referencePath);
  const sourceTrack = await readMp4TrackSize(sourcePath, { strictIdentity: true }).catch(() => null);
  if (!sourceTrack || sourceTrack.width !== sourceClock.display.width || sourceTrack?.height !== sourceClock.display.height
    || candidateClock.display.width !== PORTRAIT_WIDTH || candidateClock.display.height !== PORTRAIT_HEIGHT) {
    throw portraitError('The exact source or authored portrait has mismatched display and decoded raster geometry.');
  }
  if (candidateClock.display.codec !== 'h264' || candidateClock.display.format !== 'yuv420p'
    || JSON.stringify(candidateClock.display) !== JSON.stringify(referenceClock.display)
    || JSON.stringify(candidateClock.defaults) !== JSON.stringify(sourceClock.defaults)) throw portraitError('The authored portrait changed display interpretation or audio selection.');
  if (referenceDigest !== candidateDigest) throw portraitError('The authored portrait does not exactly match the trusted replay. Check the artwork and encoder profile; no file has been attached.');
  return { method: 'exact-decoded-replay-v1', frameDigest: candidateDigest, frames: frameCount, maxPresentationDriftSec: compareClocks(sourceClock.ordered, candidateClock.ordered, frameCount) };
}
