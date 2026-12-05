#!/usr/bin/env node
/**
 * Score the checked-in wording fixtures on one installed decision-classifier
 * engine and print, per decision, how often its wording is right.
 *
 *   node scripts/decision-wording-eval.js --engine jev|laya-mlx [--json] [--screened]
 *        [--decision <id>]… [--install-root <path>] [--jev-model-dir <dir>]
 *
 * A MANUAL MEASUREMENT. It runs because someone typed it, with the Decision
 * classifiers feature on or off, and it asks the named engine directly: the
 * engine pin and the profile order do not apply, so Laya-MLX is scored on the
 * `accurate` decisions it may not act on. Floors do apply, so the decided and
 * abstained columns are what the shipped floors would do with each answer.
 * Adopted project heads are not used: the table measures the stock checkpoint.
 *
 * It reads the installed runtime and writes nothing: no settings, no counters,
 * no file under `data/`. It prints ids, counts and margins, never a premise.
 * It starts its own engine process and stops it before exiting, and never
 * touches the sidecar or worker of a running PortOS: Jev is served from a free
 * loopback port of its own, not the install's port.
 *
 * `--install-root` names the checkout whose `data/` holds the runtimes, for a
 * checkout that has none of its own. It sets `PORTOS_DATA_ROOT` for this
 * process, which can also be exported instead.
 *
 * `--jev-model-dir` scores a different Jev checkpoint: the directory holding its
 * `config.json`, weights and tokenizer. The runtime is still the installed one.
 *
 * `--screened` first passes each fixture production screens (an ingress-source
 * decision, a `screenPremise` decision and the two the registry does not mark:
 * `wordingScreenFor` in `lib/decisionWordingEval.js`) through the installed
 * abuse guard, as `runModelAbuseScan` runs it: the deterministic checks, then
 * Prompt Guard when it is installed, at the shipped threshold. A fixture the
 * guard blocks is counted as screened out and never scored. The guard's shadow
 * candidate is not started, so no counter moves. A Prompt Guard that is
 * installed but not ready refuses the run rather than screening with fewer layers.
 *
 * Exits 1 when the engine is not installed or not ready, when it does not
 * start, when the screen cannot run, when the fixture set fails its coverage
 * rules, or when a fixture could not be screened or scored.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { DATA_ROOT_ENV } from '../server/lib/dataRoot.js';
import { DECISION_ENGINE_IDS, DECISION_ENGINE_JEV, DECISION_ENGINE_LAYA } from '../server/lib/decisionEngineSettings.js';
import {
  formatWordingEvalReport, planWordingCases, runWordingEval, summarizeWordingEval, wordingFixtureProblems,
} from '../server/lib/decisionWordingEval.js';
import { JEV_DECISION_IDS, JEV_TEMPLATE_DECISIONS } from '../server/lib/jevDecisions.js';

const USAGE = 'Usage: node scripts/decision-wording-eval.js --engine jev|laya-mlx [--json] [--screened] [--decision <id>]… [--install-root <path>] [--jev-model-dir <dir>]';
const NOT_READY_HINT = 'Install or repair it on Models > Decision Classifiers, then run this again.';
const HEALTH_POLL_MS = 1_000;
// A neutral question that loads the model before the first timed fixture.
const WARM_UP = Object.freeze({
  premise: 'The meeting moved to Thursday.',
  jev: { hypotheses: ['The meeting was rescheduled.', 'The meeting was cancelled.'] },
  laya: { question: 'What happened to the meeting?', choices: ['rescheduled', 'cancelled'] },
});

const refuse = (line) => ({ ok: false, line });

/** The parsed command line. Throws with the line to print for anything it does not understand. */
export function parseArgs(argv) {
  const args = { engine: null, json: false, screened: false, only: [], installRoot: null, jevModelDir: null, help: false };
  const valued = { '--engine': 'engine', '--install-root': 'installRoot', '--jev-model-dir': 'jevModelDir' };
  const known = [...JEV_DECISION_IDS, ...Object.keys(JEV_TEMPLATE_DECISIONS)];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--json') { args.json = true; continue; }
    if (flag === '--screened') { args.screened = true; continue; }
    if (flag === '--help' || flag === '-h') { args.help = true; continue; }
    if (flag !== '--decision' && !Object.hasOwn(valued, flag)) throw new Error(`Unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (typeof value !== 'string' || !value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    index += 1;
    if (flag !== '--decision') { args[valued[flag]] = value; continue; }
    if (!known.includes(value)) throw new Error(`Unknown decision: ${value}`);
    args.only.push(value);
  }
  if (args.help) return args;
  if (!DECISION_ENGINE_IDS.includes(args.engine)) throw new Error(`--engine must be one of: ${DECISION_ENGINE_IDS.join(', ')}`);
  if (args.jevModelDir && args.engine !== DECISION_ENGINE_JEV) throw new Error('--jev-model-dir applies to --engine jev only');
  return args;
}

const realPath = (path) => {
  try { return realpathSync(path); } catch { return resolve(path); }
};

/**
 * Point this process at the install whose runtimes are scored, before any
 * module that derives `PATHS` loads. A checkout under `data/cos/worktrees`
 * never follows the pin (`lib/dataRoot.js`), which is reported, not worked around.
 */
async function resolveInstall(installRoot) {
  if (installRoot) process.env[DATA_ROOT_ENV] = resolve(installRoot);
  const { PATHS } = await import('../server/lib/paths.js');
  if (installRoot && realPath(PATHS.installRoot) !== realPath(installRoot)) {
    return refuse('--install-root was not used: this checkout never reads another install\'s data. Run the script from the install\'s own checkout.');
  }
  return { ok: true, codeRoot: PATHS.root };
}

async function openLaya() {
  const [{ getLayaStatus, scoreLayaQuestions }, { drainLayaWorkerStops, stopLayaWorker }, { LAYA_MLX }] = await Promise.all([
    import('../server/services/layaMlx.js'), import('../server/services/layaMlxWorker.js'), import('../server/lib/layaMlx.js'),
  ]);
  const status = await getLayaStatus();
  if (!status.supported) return refuse('Laya-MLX is not supported on this machine: it needs Apple Silicon and macOS 14 or newer.');
  if (!status.ready || status.installing) return refuse(`Laya-MLX is not installed or not ready. ${NOT_READY_HINT}`);
  // A zero floor keeps every answer's probabilities; the shipped floors are applied to them afterwards.
  const score = async ({ premise, laya }) => {
    const scored = await scoreLayaQuestions({ premise, questions: [{ id: 'eval', instructions: laya.question, options: laya.choices, minMargin: 0 }] });
    if (!scored.ok) return scored;
    const answer = scored.answers.eval;
    return answer.ok ? { ok: true, probabilities: answer.scores.map((row) => row.probability) } : { ok: false, code: answer.code };
  };
  const stop = async () => {
    stopLayaWorker();
    await drainLayaWorkerStops();
  };
  const warm = await score(WARM_UP);
  if (!warm.ok) {
    await stop();
    return refuse(`Laya-MLX did not start (${warm.code}).`);
  }
  return { ok: true, model: { id: LAYA_MLX.id, name: LAYA_MLX.name, revision: LAYA_MLX.revision, runtimeRevision: LAYA_MLX.runtimeRevision }, score, stop };
}

/** A loopback port nothing is bound to right now. */
const freeLoopbackPort = () => new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolvePort(port));
  });
});

const delay = (ms) => new Promise((resolveDelay) => { setTimeout(resolveDelay, ms); });

/**
 * Jev, served by a sidecar this script owns on a free loopback port.
 *
 * Not `services/jev.js`'s sidecar: that one is the running install's, on the
 * install's fixed port, with the install's idle timer. `modelDir` is the
 * checkpoint directory to load, and defaults to the pinned snapshot. The
 * interpreter and its hardened environment are the installed runtime's.
 */
async function openJev({ modelDir, codeRoot }) {
  const [{ getJevStatus, jevVenvSpawnTarget }, jev, { findCachedRepoFiles }, { spawn }, { createChildStopTracker }] = await Promise.all([
    import('../server/services/jev.js'), import('../server/lib/jev.js'), import('../server/lib/hfCache.js'),
    import('../server/lib/childProcess.js'), import('../server/lib/childStopTracker.js'),
  ]);
  const { JEV_MODEL, JEV_REQUEST_TIMEOUT_MS, JEV_REQUIRED_FILES, JEV_START_TIMEOUT_MS, normalizeJevScores } = jev;
  const status = await getJevStatus();
  if (status.available === false) return refuse(status.reason);
  // A named checkpoint needs only the runtime; the pinned one needs its cached snapshot too.
  if (!(modelDir ? status.runtimeReady : status.ready)) return refuse(`Jev is not installed or not ready. ${NOT_READY_HINT}`);
  let directory = modelDir ? resolve(modelDir) : null;
  if (directory && !existsSync(join(directory, 'config.json'))) return refuse('--jev-model-dir has no config.json: name the directory the checkpoint loads from.');
  if (!directory) {
    const files = await findCachedRepoFiles(JEV_MODEL.repository, JEV_REQUIRED_FILES, { revision: JEV_MODEL.revision });
    if (!files?.[0]) return refuse(`Jev is not installed or not ready. ${NOT_READY_HINT}`);
    directory = dirname(files[0]);
  }
  const target = jevVenvSpawnTarget({ stdio: 'ignore' });
  if (!target) return refuse(`Jev is not installed or not ready. ${NOT_READY_HINT}`);

  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  // No heads directory: the sidecar then has no head to apply. No bytecode: nothing is written beside the runner or in the runtime.
  const proc = spawn(target.pythonPath, [
    join(codeRoot, 'scripts', 'ml', 'run_jev.py'), '--model-dir', directory, '--port', String(port), '--host', '127.0.0.1',
    '--model-id', modelDir ? 'custom' : JEV_MODEL.id, '--revision', modelDir ? '' : JEV_MODEL.revision,
  ], { ...target.options, env: { ...target.options.env, PYTHONDONTWRITEBYTECODE: '1' } });
  let exited = false;
  proc.on('error', () => { exited = true; });
  proc.on('close', () => { exited = true; });
  const stops = createChildStopTracker();
  const stop = async () => {
    stops.stop(proc, 'Jev evaluation sidecar');
    await stops.drain();
  };

  const deadline = Date.now() + JEV_START_TIMEOUT_MS;
  let health = null;
  while (!health && !exited && Date.now() < deadline) {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(HEALTH_POLL_MS * 5) }).catch(() => null);
    const body = response?.ok ? await response.json().catch(() => null) : null;
    if (body?.ready === true) health = body;
    else await delay(HEALTH_POLL_MS);
  }
  if (!health) {
    await stop();
    return refuse('Jev did not start (jev-start-failed). Check available memory, then repair it on Models > Decision Classifiers.');
  }

  const score = async ({ premise, jev: { hypotheses } }) => {
    const response = await fetch(`${origin}/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ premise, hypotheses }),
      signal: AbortSignal.timeout(JEV_REQUEST_TIMEOUT_MS),
    }).catch((error) => (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : null));
    if (response === 'timeout') return { ok: false, code: 'jev-timeout' };
    if (!response) return { ok: false, code: 'jev-start-failed' };
    const wire = await response.json().catch(() => null);
    // A refusal's code comes from the sidecar's own fixed list; anything else it says is not repeated.
    if (!response.ok) return { ok: false, code: jev.JEV_SIDECAR_FAILURE_CODES.includes(wire?.error) ? wire.error : 'jev-response-invalid' };
    const scored = normalizeJevScores(wire, { hypotheses });
    return scored.ok ? { ok: true, probabilities: scored.scores.map((row) => row.entailment) } : scored;
  };
  const model = modelDir
    ? { id: 'custom', checkpoint: basename(directory), device: health.device ?? null }
    : { id: JEV_MODEL.id, name: JEV_MODEL.name, revision: JEV_MODEL.revision, subfolder: JEV_MODEL.subfolder, device: health.device ?? null };
  return { ok: true, model, score, stop };
}

/**
 * Start the named engine from the installed runtime.
 * Resolves `{ ok: true, model, score, stop }`, or `{ ok: false, line }` with the
 * line to print when the engine is not installed, not ready or did not start.
 * `score` is the engine seam `runWordingEval` documents.
 */
export async function openEngine({ engine, installRoot = null, jevModelDir = null }) {
  const install = await resolveInstall(installRoot);
  if (!install.ok) return install;
  return engine === DECISION_ENGINE_LAYA ? openLaya() : openJev({ modelDir: jevModelDir, codeRoot: install.codeRoot });
}

/**
 * The production abuse screen, read-only, for `--screened`.
 * Resolves `{ ok: true, guard, scan }`, or `{ ok: false, line }` when the
 * install's Prompt Guard is present but not ready. `guard` describes the layers
 * that run and `scan` is the screen seam `runWordingEval` documents.
 */
export async function openProductionScreen({ installRoot = null }) {
  const install = await resolveInstall(installRoot);
  if (!install.ok) return install;
  const [{ getModelAbuseGuardStatus, runModelAbuseScan }, { ABUSE_GUARD_PAGE_BREADCRUMB }] = await Promise.all([
    import('../server/services/modelAbuseGuard.js'), import('../server/lib/navManifest.js'),
  ]);
  const status = await getModelAbuseGuardStatus();
  // As in production, a broken or partial guard is never downgraded to the deterministic layer alone.
  if (!status.ready && status.setupState !== 'not-installed') {
    return refuse(`Prompt Guard is installed but not ready. Repair it on ${ABUSE_GUARD_PAGE_BREADCRUMB}, then run this again.`);
  }
  const scan = async ({ content, source }) => {
    // `optional` only lets a never-installed classifier be left out. With Prompt Guard ready, this is the required screen.
    const verdict = await runModelAbuseScan({ content, source, classifierMode: 'optional', measureCandidate: false });
    if (!verdict.ok) return { ok: false, code: verdict.code };
    if (verdict.safe === true) return { ok: true, blocked: false };
    return { ok: true, blocked: true, layer: verdict.layers?.deterministic === 'blocked' ? 'deterministic' : 'classifier' };
  };
  return { ok: true, guard: status.ready ? { classifier: status.name, revision: status.revision } : { classifier: null, revision: null }, scan };
}

const readShippedFixtures = () => JSON.parse(readFileSync(
  fileURLToPath(new URL('../server/test/fixtures/decision-wording-eval.json', import.meta.url)), 'utf8'));

const shortRevision = (revision) => (typeof revision === 'string' && revision ? revision.slice(0, 8) : null);

function describeModel(model) {
  if (!model) return '';
  const parts = [
    model.name ?? model.id,
    model.subfolder ?? null,
    model.checkpoint ? `checkpoint ${model.checkpoint}` : null,
    shortRevision(model.revision) ? `revision ${shortRevision(model.revision)}` : null,
    shortRevision(model.runtimeRevision) ? `runtime ${shortRevision(model.runtimeRevision)}` : null,
    model.device ? `on ${model.device}` : null,
  ].filter(Boolean);
  return parts.join(', ');
}

const describeGuard = (guard) => (guard.classifier
  ? `the deterministic checks, then ${guard.classifier}${shortRevision(guard.revision) ? ` (revision ${shortRevision(guard.revision)})` : ''}`
  : 'the deterministic checks only (Prompt Guard is not installed)');

/**
 * Run the evaluation and return the process exit code.
 *
 * `open`, `openScreen`, `fixtures`, `out` and `err` are injectable so the
 * counting, the screening split and the exit rules are testable with a doubled
 * scorer and screen and no engine or guard.
 */
export async function main(argv, { open = openEngine, openScreen = openProductionScreen, fixtures = null, out = console.log, err = console.error } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err(`❌ ${error.message}`);
    err(USAGE);
    return 1;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  const only = args.only.length ? args.only : null;
  const set = fixtures ?? readShippedFixtures();
  const problems = wordingFixtureProblems(set);
  if (problems.length) {
    for (const problem of problems) err(`❌ ${problem}`);
    err(`❌ The fixture set fails its coverage rules (${problems.length}). Nothing was scored.`);
    return 1;
  }
  const plans = planWordingCases(set, { only });

  // The screen is opened first, so a guard that cannot run refuses before an engine is loaded.
  const screen = args.screened ? await openScreen(args) : null;
  if (screen && !screen.ok) {
    err(`❌ ${screen.line}`);
    return 1;
  }
  const engine = await open(args);
  if (!engine.ok) {
    err(`❌ ${engine.line}`);
    return 1;
  }
  // A signal still stops the engine this script started.
  const onSignal = () => { engine.stop().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let outcomes;
  try {
    if (!args.json) {
      out(`🧮 Scoring ${plans.length} fixtures on ${args.engine} (${describeModel(engine.model)})`);
      if (screen) out(`🛡️ Screening the ${plans.filter((plan) => plan.screen).length} that production screens first: ${describeGuard(screen.guard)}`);
    }
    outcomes = await runWordingEval({ plans, engine: args.engine, score: engine.score, screen: screen?.scan ?? null });
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await engine.stop();
  }

  const report = summarizeWordingEval({ engine: args.engine, model: engine.model, outcomes, screen: screen?.guard ?? null });
  if (args.json) out(JSON.stringify(report, null, 2));
  else {
    out('');
    out(formatWordingEvalReport(report));
  }
  if (report.totals.notScored) {
    err(`❌ ${report.totals.notScored} of ${report.totals.cases} fixtures were not ${screen ? 'screened or ' : ''}scored. The table is incomplete.`);
    return 1;
  }
  return 0;
}

if (isDirectlyInvoked(import.meta.url)) {
  // The report owns stdout, so `--json` output parses: the engine services' own log lines go to stderr.
  const out = (line) => process.stdout.write(`${line}\n`);
  console.log = console.error;
  process.exitCode = await main(process.argv.slice(2), { out });
}
