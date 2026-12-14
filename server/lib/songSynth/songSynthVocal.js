/** Parse a portable Chimera sampler phrase into bounded MIDI pitches and beat lengths. */
export function vocalNotes({ lyrics, melody, bpm, vibrato, body }) {
  if (typeof lyrics !== 'string' || !lyrics.trim() || lyrics.length > 512 || typeof melody !== 'string' || melody.length > 2048) {
    throw new Error('Enter lyrics (up to 512 characters) and a melody.');
  }
  if (!['male', 'female', 'child'].includes(body) || !Number.isFinite(bpm) || bpm < 40 || bpm > 240
    || !Number.isFinite(vibrato) || vibrato < 0 || vibrato > 100) throw new Error('Check voice, tempo and vibrato.');
  const notes = melody.trim().split(/\s+/).map((token) => {
    const match = /^(\d{1,2})(?:@(\d*\.?\d+))?$/.exec(token);
    const pitch = Number(match?.[1]);
    const beats = Number(match?.[2] ?? 1);
    if (!match || (pitch !== 0 && (pitch < 24 || pitch > 96)) || beats < 0.125 || beats > 16) {
      throw new Error('Use MIDI 24–96 or 0 for a rest, optionally followed by @beats (0.125–16).');
    }
    return [pitch, beats];
  });
  if (!notes.some(([pitch]) => pitch)) throw new Error('Include at least one sounding note.');
  if (notes.length > 128 || notes.reduce((sum, n) => sum + n[1], 0) * 60 / bpm > 60) {
    throw new Error('Split vocals longer than 128 notes or 60 seconds across layers.');
  }
  return notes;
}
