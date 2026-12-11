/** Stream PM2 stderr and group recent lines by privacy-safe diagnostic shape. */
import { createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { compose } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { fingerprintEntry, groupStderrEntries } from '../../server/lib/errorLogFingerprint.js';
import { readEntries, runAudit, table } from './report.js';

const PM2_ERROR = /-error(?:-\d+)?(?:__\d{4}-\d{2}-\d{2}T[\d_-]+)?\.log(?:\.gz)?$/;
const NO_LOGS = 'no PM2 logs found';
const QUOTED = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|“[^”]*”|‘[^’]*’/gu;
const ABSOLUTE_PATH = /(?:\b\w+:\/\/[^\s]+|(?:[A-Za-z]:[\\/]|\\\\|(?<![\w/])\/)[^\s,;)}\]]*)/g;
// Keep only fixed diagnostics and placeholders. Generic redaction cannot know
// that a bare word in a message is somebody's name or an app-specific label.
const DIAGNOSTIC_WORDS = new Set(`
  error typeerror rangeerror syntaxerror referenceerror aggregateerror aborterror warning failed cannot could unable
  invalid unexpected unknown missing corrupt timeout timed out retry retries exhausted rejected refused denied
  permission expired aborted canceled cancelled closed disconnected unavailable unsupported duplicate conflict
  read write open close stat lstat mkdir rename unlink connect listen bind resolve request response parse decode encode
  create remove load save update start stop spawn execute fetch verify lock release validation database transaction
  server client socket stream process worker job agent task route file directory record cache config connection network
  port address host memory disk heap space capacity signal exit code status postgres http request json
  eacces eperm eaddrinuse eaddrnotavail econnaborted econnrefused econnreset ehostunreach enetunreach
  eexist einval eisdir emfile enfile enoent enospc enotdir enotempty enotfound epipe erofs etimedout sigterm sigkill
  no not to for from in at on of with while by is was
`.trim().split(/\s+/));
const PLACEHOLDERS = new Set(['<quoted>', '<path>', '<uuid>', '<id>', '<sha>', '<n>', '<time>', '<redacted>']);

function shapeOf(entry) {
  const head = entry.head.replace(QUOTED, '<quoted>').replace(ABSOLUTE_PATH, '<path>');
  const { template } = fingerprintEntry({ head });
  const tokens = template.replace(/\[REDACTED\]/g, '<redacted>').replace(/-(?=<id>)/g, '')
    .toLowerCase().match(/<[a-z]+>|[\p{L}\p{N}_@.-]+|[=:]/gu) ?? [];
  const shape = [];
  for (const token of tokens) {
    const safe = PLACEHOLDERS.has(token) || DIAGNOSTIC_WORDS.has(token) || token === ':' || token === '='
      ? token : '<text>';
    if (safe !== '<text>' || shape.at(-1) !== safe) shape.push(safe);
  }
  return shape.join(' ') || '<text>';
}

async function collect({ since, now }) {
  const root = join(process.env.PM2_HOME || join(homedir(), '.pm2'), 'logs');
  const files = (await readEntries(root)).filter(file => file.isFile() && PM2_ERROR.test(file.name));
  const groups = new Map();
  let linesWithoutTimestamp = 0;
  let unreadableLogs = 0;
  for (const file of files) {
    const source = createReadStream(join(root, file.name));
    const input = file.name.endsWith('.gz') ? compose(source, createGunzip()) : source;
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        const entry = groupStderrEntries(line)[0];
        if (!entry) continue;
        if (!entry.timestamp) { linesWithoutTimestamp++; continue; }
        const time = Date.parse(entry.timestamp);
        if (time < since || time > now) continue;
        const shape = shapeOf(entry);
        const group = groups.get(shape) ?? { shape, count: 0, firstSeen: entry.timestamp, lastSeen: entry.timestamp };
        group.count++;
        if (entry.timestamp < group.firstSeen) group.firstSeen = entry.timestamp;
        if (entry.timestamp > group.lastSeen) group.lastSeen = entry.timestamp;
        groups.set(shape, group);
      }
    } catch {
      unreadableLogs++;
    } finally {
      reader.close();
      input.destroy();
    }
  }
  const shapes = [...groups.values()].sort((a, b) => b.count - a.count || a.shape.localeCompare(b.shape));
  const status = !files.length ? 'missing' : shapes.length ? 'ok' : unreadableLogs ? 'unreadable' : 'no-matches';
  const message = {
    missing: NO_LOGS,
    unreadable: 'No readable timestamped stderr lines in the window.',
    'no-matches': 'No timestamped stderr lines in the window.',
  }[status];
  return { status, ...(message && { message }), linesWithoutTimestamp, unreadableLogs, shapes };
}

function markdown(report) {
  const top = report.shapes.slice(0, 25);
  return [
    report.message,
    top.length ? table(['Shape', 'Count', 'First seen (UTC)', 'Last seen (UTC)'],
      top.map(({ shape, count, firstSeen, lastSeen }) => [shape, count, firstSeen, lastSeen])) : '',
    report.shapes.length > top.length ? 'Showing the top 25 shapes. Use --json for all shapes.' : '',
    report.linesWithoutTimestamp ? `${report.linesWithoutTimestamp} lines without a usable timestamp skipped.` : '',
    report.unreadableLogs ? `${report.unreadableLogs} logs could not be read completely.` : '',
  ].filter(Boolean).join('\n\n');
}

await runAudit('PM2 stderr shapes', 3, collect, markdown);
