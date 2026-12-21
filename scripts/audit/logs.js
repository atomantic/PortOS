/** Stream PM2 stderr and attribute recent entries to source or redacted diagnostic shapes. */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { compose } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { areasForFile, getFeatureArea } from '../../server/lib/featureAreas.js';
import { fingerprintEntry, parseLogLine } from '../../server/lib/errorLogFingerprint.js';
import { indexStderrSources, publicPm2Names } from './logSources.js';
import { readEntries, runAudit, table } from './report.js';

const PM2_ERROR = /^(.+)-error(?:-\d+)?(?:__\d{4}-\d{2}-\d{2}T[\d_-]+)?\.log(?:\.gz)?$/s;
const STACK_FRAME = /^\s+at /;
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
// `❌ media-job [<short id>] <renderer> <kind> failed: <error>` (server/services/mediaJobQueue/persistence.js).
// The label is `<renderer> <kind>` or a bare kind; other `failed:` messages (persistence steps) keep their attribution.
const MEDIA_JOB_FAILURE = /^❌ media-job \[[^\]\s]{1,64}\] ((?:[a-z][a-z0-9-]{0,31} )?[a-z][a-z0-9-]{0,31}) failed: ([\s\S]*)$/;

function shapeOf(body) {
  const head = body.replace(QUOTED, '<quoted>').replace(ABSOLUTE_PATH, '<path>');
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

/** Kind, renderer and scrubbed reason of a media job failure line, or null for any other line. */
function mediaFailureKey(body) {
  const match = MEDIA_JOB_FAILURE.exec(body);
  if (!match) return null;
  const [kind, renderer = '-'] = match[1].split(' ').reverse();
  return { kind, renderer, reason: shapeOf(match[2]) };
}

function countEntry(groups, key, details, timestamp) {
  const group = groups.get(key) ?? { ...details, count: 0, firstSeen: timestamp, lastSeen: timestamp, entriesWithStack: 0 };
  group.count++;
  if (timestamp < group.firstSeen) group.firstSeen = timestamp;
  if (timestamp > group.lastSeen) group.lastSeen = timestamp;
  groups.set(key, group);
  return group;
}

const siteInArea = (location, area) => areasForFile(location.replace(/:\d+$/, '')).some(({ id }) => id === area);

/** Error logs this run can use: PortOS processes only (unless `allProcesses`), and none last written before the window. */
async function readableLogs(root, since, publicNames, allProcesses) {
  const candidates = (await readEntries(root)).filter(file => file.isFile() && PM2_ERROR.test(file.name)
    && (allProcesses || publicNames.has(PM2_ERROR.exec(file.name)[1])));
  const recent = [];
  for (const file of candidates) {
    const modified = await stat(join(root, file.name)).then(({ mtimeMs }) => mtimeMs, () => null);
    // An unreadable mtime keeps the file: the read below counts it as unreadable.
    if (modified === null || modified >= since) recent.push(file);
  }
  return recent.sort((a, b) => a.name.localeCompare(b.name));
}

async function collect({ since, now, area = null, 'all-processes': allProcesses = false }) {
  if (area && !getFeatureArea(area)) throw new Error('Unknown feature area.');
  const root = join(process.env.PM2_HOME || join(homedir(), '.pm2'), 'logs');
  const publicNames = publicPm2Names();
  const files = await readableLogs(root, since, publicNames, allProcesses);
  const countsByProcess = new Map();
  const sourceGroups = new Map();
  const shapeGroups = new Map();
  const mediaGroups = new Map();
  // Probe tests index a fixture tree instead of this checkout's call sites.
  const fixtureFiles = process.env.PORTOS_AUDIT_SOURCE_FILES;
  const sourceOptions = fixtureFiles ? { root: process.cwd(), files: fixtureFiles.split(',') } : undefined;
  const findSource = files.length ? indexStderrSources(sourceOptions) : () => null;
  let privateProcesses = 0;
  let linesWithoutTimestamp = 0;
  let unreadableLogs = 0;
  let entriesWithStack = 0;
  for (const file of files) {
    const [, stem] = PM2_ERROR.exec(file.name);
    if (!countsByProcess.has(stem)) {
      countsByProcess.set(stem, {
        process: publicNames.has(stem) ? stem : `<process ${++privateProcesses}>`,
        entries: 0,
        linesWithoutTimestamp: 0,
      });
    }
    const processCounts = countsByProcess.get(stem);
    const source = createReadStream(join(root, file.name));
    const input = file.name.endsWith('.gz') ? compose(source, createGunzip()) : source;
    const reader = createInterface({ input, crlfDelay: Infinity });
    let anchored = false;
    let group;
    let hasStack = false;
    try {
      for await (const line of reader) {
        const { timestamp, body } = parseLogLine(line);
        if (!body.trim()) continue;
        const stack = STACK_FRAME.test(body);
        if (anchored && (stack || !timestamp)) {
          if (stack && group && !hasStack) {
            hasStack = true;
            entriesWithStack++;
            group.entriesWithStack++;
          }
          continue;
        }
        if (!timestamp) {
          linesWithoutTimestamp++;
          processCounts.linesWithoutTimestamp++;
          continue;
        }
        if (stack) continue;
        anchored = true;
        group = undefined;
        hasStack = false;
        const time = Date.parse(timestamp);
        if (time < since || time > now) continue;
        processCounts.entries++;
        const failure = mediaFailureKey(body);
        if (failure) {
          group = countEntry(mediaGroups, JSON.stringify(failure), failure, timestamp);
          continue;
        }
        const site = findSource(body);
        if (site && !site.bare) {
          group = countEntry(sourceGroups, JSON.stringify(site), site, timestamp);
        } else {
          const shape = shapeOf(body);
          group = countEntry(shapeGroups, shape, { shape }, timestamp);
          if (site) group.candidates = Math.max(group.candidates ?? 0, site.candidates);
        }
      }
    } catch {
      unreadableLogs++;
    } finally {
      reader.close();
      input.destroy();
    }
  }
  // Only source-attributed entries carry a file, so an area filter drops the unattributed groups.
  const attributed = [...sourceGroups.values()]
    .filter(group => !area || group.locations.some(location => siteInArea(location, area)))
    .sort((a, b) => b.count - a.count || a.head.localeCompare(b.head) || a.locations[0].localeCompare(b.locations[0]));
  const shapes = (area ? [] : [...shapeGroups.values()]).sort((a, b) => b.count - a.count || a.shape.localeCompare(b.shape));
  const mediaFailures = (area ? [] : [...mediaGroups.values()]).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)
    || a.renderer.localeCompare(b.renderer) || a.reason.localeCompare(b.reason));
  const status = !files.length ? 'missing' : attributed.length || shapes.length || mediaFailures.length ? 'ok' : unreadableLogs ? 'unreadable' : 'no-matches';
  const message = {
    missing: NO_LOGS,
    unreadable: 'No readable timestamped stderr entries in the window.',
    'no-matches': 'No timestamped stderr entries in the window.',
  }[status];
  return {
    status, ...(area && { area }), ...(message && { message }),
    entriesWithStack: area ? attributed.reduce((sum, group) => sum + group.entriesWithStack, 0) : entriesWithStack, linesWithoutTimestamp, unreadableLogs,
    attributed, shapes, mediaFailures, variableFirstCalls: (findSource.variableFirst ?? []).filter(site => !area || siteInArea(site, area)), processes: [...countsByProcess.values()],
  };
}

function markdown(report) {
  const topSites = report.attributed.slice(0, 25);
  const topShapes = report.shapes.slice(0, 25);
  const counts = ({ count, firstSeen, lastSeen, entriesWithStack }) => [count, firstSeen, lastSeen, entriesWithStack];
  const columns = ['Count', 'First seen (UTC)', 'Last seen (UTC)', 'With stack'];
  const isPortos = ({ process, entries }) => entries > 0 || process.startsWith('portos-');
  const shown = report.processes.filter(isPortos);
  const folded = report.processes.filter(p => !isPortos(p));
  const mediaRows = report.mediaFailures.slice(0, 25);
  return [
    report.message,
    mediaRows.length ? `## Media job failures\n\n${table(['Kind', 'Renderer', 'Reason shape', ...columns],
      mediaRows.map(entry => [entry.kind, entry.renderer, entry.reason, ...counts(entry)]))}` : '',
    topSites.length ? `## Attributed entries\n\n${table(['Source head', 'File:line', ...columns],
      topSites.map(entry => [entry.head, entry.locations.join(', '), ...counts(entry)]))}` : '',
    topShapes.length ? `## Unattributed entries\n\n${table(['Shape', 'Candidate statements', ...columns],
      topShapes.map(entry => [entry.shape, entry.candidates || '', ...counts(entry)]))}` : '',
    report.attributed.length > topSites.length || report.shapes.length > topShapes.length || report.mediaFailures.length > mediaRows.length
      ? 'Showing up to 25 rows per group table. Use --json for all rows.' : '',
    shown.length ? `## PM2 processes\n\n${table(['Process', 'Entries in window', 'Untimestamped lines skipped'],
      shown.map(({ process, entries, linesWithoutTimestamp }) => [process, entries, linesWithoutTimestamp]))}` : '',
    folded.length ? `${folded.length} other processes, ${folded.reduce((sum, p) => sum + p.linesWithoutTimestamp, 0)} untimestamped lines skipped.` : '',
    report.variableFirstCalls.length ? `## Variable-first stderr statements\n\n${report.variableFirstCalls.length} console.error/console.warn calls start with an interpolation after the marker and need a static lead-in:\n\n${report.variableFirstCalls.map(site => `- ${site}`).join('\n')}` : '',
    report.entriesWithStack ? `${report.entriesWithStack} entries included stack frames.` : '',
    report.linesWithoutTimestamp ? `${report.linesWithoutTimestamp} lines without a usable timestamp skipped.` : '',
    report.unreadableLogs ? `${report.unreadableLogs} logs could not be read completely.` : '',
  ].filter(Boolean).join('\n\n');
}

await runAudit('PM2 stderr entries', 3, collect, markdown, { area: { type: 'string' }, 'all-processes': { type: 'boolean' } });
