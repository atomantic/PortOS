/** Expand named sections from the original score, retaining an exact seconds grid for every performed bar. */
import { SONG_SYNTH_LIMITS } from './songSynthLanguage.js';

export function arrangeScore(score, sections) {
  if (!Array.isArray(sections) || !sections.length || sections.length > SONG_SYNTH_LIMITS.bars) throw new Error('Choose 1–256 sections.');
  const times = [0];
  const tempos = [];
  const meters = [];
  const plan = [];
  let seconds = 0;
  for (const section of sections) {
    const { from, to, bpm = score.bpm, endBpm = bpm, beats = score.beats, name } = section;
    if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new Error('Give each section a short name.');
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > score.bars
      || tempos.length + to - from > SONG_SYNTH_LIMITS.bars) throw new Error('Check the source bars and 256-bar arrangement limit.');
    if (![bpm, endBpm].every((n) => Number.isFinite(n) && n >= 30 && n <= 300)
      || !Number.isInteger(beats) || beats < 1 || beats > 16) throw new Error('Use 30–300 BPM and 1–16 beats per bar.');
    plan.push({ name, start: tempos.length, from, to });
    for (let i = from; i < to; i += 1) {
      const tempo = bpm + (endBpm - bpm) * ((i - from) / Math.max(1, to - from - 1));
      seconds += 60 * beats / tempo;
      if (seconds > SONG_SYNTH_LIMITS.seconds) throw new Error('Arrangement exceeds the song duration limit.');
      times.push(seconds);
      tempos.push(tempo);
      meters.push(beats);
    }
  }
  const timeAt = (bar) => {
    const i = Math.min(Math.floor(bar), times.length - 2);
    return times[i] + (times[i + 1] - times[i]) * (bar - i);
  };
  let count = 0;
  const tracks = score.tracks.map(({ name, intensity, layers }) => ({
    name, intensity, layers: layers.map((layer) => {
      const notes = [];
      const buckets = Array.from({ length: score.bars }, () => []);
      for (const note of layer.notes) {
        const at = note.t / score.barSeconds;
        buckets[Math.min(score.bars - 1, Math.floor(at + 1e-6))].push(note);
      }
      for (const { from, to, start } of plan) {
        for (let bar = from; bar < to; bar += 1) {
          for (const note of buckets[bar]) {
            if (++count > SONG_SYNTH_LIMITS.notes) throw new Error('The arrangement exceeds the note limit.');
            const at = Math.max(bar, note.t / score.barSeconds);
            const t = timeAt(start + at - from);
            const stop = timeAt(start + Math.min(to, at + note.d / score.barSeconds) - from);
            notes.push({ ...note, t, d: Math.max(0.005, Math.min(120, stop - t)) });
          }
        }
      }
      const bus = { ...layer.bus };
      for (const [key, value] of Object.entries(bus)) if (value?.curve) bus[key] = { ...value, bars: tempos.length };
      return { bus, notes };
    }),
  }));
  return { ...score, bars: tempos.length, seconds, barTimes: times, tempos, meters, sections: plan, tracks };
}
