/**
 * The command that draws a Music Video shot from its code: what PortOS fills in before it runs one, and how
 * far a line of its output says it is. Pure and browser-safe.
 *
 * `{out}` stands for the movie the command has to write, and `{start}` and `{end}` for the shot's seconds in
 * the song. Every other brace is the shell's own.
 */

// Quotes around it are taken along: the path that goes in brings its own.
const OUT = /(["']?)\{out\}\1/g;

/** What keeps PortOS from running a command: `none` (there is no command), `out` (it does not say where the movie goes), or null. */
export function shotCodeCommandProblem(run) {
  if (!run?.trim()) return 'none';
  return run.includes('{out}') ? null : 'out';
}

/** True when a command needs the shot's place in the song. */
export const shotCodeCommandNeedsTime = (run) => /\{(?:start|end)\}/.test(run || '');

const seconds = (value) => String(Math.round(value * 1e4) / 1e4);

/** The command as the shell gets it. `out` is the path of the movie, quoted for that shell. */
export const fillShotCodeCommand = (run, { out, startSec, endSec }) => run
  .replace(OUT, () => out)
  .replaceAll('{start}', () => seconds(startSec))
  .replaceAll('{end}', () => seconds(endSec));

const COUNTED = /(?:^|[\s([])(\d{1,7}) ?(?:\/|of) ?(\d{1,7})(?=$|[\s)\],:;])/;
const PERCENT = /(?:^|[\s([])(\d{1,3}(?:\.\d+)?) ?%/;

/** How far a line such as `12/39`, `12 of 39` or `31%` says the command is, from 0 to 1. Null when it does not say. */
export function shotCodeProgress(line) {
  const [, done, total] = line.match(COUNTED) || line.match(PERCENT)?.concat(100) || [];
  return Number(total) > 0 && Number(done) <= Number(total) ? Number(done) / Number(total) : null;
}
