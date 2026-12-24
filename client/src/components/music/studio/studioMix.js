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
