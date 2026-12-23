// Collect, bound and report CI test failure diagnostics for the step summary.
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportWindowsCrashDiagnostics } from './ci-windows-crash-diagnostics.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { writeStepSummary } from './lib/githubOutput.js';

// Run-level and suite errors, bounded assertion records, and module progress.
export const RUN_DIAGNOSTIC_MAX_BYTES = 320_000;
export const VITEST_CHILD_REPORT = 'vitest-child.json';

export function vitestChildRecord(phase, code, signal) {
  if (phase !== 'exit' && phase !== 'close') return null;
  // Windows can report native DWORD statuses. Accept signed and unsigned forms.
  if (code !== null && (!Number.isInteger(code) || code < -0x80000000 || code > 0xffffffff)) return null;
  if (signal !== null && (typeof signal !== 'string' || !Object.hasOwn(constants.signals, signal))) return null;
  if ((code === null) === (signal === null)) return null;
  return { phase, code, signal };
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\\/g, '/');

// Publish repository identities only; never expose a runner's private paths.
export function diagnosticTestFile(value) {
  const normalized = String(value ?? '').replace(/\\/g, '/');
  if (normalized.length > 1000) return '<unavailable>';
  const path = normalized.startsWith(repoRoot) ? normalized.slice(repoRoot.length) : normalized.replace(/^\.\.?\//, '');
  if (path.length <= 240 && /^(?:server|client|scripts|lib|autofixer)\/(?:[\w.-]+\/)*[\w.-]+$/.test(path)
    && !path.split('/').includes('..')) return path;
  const name = basename(normalized);
  return /^[\w.-]+\.test\.[\w]+$/.test(name) ? `<outside-repository>/${name}` : '<unavailable>';
}

export const SUITE_ERROR_LIMIT = 10;
export const SUITE_ERROR_FIELD_LIMIT = 2000;

export function suiteErrorText(value, moduleId) {
  const moduleDir = dirname(moduleId.replace(/\\/g, '/'));
  const home = homedir().replace(/\\/g, '/');
  let text = String(value).replace(/\\/g, '/').replaceAll(repoRoot.slice(0, -1), '<repo>');
  if (moduleDir.length > 3) text = text.replaceAll(moduleDir, '<test-directory>');
  if (home.length > 3) text = text.replaceAll(home, '~');
  return text.slice(0, SUITE_ERROR_FIELD_LIMIT);
}

export function persistTestDiagnostic(path, value) {
  try {
    writeFileSync(`${path}.tmp`, JSON.stringify(value));
    renameSync(`${path}.tmp`, path);
  } catch {
    console.error('Unable to persist CI test diagnostics.');
  }
}

const REPLAY_ENUMS = {
  browserOwner: ['unit', 'browser'],
  browserProfile: ['smoke', 'fidelity'],
  memo: ['off'],
};
const replayEnum = (key, value) => REPLAY_ENUMS[key].includes(value) ? value : 'unset';
const replayInt = value => Number.isInteger(value) && value > 0 && value < 1024 ? value : null;

/**
 * Allowlisted effective settings a maintainer needs to replay a failing run.
 * Every field is validated against a fixed shape or enum: no environment dump,
 * argv, credentials or machine-local path can enter the persisted artifact.
 * `workers` is added later by the reporter, which sees Vitest's resolved value.
 */
export function replayContext({ env = process.env, scope, script, extraArgs = [], head = null, node = process.version } = {}) {
  return {
    head: /^[a-f0-9]{40}$/.test(head ?? '') ? head : null,
    node: /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(node ?? '') ? node : null,
    scope: /^[a-z][a-z-]{0,31}$/.test(scope ?? '') ? scope : null,
    script: /^[\w:-]{1,64}$/.test(script ?? '') ? script : null,
    shard: /^\d{1,3}\/\d{1,3}$/.test(env.CI_SHARD ?? '') ? env.CI_SHARD : null,
    browserOwner: replayEnum('browserOwner', env.PORTOS_CI_BROWSER_OWNER),
    browserProfile: replayEnum('browserProfile', env.PORTOS_BROWSER_TEST_PROFILE),
    quiet: env.PORTOS_TEST_QUIET === '1',
    silent: extraArgs.some(arg => /^--silent(?:=true)?$/.test(arg)),
    memo: replayEnum('memo', env.PORTOS_TEST_MEMO),
  };
}

/** One bounded line; re-validates on read so a tampered report cannot inject text. */
export function replayDiagnostic(invocation, run) {
  const replay = invocation?.replay;
  if (!replay || typeof replay !== 'object') return 'Diagnostic gap: effective replay context unavailable.';
  const safe = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : 'unavailable';
  const flag = value => value === true ? 'on' : 'off';
  const workers = replayInt(run?.workers ?? replay.workers) ?? 'unavailable';
  const selectors = Array.isArray(invocation.selectors) ? invocation.selectors.length : 0;
  return `Replay context: head=${safe(replay.head, /^[a-f0-9]{40}$/)}; node=${safe(replay.node, /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/)}; `
    + `scope=${safe(replay.scope, /^[a-z][a-z-]{0,31}$/)}; script=${safe(replay.script, /^[\w:-]{1,64}$/)}; `
    + `shard=${safe(replay.shard ?? '', /^\d{1,3}\/\d{1,3}$/)}; selectors=${selectors}; workers=${workers}; `
    + `browserOwner=${replayEnum('browserOwner', replay.browserOwner)}; browserProfile=${replayEnum('browserProfile', replay.browserProfile)}; `
    + `quiet=${flag(replay.quiet)}; silent=${flag(replay.silent)}; memo=${replayEnum('memo', replay.memo)}.`;
}

// No raw process identity or command arguments enter this projection.
export function processExitDiagnostic(run) {
  const final = run.processExit;
  if (!Number.isInteger(final?.eventCode)
    || (final.exitCode !== null && !Number.isInteger(final.exitCode))) {
    return 'Diagnostic gap: Vitest process exit event unavailable; final process status is unverified.';
  }
  return `Vitest process exit event: code=${final.eventCode}; exitCode=${final.exitCode}.`;
}

function readReport(path, limit = 100_000) {
  if (statSync(path).size > limit) throw new Error('report exceeds limit');
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Independent of the launcher's close callback. Only bounded projections reach
// logs/summary: raw reports, error messages and environment values stay private.
export async function collectTestDiagnostics(root, {
  diagnose = reportWindowsCrashDiagnostics, logger = console, writeSummary = writeStepSummary,
} = {}) {
  const lines = [];
  let startedAt;
  let attempts = [];
  try {
    attempts = readdirSync(root).filter(name => /^portos-vitest-[\w-]+$/.test(name));
    const start = name => {
      try { return Number(readReport(join(root, name, 'invocation.json')).startedAt) || 0; }
      catch { return 0; }
    };
    attempts.sort((a, b) => start(a) - start(b));
    if (attempts.length > 2) lines.push('Diagnostic gap: more than two invocations; collecting only the last two.');
  } catch {
    lines.push('Diagnostic gap: invocation directory unavailable.');
  }
  if (!attempts.length) lines.push('Inconclusive failure: no persisted test invocation; launcher completion is unverified.');
  for (const [index, name] of attempts.slice(-2).entries()) {
    const dir = join(root, name);
    let replay;
    let boundary;
    lines.push(`CI test invocation ${index + 1}:`);
    try {
      const invocation = readReport(join(dir, 'invocation.json'));
      if (!Number.isFinite(invocation.startedAt) || typeof invocation.completed !== 'boolean') throw Error('invalid invocation');
      startedAt = Math.min(startedAt ?? invocation.startedAt, invocation.startedAt);
      lines.push(`Launcher ${invocation.completed ? 'completed' : 'interrupted or completion not recorded'}; `
        + `exit=${Number.isInteger(invocation.status) ? invocation.status : 'unavailable'}; `
        + `signal=${/^SIG[A-Z]+$/.test(invocation.signal) ? invocation.signal : 'none'}.`);
      boundary = ['direct npm process', 'cmd.exe -> npm.cmd', 'direct Vitest process'].includes(invocation.commandBoundary)
        ? invocation.commandBoundary : 'unavailable';
      lines.push(`Observed command boundary: ${boundary}.`);
      replay = invocation;
      for (const [event, value] of [['exit', invocation.childExit], ['close', invocation.childClose]]) {
        lines.push(`Command ${event}: code=${Number.isInteger(value?.code) ? value.code : 'unavailable'}; `
          + `signal=${/^SIG[A-Z]+$/.test(value?.signal) ? value.signal : 'none'}.`);
      }
      if (boundary === 'cmd.exe -> npm.cmd') lines.push('Diagnostic gap: npm process exit is not observed independently of the Windows command wrapper.');
      if (Array.isArray(invocation.selectors)) lines.push(`Selected inputs (up to 100): ${invocation.selectors.slice(0, 100).map(diagnosticTestFile).join(', ') || 'full suite or no file selectors'}`);
    } catch {
      lines.push('Diagnostic gap: invocation metadata unavailable; launcher completion is unverified.');
    }
    try {
      const { phase, code, signal } = readReport(join(dir, VITEST_CHILD_REPORT), 256);
      const record = vitestChildRecord(phase, code, signal);
      if (!record) throw Error('invalid child record');
      lines.push(`Observed Vitest child ${record.phase}: code=${record.code ?? 'unavailable'}; signal=${record.signal ?? 'none'}.`);
    } catch {
      if (boundary === 'direct Vitest process' || !replay) {
        lines.push('Diagnostic gap: Vitest child exit or close record unavailable.');
      } else if (replay.observeVitest === true) {
        lines.push('Diagnostic gap: Vitest child was not observed independently of npm.');
      }
    }
    try {
      const run = readReport(join(dir, 'run.json'), RUN_DIAGNOSTIC_MAX_BYTES);
      if (!Array.isArray(run.activeModules) || !Array.isArray(run.completedModules)
        || !Number.isInteger(run.completedCount) || !Number.isInteger(run.errorCount)) throw Error('invalid progress');
      const reason = ['passed', 'failed', 'interrupted', 'not-finished'].includes(run.reason) ? run.reason : 'unavailable';
      lines.push(replayDiagnostic(replay, run));
      lines.push(processExitDiagnostic(run));
      lines.push(`Vitest progress: reason=${reason}; completed=${run.completedCount}; unhandledErrors=${run.errorCount}.`);
      lines.push(`Queued/unfinished modules (up to 100): ${run.activeModules.slice(0, 100).map(diagnosticTestFile).join(', ') || 'none recorded'}`);
      lines.push(`Last completed modules (up to 100): ${run.completedModules.slice(-100).map(diagnosticTestFile).join(', ') || 'none recorded'}`);
      // Completed outcomes survive interruptions before the final JSON report.
      if (Array.isArray(run.moduleResults)) {
        const results = run.moduleResults.slice(-100).filter(item => item && ['queued', 'pending', 'passed', 'failed', 'skipped', 'unavailable'].includes(item.state));
        lines.push(`Module outcomes (up to 100): ${results.map(item => `${diagnosticTestFile(item.file)}=${item.state}`).join(', ') || 'none recorded'}`);
      }
    } catch {
      lines.push('Diagnostic gap: Vitest progress unavailable; active test file is unknown.');
    }
    try {
      const report = readReport(join(dir, 'failures.json'), 32 * 1024 * 1024);
      if (!Array.isArray(report.testResults)) throw Error('invalid failures');
      const failed = report.testResults.filter(suite => suite.status === 'failed');
      lines.push(failed.length
        ? `Failed suites (up to 10): ${failed.slice(0, 10).map(suite => diagnosticTestFile(suite.name)).join(', ')}`
        : 'Inconclusive failure: structured report contains no failed suite.');
    } catch {
      lines.push('Inconclusive failure: structured test report missing, malformed, or oversized.');
    }
  }
  for (const line of lines) logger.warn(line);
  try { writeSummary(lines.join('\n\n')); }
  catch { logger.warn('CI test diagnostic summary unavailable; see the job log.'); }
  // Without invocation metadata, explicitly use the step's 15-minute budget.
  if (startedAt === undefined) logger.warn('Windows event query uses a fallback 15-minute window; invocation start is unknown.');
  try { await diagnose(startedAt ?? Date.now() - 15 * 60_000); }
  catch { logger.warn('Windows native crash diagnostics unavailable.'); }
  return lines;
}

if (isDirectlyInvoked(import.meta.url)) {
  try { await collectTestDiagnostics(process.env.PORTOS_CI_DIAGNOSTICS_DIR); }
  catch { console.error('CI test diagnostic collection unavailable; original test failure is unchanged.'); }
}
