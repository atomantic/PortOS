import { barIndex } from './scoreLanes';

/** Portable monitor-independent mix settings carried on the first line of a Synth take. */
const PREFIX = '// PortOS mix ';
const unit = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

export function readMix(source) {
  if (!source?.startsWith(PREFIX)) return null;
  try {
    const raw = JSON.parse(source.split('\n', 1)[0].slice(PREFIX.length));
    if (unit(raw?.intensity) && raw.levels && typeof raw.levels === 'object' && !Array.isArray(raw.levels)
      && Object.keys(raw.levels).length <= 32 && Object.values(raw.levels).every(unit)) return raw;
  } catch {
    return null;
  }
  return null;
}

export function mixSource(source, mix, tracks) {
  if (!mix) return source;
  const song = readMix(source) ? source.slice(source.indexOf('\n') + 1) : source;
  const levels = Object.fromEntries(tracks.filter(({ name }) => Object.hasOwn(mix.levels, name) && mix.levels[name] !== 1)
    .map(({ name }) => [name, mix.levels[name]]));
  if (mix.intensity === 1 && !Object.keys(levels).length) return song;
  return PREFIX + JSON.stringify({ intensity: mix.intensity, levels }) + '\n' + song;
}

/** Identify bars worth auditioning from the score. These are musical hints, not audio measurements. */
export function analyzeSong(score) {
  const bars = Array.from({ length: score.bars }, () => ({ attacks: [], active: new Set(), low: new Set() }));
  const hints = [];
  let last = 0;
  for (const track of score.tracks) {
    for (const layer of track.layers) {
      for (const note of layer.notes) {
        const i = Math.min(bars.length - 1, barIndex(score.barTimes, score.barSeconds, note.t + 1e-6));
        const end = Math.min(score.seconds, note.t + note.d);
        last = Math.max(last, end);
        const at = (n) => score.barTimes?.[n] ?? n * score.barSeconds;
        bars[i].attacks.push([track.name, Math.round((note.t - at(i)) / (at(i + 1) - at(i)) * 96), note.n, note.s]);
        for (let j = i; j < bars.length && at(j) < end - 1e-6; j += 1) {
          bars[j].active.add(track.name);
          if (note.n < 48) bars[j].low.add(track.name);
        }
      }
    }
  }
  let same = 1;
  let previous = '';
  for (const [i, bar] of bars.entries()) {
    const pattern = JSON.stringify(bar.attacks);
    same = bar.attacks.length && pattern === previous ? same + 1 : 1;
    previous = pattern;
    if (same === 4) hints.push({ bar: i - 3, text: 'Four identical bars of note attacks' });
    if (!bar.active.size && (!i || bars[i - 1].active.size)) hints.push({ bar: i, text: 'No notes sounding' });
    if (bar.low.size > 1 && (!i || bars[i - 1].low.size <= 1)) hints.push({ bar: i, text: 'Shared bass register · ' + [...bar.low].join(', ') });
    if (bar.active.size >= 8 && (!i || bars[i - 1].active.size < 8)) hints.push({ bar: i, text: 'Dense arrangement · ' + bar.active.size + ' lanes' });
  }
  if (last >= score.seconds - 0.01) hints.push({ bar: score.bars - 1, text: 'Check tail at song boundary' });
  return hints;
}
