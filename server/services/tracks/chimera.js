/** Render a score's vocal phrase locally, sharing identical in-flight renders and recent WAVs. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { ServerError } from '../../lib/errorHandler.js';
import { vocalNotes } from '../../lib/songSynth/songSynthVocal.js';

const run = promisify(execFile);
const binary = join(homedir(), '.portos', 'chimera-vocal-synth', 'target', 'release', process.platform === 'win32' ? 'chimera.exe' : 'chimera');
const cache = new Map();
const active = new Map();

async function synthesize(phrase, notes) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-voice-'));
  try {
    const input = join(dir, 'notes.json');
    const output = join(dir, 'voice.wav');
    const { lyrics, bpm, vibrato, body } = phrase;
    await writeFile(input, JSON.stringify({ lyrics, bpm, vibrato, notes, t0: 0.12 }));
    await run(binary, ['render', 'notes', input, output, body], { timeout: 45000, maxBuffer: 16384 });
    return await readFile(output);
  } catch (error) {
    const mismatch = error.stderr?.match(/\d+ syllables for \d+ notes/);
    if (mismatch) throw new ServerError('Chimera counted ' + mismatch[0] + '. Use one note per syllable.', { status: 400 });
    if (error.code === 'ENOENT') throw new ServerError('Install Chimera on the PortOS host using docs/features/portos-synth.md, then retry.', { status: 503 });
    throw new ServerError('Chimera could not render this phrase. Check the spelling and local installation.', { status: 422 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function renderChimera(phrase) {
  let notes;
  try {
    notes = vocalNotes(phrase);
  } catch (error) {
    throw new ServerError(error.message, { status: 400 });
  }
  const key = JSON.stringify(phrase);
  if (cache.has(key)) return cache.get(key);
  if (active.has(key)) return active.get(key);
  if (active.size >= 2) throw new ServerError('Chimera is busy. Retry after the current voices finish.', { status: 409 });
  const task = synthesize(phrase, notes);
  active.set(key, task);
  try {
    const wav = await task;
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(key, wav);
    return wav;
  } finally {
    active.delete(key);
  }
}
