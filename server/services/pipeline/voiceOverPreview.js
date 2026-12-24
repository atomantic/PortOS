// Audition a bounded audio-only window using the final render's dialogue mix.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { runFfmpegProcess } from '../../lib/ffmpeg.js';
import { ServerError } from '../../lib/errorHandler.js';
import { appendVoiceMix, findVoiceMixFfmpeg } from './audioMux.js';
import { placedProjectVoices } from './projectVoiceOver.js';
import { buildAudioBedMix, AUDIO_NORM } from '../videoTimeline/audioBedMix.js';
import { ffmpegMissingError } from '../../lib/ffmpeg/missing.js';

export async function previewVoiceOver(project, { startSec, master, loop = false, beds = [], durationSec, issueLines = [], signal }) {
  const end = Math.min(durationSec || startSec + 30, startSec + 30);
  if (!(end > startSec)) throw new ServerError('Place the line within the project duration.', { status: 422 });
  const lane = (project.voiceOverLines || []).filter(line => line.startSec < end);
  const lines = [...issueLines.filter(line => line.offsetSec < end), ...await placedProjectVoices(lane, { signal })];
  const { bin, reason } = await findVoiceMixFfmpeg(lines, true);
  if (!bin) throw reason ? new ServerError(reason, { status: 503 }) : ffmpegMissingError();
  const args = master ? [...(loop ? ['-stream_loop', '-1'] : []), '-i', master]
    : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'];
  const chains = [`[0:a]${AUDIO_NORM},atrim=duration=${end}[previewmaster]`];
  const bed = buildAudioBedMix({ beds, firstInputIdx: 1, mainLabel: '[previewmaster]', outLabel: '[previewbed]', limitPeak: true });
  chains.push(...bed.filters);
  args.push(...bed.inputs);
  const bedLabel = beds.length ? '[previewbed]' : '[previewmaster]';
  let out = bedLabel;
  if (lines.length) {
    for (const line of lines) args.push('-i', line.path);
    appendVoiceMix(chains, lines, 1 + beds.length, [bedLabel], { pad: `apad=whole_dur=${end},atrim=duration=${end}` });
    out = '[aout]';
  }
  const path = join(tmpdir(), `portos-voice-preview-${randomUUID()}.m4a`);
  try {
    const result = await runFfmpegProcess({ bin, args: [...args, '-filter_complex', chains.join(';'), '-map', out,
      '-ss', String(startSec), '-t', String(end - startSec), '-c:a', 'aac', '-y', path], signal });
    if (!result.ok) throw new ServerError(`Voice-over preview failed: ${result.reason}`, { status: 422 });
    return await readFile(path);
  } finally {
    await rm(path, { force: true });
  }
}
