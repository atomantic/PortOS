// Shared bits between Image Gen and Video Gen pages.

export const MAX_SEED = 0xFFFFFFFF;

export const randomSeed = () => String(Math.floor(Math.random() * MAX_SEED));

// Copy `copy` of a seeded batch renders seed + copy, wrapping at MAX_SEED.
// Blank or invalid seeds return undefined so the backend picks one per job.
export const batchCopySeed = (seedText, copy) => {
  if (seedText === '' || seedText == null) return undefined;
  const base = Number(seedText);
  if (!(base >= 0)) return undefined;
  return (base + copy) % (MAX_SEED + 1);
};

// SSE handlers receive bare strings from EventSource; partial frames or
// keep-alive pings would crash the page if we threw on parse.
export const safeParseJSON = (s) => {
  if (typeof s !== 'string' || !s.startsWith('{')) return null;
  try { return JSON.parse(s); } catch { return null; }
};
