/** Count archived CoS runs and measure their prompts without emitting record text. */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveInstallRoot } from '../../server/lib/dataRoot.js';
import { SELF_IMPROVEMENT_TASK_TYPES, auditDomainFor, currentTaskTypeName } from '../../server/lib/scheduledTaskTypes.js';
import { isAgentHandoff } from '../../server/lib/agent/agentOutcome.js';
import { safeJSONParse, tryReadFileStrict } from '../../server/lib/jsonIo.js';
import { increment, rankedCounts, readEntries, runAudit, table } from './report.js';

const NO_RECORDS = 'no run records under data/cos/agents';
const SCHEDULED_TYPES = new Set(SELF_IMPROVEMENT_TASK_TYPES);
const GENERIC_TYPES = new Set(['user', 'internal', 'scheduled', 'test', 'architect', 'layered-intelligence']);
const DELIVERY_OUTCOMES = new Set(['completed', 'no-action-needed', 'blocked', 'incomplete']);

function taskType(record) {
  const metadata = record.metadata;
  for (const raw of [metadata?.taskAnalysisType, metadata?.analysisType, metadata?.selfImprovementType]) {
    if (typeof raw !== 'string') continue;
    const canonical = auditDomainFor(currentTaskTypeName(raw));
    if (SCHEDULED_TYPES.has(canonical)) return canonical;
  }
  if (metadata?.taskReviewType === 'idle' || metadata?.reviewType === 'idle') return 'idle-review';
  const raw = metadata?.taskType;
  return SCHEDULED_TYPES.has(raw) || GENERIC_TYPES.has(raw) ? raw : 'unknown';
}

function outcome(record) {
  if (isAgentHandoff(record)) return 'handoff';
  const delivery = record.result?.taskOutcome?.status;
  if (DELIVERY_OUTCOMES.has(delivery)) return delivery;
  if (record.result?.success === true) return 'success';
  if (record.result?.success === false) return 'failure';
  return 'unknown';
}

async function readRegularFile(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  return stat?.isFile() ? stat : null;
}

async function readRun(path) {
  const file = join(path, 'metadata.json');
  if (!await readRegularFile(file)) return null;
  const { ok, value } = await tryReadFileStrict(file);
  const record = ok && safeJSONParse(value, null, { allowArray: false });
  if (!record || typeof record !== 'object') return null;
  return { record, path };
}

async function promptInfo(path) {
  const file = join(path, 'prompt.txt');
  const stat = await readRegularFile(file);
  return stat && { file, bytes: stat.size };
}

function repeatedLineShare(prompt) {
  const bytes = Buffer.byteLength(prompt);
  if (!bytes) return 0;
  const lines = new Map();
  for (const line of prompt.match(/[^\n]+\n?|\n/g) ?? []) {
    const text = line.replace(/\r?\n$/, '').trim();
    if (!text) continue;
    const count = lines.get(text) ?? { count: 0, bytes: 0 };
    count.count++;
    count.bytes += Buffer.byteLength(line);
    lines.set(text, count);
  }
  let repeatedBytes = 0;
  for (const entry of lines.values()) if (entry.count >= 3) repeatedBytes += entry.bytes;
  return repeatedBytes / bytes;
}

async function summarize([taskType, data]) {
  const sizes = data.sizes.sort((a, b) => a - b);
  const middle = Math.floor(sizes.length / 2);
  const largest = data.largest && await readFile(data.largest.file, 'utf8').catch(() => null);
  return {
    taskType, count: data.count, outcomes: Object.fromEntries(rankedCounts(data.outcomes)), prompts: sizes.length,
    medianPromptBytes: sizes.length ? (sizes[middle] + sizes[Math.floor((sizes.length - 1) / 2)]) / 2 : null,
    p90PromptBytes: sizes.length ? sizes[Math.ceil(sizes.length * 0.9) - 1] : null,
    largestPromptBytes: data.largest?.bytes ?? null,
    largestPromptRepeatedLineShare: largest === null ? null : repeatedLineShare(largest),
  };
}

async function collect({ since, now }) {
  const root = join(resolveInstallRoot(process.cwd()), 'data', 'cos', 'agents');
  const firstDate = new Date(since).toISOString().slice(0, 10);
  const lastDate = new Date(now).toISOString().slice(0, 10);
  const buckets = (await readEntries(root)).filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name));
  const groups = new Map();
  let count = 0;
  let unreadableRecords = 0;
  for (const bucket of buckets) {
    if (bucket.name < firstDate || bucket.name > lastDate) continue;
    const directory = join(root, bucket.name);
    const entries = (await readEntries(directory)).filter(entry => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    // Bound I/O fan-out and retain only aggregate statistics and the winning
    // prompt pathname for each type. Other prompts need only a stat.
    for (let i = 0; i < entries.length; i += 50) {
      const batch = await Promise.all(entries.slice(i, i + 50).map(async entry => {
        const run = await readRun(join(directory, entry.name)).catch(() => null);
        if (!run) return null;
        const completedAt = typeof run.record.completedAt === 'string' ? Date.parse(run.record.completedAt) : NaN;
        if (Number.isFinite(completedAt) && (completedAt < since || completedAt > now)) return false;
        return { ...run, prompt: await promptInfo(run.path).catch(() => null) };
      }));
      for (const run of batch) {
        if (run === null) { unreadableRecords++; continue; }
        if (run === false) continue;
        const key = taskType(run.record);
        const group = groups.get(key) ?? { count: 0, outcomes: new Map(), sizes: [], largest: null };
        count++;
        group.count++;
        increment(group.outcomes, outcome(run.record));
        if (run.prompt) {
          group.sizes.push(run.prompt.bytes);
          if (!group.largest || run.prompt.bytes > group.largest.bytes) group.largest = run.prompt;
        }
        groups.set(key, group);
      }
    }
  }
  const status = count ? 'ok' : !buckets.length ? 'missing' : unreadableRecords ? 'unreadable' : 'no-matches';
  const message = {
    missing: NO_RECORDS,
    unreadable: 'No readable run records in the window.',
    'no-matches': 'No run records in the window.',
  }[status];
  const taskTypes = await Promise.all([...groups].sort(([a], [b]) => a.localeCompare(b)).map(summarize));
  return { status, ...(message && { message }), count, unreadableRecords, taskTypes };
}

function markdown(report) {
  const rows = report.taskTypes.map(type => [
    type.taskType, type.count, Object.entries(type.outcomes).map(([key, count]) => `${key}: ${count}`).join(', '),
    type.prompts, type.medianPromptBytes ?? '—', type.p90PromptBytes ?? '—', type.largestPromptBytes ?? '—',
    type.largestPromptRepeatedLineShare === null ? '—' : `${(100 * type.largestPromptRepeatedLineShare).toFixed(1)}%`,
  ]);
  const summary = report.message ?? `${report.count} archived runs.`;
  const unreadable = report.unreadableRecords ? `\n\n${report.unreadableRecords} unreadable records.` : '';
  return summary + unreadable + (rows.length ? '\n\n' + table(
    ['Task type', 'Runs', 'Outcomes', 'Prompts', 'Median bytes', 'P90 bytes', 'Largest bytes', 'Repeated lines (largest)'], rows,
  ) : '');
}

await runAudit('Agent run census', 7, collect, markdown);
