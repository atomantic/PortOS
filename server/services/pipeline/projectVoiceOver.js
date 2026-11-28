// Render local project dialogue into a shared, content-addressed WAV cache.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { atomicWrite, PATHS } from '../../lib/fileUtils.js';
import { createBoundedStateMap } from '../../lib/boundedStateMap.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { wavDurationMs } from '../../lib/wavAudioFile.js';
import { voiceOverLineSchema } from '../../lib/projectVoiceOver.js';
import { listAllVoices, parseVoiceId } from './audio.js';
import { synthesize } from '../voice/tts.js';

const failures = createBoundedStateMap();
const renders = createSingleFlight();
const filenameFor = line => 'dialogue-' + createHash('sha256').update(JSON.stringify([line.voice, line.text])).digest('hex') + '.wav';

export async function renderProjectVoices(lines, { regenerateId, inspect = false, signal } = {}) {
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
    const filename = filenameFor(line);
    const path = join(PATHS.audio, filename);
    let durationMs = 0;
    if (line.id !== regenerateId || inspect) {
      const wav = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      durationMs = wavDurationMs(wav);
    }
    if (!durationMs && !inspect) {
      try {
        catalog ??= await listAllVoices();
        const { engine, voice } = parseVoiceId(line.voice);
        if (!engine || !catalog.some(entry => entry.id === line.voice && entry.downloaded !== false)) {
          throw new Error(engine === 'kokoro' ? 'Kokoro is retired. Select another voice in Settings → Voice.'
            : 'Voice unavailable. Install the voice and its engine in Settings → Voice, then regenerate.');
        }
        durationMs = await renders.run(filename, async () => {
          const { wav } = await synthesize(line.text, { engine, voice });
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

export async function placedProjectVoices(lines, { leadSec = 0, signal } = {}) {
  const rendered = await renderProjectVoices(lines, { signal });
  return rendered.flatMap((result, index) => result.filename ? [{
    path: join(PATHS.audio, result.filename), offsetSec: lines[index].startSec + leadSec,
    gainDb: lines[index].gainDb ?? 0, duck: lines[index].duck !== false,
  }] : []);
}

export async function mixProjectVoices(path, lines, { durationSec, leadSec, signal, issueLines = [] }) {
  const placed = await placedProjectVoices(lines.filter(line => line.startSec + (leadSec || 0) < durationSec), { leadSec, signal });
  const voLines = [...issueLines.filter(line => line.offsetSec < durationSec), ...placed];
  signal?.throwIfAborted();
  if (!voLines.length) return;
  const { muxVoLines } = await import('./audioMux.js');
  const result = await muxVoLines(path, { voLines, signal, targetSamples: Math.round(durationSec * 48000) });
  if (!result.ok) throw new Error(`Could not mix project voice-over: ${result.reason}`);
}
