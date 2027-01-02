// Render local project dialogue into a shared, content-addressed WAV cache.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { atomicWrite, PATHS } from '../../lib/fileUtils.js';
import { createBoundedStateMap } from '../../lib/boundedStateMap.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { wavDurationMs } from '../../lib/wavAudioFile.js';
import { ServerError } from '../../lib/errorHandler.js';
import { formatTimecode } from '../../lib/primitives/timecode.js';
import { voiceOverLineSchema } from '../../lib/projectVoiceOver.js';
import { listAllVoices, parseVoiceId } from './audio.js';
import { synthesize } from '../voice/tts.js';

const failures = createBoundedStateMap();
const renders = createSingleFlight();
// An approved Voice Studio voice: `studio:<revision>.<profileId>`, so an edited profile names new files.
const STUDIO_VOICE = /^studio:\d+\.(.+)$/;
// A take above 0 is a read the user asked for again. Take 0 keeps the name of files made before takes.
const filenameFor = (line, take) => 'dialogue-' + createHash('sha256').update(JSON.stringify(take ? [line.voice, line.text, take] : [line.voice, line.text])).digest('hex') + '.wav';

/** The first take after `after` that no file holds yet, so speaking again never replaces a read another film uses. */
export function unusedVoiceTake(line, after = 0) {
  let take = after + 1;
  for (;; take++) {
    const filename = filenameFor(line, take);
    // Film's single-line read keeps its own copy in the music library, which can arrive here without the cache file.
    if (!existsSync(join(PATHS.audio, filename)) && !existsSync(join(PATHS.music, filename.replace(/^dialogue-/, 'film-read-')))) return take;
  }
}

/** `takes` maps a line id to the take to speak; absent is take 0. */
export async function renderProjectVoices(lines, { regenerateId, inspect = false, signal, takes = {} } = {}) {
  const results = [];
  let catalog;
  for (const raw of (Array.isArray(lines) ? lines : []).slice(0, 64)) {
    signal?.throwIfAborted();
    const parsed = voiceOverLineSchema.safeParse(raw);
    if (!parsed.success) {
      results.push({ id: raw?.id, error: 'Check the text, catalog voice and placement for this line.' });
      continue;
    }
    const line = parsed.data;
    const filename = filenameFor(line, takes[line.id]);
    const path = join(PATHS.audio, filename);
    let durationMs = 0;
    if (line.id !== regenerateId || inspect) {
      const wav = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      durationMs = wavDurationMs(wav);
    }
    if (!durationMs && !inspect) {
      try {
        const profileId = STUDIO_VOICE.exec(line.voice)?.[1];
        let options = { profileId, route: 'studio' };
        if (!profileId) {
          catalog ??= await listAllVoices();
          const { engine, voice } = parseVoiceId(line.voice);
          if (!engine || !catalog.some(entry => entry.id === line.voice && entry.downloaded !== false)) {
            throw new Error(engine === 'kokoro' ? 'Kokoro is retired. Select another voice in Settings → Voice.'
              : 'Voice unavailable. Install the voice and its engine in Settings → Voice, then regenerate.');
          }
          // The configured speed is the voice assistant's; film speech is always 1x. An approved profile keeps its own.
          options = { engine, voice, rate: 1 };
        }
        durationMs = await renders.run(filename, async () => {
          const { wav } = await synthesize(line.text, options);
          const length = wavDurationMs(wav);
          if (!length) throw new Error('The voice returned an unreadable WAV.');
          await atomicWrite(path, wav);
          return length;
        });
      } catch (error) {
        const reason = error.code === 'ENOENT' ? 'Voice engine unavailable. Install it in Settings → Voice, then regenerate.' : error.message;
        failures.set(filename, reason);
        results.push({ id: line.id, error: reason });
        continue;
      }
    }
    if (durationMs && !inspect) failures.delete(filename);
    const error = failures.get(filename);
    results.push({ id: line.id, ...(error ? { error } : {}), ...(durationMs ? { filename, durationSec: durationMs / 1000 } : {}) });
  }
  return results;
}

const placeVoices = (lines, rendered, leadSec) => rendered.flatMap((result, index) => result.filename ? [{
  path: join(PATHS.audio, result.filename), offsetSec: lines[index].startSec + leadSec,
  gainDb: lines[index].gainDb ?? 0, duck: lines[index].duck !== false,
}] : []);

export async function placedProjectVoices(lines, { leadSec = 0, signal } = {}) {
  return placeVoices(lines, await renderProjectVoices(lines, { signal }), leadSec);
}

const firstWords = (text) => {
  const words = String(text).trim().split(/\s+/);
  return words.length > 6 ? `${words.slice(0, 6).join(' ')}…` : words.join(' ');
};

function refuseMissingVoices(lines, rendered) {
  const missing = rendered.flatMap((result, index) => result.filename ? []
    : [`“${firstWords(lines[index].text)}” at ${formatTimecode(lines[index].startSec)}: ${result.error || 'Its voice file is gone.'}`]);
  if (missing.length) {
    throw new ServerError(`${missing.length === 1 ? 'A voice-over line has' : `${missing.length} voice-over lines have`} no voice. ${missing.join(' ')} Fix this under Voice-over in the project, then render again.`,
      { status: 422, code: 'VOICE_OVER_UNAVAILABLE' });
  }
}

/** Make the voice of every line that starts before `endSec`, on the lines' own clock. Throws one error naming each line without one. */
export async function prepareProjectVoices(lines, { endSec, signal } = {}) {
  const playing = (lines || []).filter(line => line.startSec < endSec);
  refuseMissingVoices(playing, await renderProjectVoices(playing, { signal }));
}

/** Lay the prepared voices (prepareProjectVoices) and `issueLines` into the finished file. */
export async function mixProjectVoices(path, lines, { durationSec, leadSec = 0, signal, issueLines = [] }) {
  const playing = lines.filter(line => line.startSec + leadSec < durationSec);
  const rendered = await renderProjectVoices(playing, { inspect: true, signal });
  refuseMissingVoices(playing, rendered);
  const voLines = [...issueLines.filter(line => line.offsetSec < durationSec), ...placeVoices(playing, rendered, leadSec)];
  signal?.throwIfAborted();
  if (!voLines.length) return;
  const { muxVoLines } = await import('./audioMux.js');
  const result = await muxVoLines(path, { voLines, signal, targetSamples: Math.round(durationSec * 48000) });
  if (!result.ok) throw new Error(`Could not mix project voice-over: ${result.reason}`);
}
