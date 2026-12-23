/** Prepare local OTIO media one file at a time and stream the resulting ZIP64 to disk. */

import { createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FFMPEG_SCAN_TIMEOUT_MS, probeFrameCount, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { ServerError } from '../../lib/errorHandler.js';
import { filterGraphViaFile } from '../../lib/ffmpegFilterGraph.js';
import { streamStoredZip } from '../../lib/streamingZip.js';
import { buildOtioTimeline } from '../../lib/video/otioExport.js';
import { buildMusicVideoFfmpegArgs } from './render/renderFfmpegArgs.js';
import { OTIO_INPUT_OPTIONS } from './otioPlan.js';

/** The Music Video cut: its song master sits after any cold-open silence on A1. */
const musicVideoTimelineArgs = ({ fps, segments, markers, coldOpenFrames, audioFrames }) => ({
  name: 'Music video rough cut', fps, segments, markers,
  audioTracks: [{ name: 'A1', clips: [{
    label: 'Song master', target: 'media/song-master.wav', frames: audioFrames, availableFrames: audioFrames,
    startFrame: coldOpenFrames, gapLabel: 'Cold open silence',
  }] }],
});

const STRIP_METADATA = ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1'];
async function renderCard(text, color, { width, height }, path) {
  const { default: sharp } = await import('sharp');
  const escaped = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().replace(/[<>&]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char]);
  const background = sharp({ create: { width, height, channels: 3, background: color } });
  if (!escaped) return background.png().toFile(path);
  const title = await sharp({ text: { text: `<span foreground="white">${escaped}</span>`, align: 'centre', width: Math.floor(width * 0.86), height: Math.floor(height * 0.45), rgba: true, font: 'sans-serif 36' } })
    .png().toBuffer();
  return background.composite([{ input: title, gravity: 'centre' }]).png().toFile(path);
}

/** Run one export-only FFmpeg encode over local inputs: the OTIO input policy, a filter graph file, no source metadata, a named refusal. */
export async function encode(bin, args, dir, signal, label) {
  // Set each input's demuxer and protocol policy before its -i.
  const inputs = args.flatMap(arg => arg === '-i' ? [...OTIO_INPUT_OPTIONS, arg] : [arg]);
  const graph = await filterGraphViaFile(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...inputs.slice(0, -1),
    ...STRIP_METADATA, inputs.at(-1)], join(dir, 'graph.txt'));
  try {
    const result = await runFfmpegProcess({ bin, args: graph.args, signal, timeoutMs: FFMPEG_SCAN_TIMEOUT_MS });
    signal?.throwIfAborted();
    if (!result.ok || (await stat(inputs.at(-1))).size === 0) {
      const code = /no space left on device/i.test(result.reason || '') ? 'ENOSPC' : 'OTIO_MEDIA_ENCODE_FAILED';
      throw new ServerError(`Could not prepare ${label} for the editable cut.`, { status: 422, code });
    }
  } finally {
    if (graph.file) await rm(graph.file, { force: true });
  }
}

async function bakeSegment(segment, output, plan, dir, signal) {
  const { clip, frames, filter, grade } = segment;
  const { fps, canvas } = plan;
  const { transitionIn, transitionOut, cutEffect, wipeIn, wipeOut, shotGlitches, osd, ...picture } = clip;
  const tagFilter = [filter.color, filter.handheld].filter(Boolean).join(',');
  const card = join(dir, 'card.png');
  try {
    if (clip.cardText) {
      await renderCard(clip.cardText, clip.cardColor, canvas, card);
      Object.assign(picture, { layer: 'still', imagePath: card, move: 'hold' });
    }
    const args = buildMusicVideoFfmpegArgs([{ ...picture, outSec: clip.inSec + frames / fps }], null, output, {
      canvas, grade, segment: { index: 0, tagFilter },
    }).args;
    await encode(plan.ffmpeg, args, dir, signal, segment.label.toLowerCase());
    if (await probeFrameCount(output) !== frames) {
      throw new ServerError(`Could not render the full frame range of ${segment.label.toLowerCase()}.`, { status: 422, code: 'OTIO_MEDIA_ENCODE_FAILED' });
    }
  } finally {
    if (clip.cardText) await rm(card, { force: true });
  }
}

export async function writeOtioPackage(plan, archive, dir, { signal, onProgress }) {
  const total = 1 + plan.sources.size + plan.segments.filter(segment => segment.clip).length;
  let completed = 0;
  async function* entries() {
    yield { name: 'content.otio', data: JSON.stringify(buildOtioTimeline(musicVideoTimelineArgs(plan)), null, 2) };
    yield { name: 'export-report.json', data: JSON.stringify(plan.report, null, 2) };
    const audio = join(dir, 'song-master.wav');
    onProgress({ stage: 'Preparing the stereo song master', completed, total });
    try {
      await encode(plan.ffmpeg, ['-i', plan.audioPath, '-map', '0:a:0', '-af', 'apad', '-t', String(plan.audioFrames / plan.fps),
        '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s24le', '-rf64', 'auto', '-y', audio], dir, signal, 'the song master');
      yield { name: 'media/song-master.wav', path: audio };
    } finally {
      await rm(audio, { force: true });
    }
    completed += 1;

    for (const [source, name] of plan.sources) {
      const path = join(dir, basename(name));
      onProgress({ stage: 'Packaging native footage', completed, total });
      try {
        // Copy the complete video stream to keep edit handles. Exclude other streams and source tags.
        await encode(plan.ffmpeg, ['-i', source, '-map', '0:V:0', '-c:v', 'copy', '-y', path], dir, signal, 'native footage');
        yield { name, path };
      } finally {
        await rm(path, { force: true });
      }
      completed += 1;
    }
    for (const segment of plan.segments) {
      if (!segment.clip) continue;
      const path = join(dir, basename(segment.target));
      onProgress({ stage: `Baking ${segment.label.toLowerCase()}`, completed, total });
      try {
        await bakeSegment(segment, path, plan, dir, signal);
        yield { name: segment.target, path };
      } finally {
        await rm(path, { force: true });
      }
      completed += 1;
    }
    onProgress({ stage: 'Finalizing the archive', completed, total });
  }
  await pipeline(streamStoredZip(entries(), { signal }), createWriteStream(archive, { flags: 'wx' }), { signal });
}
