/** Shared flags, aggregate formatting, and privacy-safe diagnostics for local audit probes. */
import { parseArgs } from 'node:util';
import { lstat, readdir } from 'node:fs/promises';

const DAY_MS = 86_400_000;

// `extraOptions` adds command-specific parseArgs flags; they reach `collect` on the options object.
export async function runAudit(title, defaultDays, collect, markdown, extraOptions = {}) {
  let options;
  try {
    const { values } = parseArgs({
      options: {
        days: { type: 'string', default: String(defaultDays) },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
        ...extraOptions,
      },
    });
    const days = Number(values.days);
    if (!/^\d+$/.test(values.days) || !Number.isSafeInteger(days) || days < 1 || days > 36_500) throw new Error();
    const now = Date.now();
    options = { ...values, days, now, since: now - days * DAY_MS };
  } catch {
    console.error('Expected --days <integer between 1 and 36500>, --json, or --help.');
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    console.log(`${title}: --days <positive integer> (default ${defaultDays}), --json`);
    return;
  }

  try {
    const data = await collect(options);
    const report = { days: options.days, ...data };
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`# ${title} (last ${options.days} days)\n\n${markdown(report)}`);
  } catch {
    // Node, Git, and JSON errors can include private paths or input excerpts.
    console.error(`audit report: ${title} could not read its input.`);
    process.exitCode = 1;
  }
}

export function increment(counts, key) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export function rankedCounts(counts) {
  return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

export function table(headers, rows) {
  if (!rows.length) return 'No matching entries.';
  const row = cells => `| ${cells.map(cell => String(cell)
    .replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
    .replace(/[\\|]/g, '\\$&').replace(/[\r\n]/g, ' ')).join(' | ')} |`;
  return [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n');
}

const missing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

export async function readEntries(path) {
  if (!(await lstat(path).catch(missing))?.isDirectory()) return [];
  return await readdir(path, { withFileTypes: true }).catch(missing) ?? [];
}
