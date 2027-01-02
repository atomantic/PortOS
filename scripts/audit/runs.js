/** Count archived CoS runs, say why they did not finish and how long they took, without emitting record text. */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveInstallRoot } from '../../server/lib/dataRoot.js';
import { SELF_IMPROVEMENT_TASK_TYPES, auditDomainFor, currentTaskTypeName } from '../../server/lib/scheduledTaskTypes.js';
import { isAgentHandoff, isAwaitingGithubCi } from '../../server/lib/agent/agentOutcome.js';
import { safeJSONParse, tryReadFileStrict } from '../../server/lib/jsonIo.js';
import { PORTOS_APP_ID } from '../../server/lib/appIdentity.js';
import { isTruthyMeta } from '../../server/lib/metadataFlags.js';
import { increment, rankedCounts, readEntries, runAudit, table } from './report.js';
import { claimCheck, errorCategory, reasonCause } from './runReasons.js';

const NO_RECORDS = 'no run records under data/cos/agents';
const SCHEDULED_TYPES = new Set(SELF_IMPROVEMENT_TASK_TYPES);
const GENERIC_TYPES = new Set(['user', 'internal', 'scheduled', 'test', 'architect']);
const DELIVERY_OUTCOMES = new Set(['completed', 'no-action-needed', 'blocked', 'incomplete']);
const UNFINISHED_OUTCOMES = new Set(['blocked', 'incomplete', 'failure', 'unknown']);

function taskType(record) {
  const metadata = record.metadata;
  for (const raw of [metadata?.taskAnalysisType, metadata?.analysisType, metadata?.selfImprovementType]) {
    if (typeof raw !== 'string') continue;
    const canonical = auditDomainFor(currentTaskTypeName(raw));
    if (SCHEDULED_TYPES.has(canonical)) return canonical;
  }
  if (metadata?.taskReviewType === 'idle' || metadata?.reviewType === 'idle') return 'idle-review';
  const raw = metadata?.taskType;
  // A claim the owner started is filed as a user task; counted as "user" its blocked runs read as failed requests.
  if (raw === 'user' && isTruthyMeta(metadata.configClaimFlow)) return 'claim (started by hand)';
  return SCHEDULED_TYPES.has(raw) || GENERIC_TYPES.has(raw) ? raw : 'unknown';
}

/** Which kind of codebase the run worked on; the app id itself is private and never reported. */
function appScope(record) {
  const app = record.metadata?.taskApp;
  return !app || app === PORTOS_APP_ID ? 'PortOS' : 'managed app';
}

function outcome(record) {
  if (isAgentHandoff(record)) return 'handoff';
  if (isAwaitingGithubCi(record)) return 'waiting for GitHub';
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

function durationMs(record) {
  const ms = Date.parse(record.completedAt) - Date.parse(record.startedAt);
  return ms >= 0 ? ms : null;
}

function unfinishedRow(record, result) {
  if (!UNFINISHED_OUTCOMES.has(result)) return null;
  const { taskOutcome, errorAnalysis, error, claimDisposition } = record.result ?? {};
  return {
    outcome: result,
    errorCategory: errorCategory(errorAnalysis?.category),
    claimCheck: claimCheck(claimDisposition),
    cause: reasonCause(taskOutcome?.reason || errorAnalysis?.message || error),
  };
}

/** The agent receives both files: the system prompt is written beside `prompt.txt` for providers that take one. */
async function promptInfo(path) {
  const found = await Promise.all(['prompt.txt', 'system-prompt.md'].map(async name => {
    const file = join(path, name);
    const stat = await readRegularFile(file);
    return stat && { file, bytes: stat.size };
  }));
  const parts = found.filter(Boolean);
  return parts.length ? { files: parts.map(part => part.file), bytes: parts.reduce((sum, part) => sum + part.bytes, 0) } : null;
}

async function readPrompt(files) {
  const texts = await Promise.all(files.map(file => readFile(file, 'utf8')));
  return texts.reduce((all, text) => all + (all && !all.endsWith('\n') ? '\n' : '') + text, '');
}

function quantiles(values) {
  if (!values.length) return { median: null, p90: null };
  const sorted = values.sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    median: (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2,
    p90: sorted[Math.ceil(sorted.length * 0.9) - 1],
  };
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

async function summarize(data) {
  const size = quantiles(data.sizes);
  const duration = quantiles(data.durations);
  const largest = data.largest && await readPrompt(data.largest.files).catch(() => null);
  return {
    taskType: data.taskType, app: data.app, count: data.count, outcomes: Object.fromEntries(rankedCounts(data.outcomes)),
    medianDurationMs: duration.median, p90DurationMs: duration.p90,
    prompts: data.sizes.length, medianPromptBytes: size.median, p90PromptBytes: size.p90,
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
  const unfinished = new Map();
  const runsByTask = new Map();
  let count = 0;
  let unreadableRecords = 0;
  for (const bucket of buckets) {
    if (bucket.name < firstDate || bucket.name > lastDate) continue;
    const directory = join(root, bucket.name);
    const entries = (await readEntries(directory)).filter(entry => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    // Bound I/O fan-out and retain only aggregate statistics and the winning
    // prompt pathnames for each group. Other prompts need only a stat.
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
        const type = taskType(run.record);
        const app = appScope(run.record);
        const key = JSON.stringify([type, app]);
        const group = groups.get(key)
          ?? { taskType: type, app, count: 0, outcomes: new Map(), durations: [], sizes: [], largest: null };
        const result = outcome(run.record);
        count++;
        group.count++;
        increment(group.outcomes, result);
        const duration = durationMs(run.record);
        if (duration !== null) group.durations.push(duration);
        const row = unfinishedRow(run.record, result);
        if (row) increment(unfinished, JSON.stringify(row));
        if (typeof run.record.taskId === 'string' && run.record.taskId) increment(runsByTask, run.record.taskId);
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
  const ordered = [...groups.values()]
    .sort((a, b) => a.taskType.localeCompare(b.taskType) || a.app.localeCompare(b.app));
  const taskTypes = await Promise.all(ordered.map(summarize));
  const didNotFinish = rankedCounts(unfinished).map(([key, runs]) => ({ ...JSON.parse(key), count: runs }));
  const repeatedTasks = [...runsByTask.values()].filter(runs => runs > 1).length;
  return { status, ...(message && { message }), count, unreadableRecords, repeatedTasks, taskTypes, didNotFinish };
}

const minutes = ms => ms === null ? '—' : (ms / 60_000).toFixed(1);

function markdown(report) {
  const rows = report.taskTypes.map(type => [
    type.taskType, type.app, type.count, Object.entries(type.outcomes).map(([key, count]) => `${key}: ${count}`).join(', '),
    minutes(type.medianDurationMs), minutes(type.p90DurationMs),
    type.prompts, type.medianPromptBytes ?? '—', type.p90PromptBytes ?? '—', type.largestPromptBytes ?? '—',
    type.largestPromptRepeatedLineShare === null ? '—' : `${(100 * type.largestPromptRepeatedLineShare).toFixed(1)}%`,
  ]);
  const topUnfinished = report.didNotFinish.slice(0, 25);
  return [
    report.message ?? `${report.count} archived runs.`,
    report.unreadableRecords ? `${report.unreadableRecords} unreadable records.` : '',
    report.repeatedTasks ? `${report.repeatedTasks} tasks ran more than once.` : '',
    rows.length ? table(['Task type', 'App', 'Runs', 'Outcomes', 'Median min', 'P90 min', 'Prompts', 'Median bytes',
      'P90 bytes', 'Largest bytes', 'Repeated lines (largest)'], rows) : '',
    topUnfinished.length ? `## Why runs did not finish\n\n${table(['Outcome', 'Error category', 'Claim check', 'Reason', 'Runs'],
      topUnfinished.map(row => [row.outcome, row.errorCategory, row.claimCheck, row.cause, row.count]))}` : '',
    report.didNotFinish.length > topUnfinished.length ? 'Showing up to 25 reason rows. Use --json for all rows.' : '',
  ].filter(Boolean).join('\n\n');
}

await runAudit('Agent run census', 7, collect, markdown);
