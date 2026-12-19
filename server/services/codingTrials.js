/** Run the versioned coding fixture suite serially and keep machine-local patch scores. */

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DOCKER_CONTAINMENT_DEFAULT_NODE_MAJOR, DOCKER_CONTAINMENT_FEATURE_ID, DOCKER_CONTAINMENT_PATHS, DOCKER_CONTAINMENT_SETTINGS_KEY,
} from '../lib/dockerContainment.js';
import { ServerError } from '../lib/errorHandler.js';
import { CODING_TRIAL_PASS_OPTIONS } from '../lib/codingTrialValidation.js';
import { PATHS, atomicWrite } from '../lib/fileUtils.js';
import { claimHeavyLocalJob } from '../lib/heavyJobClaim.js';
import { CONTAINMENT_UNAVAILABLE, getDockerContainmentStatus, runContained } from './dockerContainment.js';
import { isInstanceFeatureEnabled } from './instanceFeatures.js';
import { getSettings } from './settings.js';
import { listCodingTrialCandidates, publicTrialCandidate, resolveCodingTrialCandidates, verifyCodingTrialModel } from './codingTrialCandidates.js';
import { CODING_TRIALS_FIXTURES, CODING_TRIALS_SUITE_VERSION, codingTrialPrompt, createTrialWorkspace, stageTrialPatch } from './codingTrialFixtures.js';
import { codingTrialHarnessAvailability, resolveCodingTrialExecutable, runCodingTrialHarness } from './codingTrialHarness.js';

// macOS keeps /private/tmp because Docker Desktop shares it by default; other platforms have no such path.
export function codingTrialTempPrefix(platform = process.platform, baseTmp = tmpdir()) {
  return platform === 'darwin' ? '/private/tmp/portos-coding-trial-' : join(baseTmp, 'portos-coding-trial-');
}

// Storage: file-primary, machine-local and included in backups. Results depend on
// this install's hardware and harnesses, so federation would misattribute scores.
const runFile = () => join(PATHS.data, 'model-tests', 'coding-trials.json');
const maxHistory = 30;
export const CODING_TRIAL_TIMEOUT_MS = 5 * 60_000;

let active = null;
let preparing = false;

/**
 * The attempts one candidate makes: every fixture once per pass, pass by pass, so a slow first
 * request (weights paging in) lands on pass 1 of the first fixture rather than on every attempt of it.
 */
export const codingTrialSchedule = (fixtures, passes) =>
  Array.from({ length: passes }, (_, index) => fixtures.map((fixture) => ({ fixture, pass: index + 1 }))).flat();

async function readHistory() {
  const raw = await readFile(runFile(), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null) return [];
  const runs = JSON.parse(raw);
  if (!Array.isArray(runs)) throw new Error('Coding trial history is invalid');
  return runs;
}

async function dockerGate() {
  const [enabled, settings] = await Promise.all([isInstanceFeatureEnabled(DOCKER_CONTAINMENT_FEATURE_ID), getSettings()]);
  const containment = settings?.[DOCKER_CONTAINMENT_SETTINGS_KEY] ?? {};
  const status = await getDockerContainmentStatus({ enabled, settings: containment });
  if (!status.ready || !status.images.some(({ major, present }) => major === DOCKER_CONTAINMENT_DEFAULT_NODE_MAJOR && present)) {
    const reason = status.ready ? `Pull the pinned Node ${DOCKER_CONTAINMENT_DEFAULT_NODE_MAJOR} image in Settings → Features → Docker containment.` : status.message;
    throw new ServerError(reason, { status: 409, code: CONTAINMENT_UNAVAILABLE });
  }
  return containment;
}

export async function getCodingTrials() {
  const [runs, candidates, unavailable] = await Promise.all([
    readHistory(), listCodingTrialCandidates(), codingTrialHarnessAvailability(),
  ]);
  return {
    runs,
    candidates,
    unavailable,
    active: active ? structuredClone(active.run) : null,
    suiteVersion: CODING_TRIALS_SUITE_VERSION,
    timeoutMs: CODING_TRIAL_TIMEOUT_MS,
    passOptions: CODING_TRIAL_PASS_OPTIONS,
    fixtures: CODING_TRIALS_FIXTURES.map((fixture) => ({ id: fixture.id, label: fixture.label, prompt: codingTrialPrompt(fixture) })),
  };
}

export async function scoreCodingTrialFixture({ fixture, candidate, root, settings, signal, onVerify, verify = runContained, launch = runCodingTrialHarness, isEnabled = isInstanceFeatureEnabled }) {
  const workspace = join(root, 'workspace');
  const verification = join(root, 'verify');
  const started = performance.now();
  const deadline = AbortSignal.timeout(CODING_TRIAL_TIMEOUT_MS);
  const fixtureSignal = AbortSignal.any([signal, deadline]);
  await createTrialWorkspace(fixture, workspace);
  if (signal.aborted) return null;
  if (deadline.aborted) return 'timeout';
  const harnessResult = await launch({
    candidate, workspace, home: join(root, 'home'), prompt: codingTrialPrompt(fixture),
    timeoutMs: CODING_TRIAL_TIMEOUT_MS, signal: fixtureSignal,
  });
  if (signal.aborted) return null;
  if (deadline.aborted || harnessResult.timedOut) return 'timeout';
  if (!harnessResult.success) return 'harness_error';
  const patchVerdict = await stageTrialPatch(fixture, workspace, verification);
  if (patchVerdict) return patchVerdict;

  const remainingMs = Math.floor(CODING_TRIAL_TIMEOUT_MS - (performance.now() - started));
  if (remainingMs <= 0) return 'timeout';
  if (!await isEnabled(DOCKER_CONTAINMENT_FEATURE_ID)) {
    throw new ServerError('Docker containment was turned off during the run.', { status: 409, code: CONTAINMENT_UNAVAILABLE });
  }
  onVerify?.();
  const result = await verify({
    worktree: verification, phase: 'validate', disposable: true, settings, dataDir: PATHS.data,
    command: `cd ${DOCKER_CONTAINMENT_PATHS.src} && node --disable-sigusr1 --test ${fixture.test}`,
    timeoutMs: Math.min(remainingMs, 30_000), signal: fixtureSignal,
  });
  if (signal.aborted) return null;
  if (result.status === 'refused') throw new ServerError(result.reason, { status: 409, code: CONTAINMENT_UNAVAILABLE });
  if (deadline.aborted || result.reason === 'timeout') return 'timeout';
  if (!result.contained || result.status !== 'completed') return 'harness_error';
  return result.exitCode === 0 ? 'pass' : 'wrong_patch';
}

function notify(current) {
  try {
    current.onChange?.(structuredClone(current.run));
  } catch {
    console.error('❌ Coding trial progress could not be sent');
  }
}

async function execute(current, candidates, settings, claim) {
  const { run, controller } = current;
  const { signal } = controller;
  try {
    for (const [index, candidate] of candidates.entries()) {
      const row = run.candidates[index];
      for (const { fixture, pass } of codingTrialSchedule(CODING_TRIALS_FIXTURES, run.passes)) {
        if (signal.aborted) break;
        run.current = { candidateId: candidate.id, fixtureId: fixture.id, pass, phase: 'coding' };
        notify(current);
        const root = await realpath(await mkdtemp(codingTrialTempPrefix()));
        const start = performance.now();
        try {
          const verdict = await scoreCodingTrialFixture({
            fixture, candidate, root, settings, signal,
            onVerify: () => {
              run.current.phase = 'verifying';
              notify(current);
            },
          });
          if (signal.aborted) break;
          const elapsedMs = Math.round(performance.now() - start);
          row.fixtures.push({ id: fixture.id, label: fixture.label, pass, verdict, elapsedMs, warmStatus: 'not observed' });
          row.elapsedMs += elapsedMs;
          if (verdict === 'pass') row.passed += 1;
          notify(current);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    }
    run.status = signal.aborted ? 'cancelled' : 'complete';
  } catch (error) {
    run.status = 'failed';
    run.errorCode = error.code === CONTAINMENT_UNAVAILABLE ? CONTAINMENT_UNAVAILABLE : 'CODING_TRIAL_RUN_FAILED';
    run.error = error.code === CONTAINMENT_UNAVAILABLE
      ? 'Docker containment became unavailable. Check Settings → Features → Docker containment.'
      : 'The run stopped before all fixtures could be scored.';
    console.error(`❌ Coding trial ended with ${error.code === CONTAINMENT_UNAVAILABLE ? CONTAINMENT_UNAVAILABLE : 'a runner failure'}`);
  } finally {
    run.current = null;
    run.finishedAt = new Date().toISOString();
    try {
      const history = await readHistory();
      await mkdir(dirname(runFile()), { recursive: true });
      await atomicWrite(runFile(), [run, ...history].slice(0, maxHistory));
    } catch {
      run.status = 'failed';
      run.errorCode = 'CODING_TRIAL_SAVE_FAILED';
      run.error = 'The coding trial could not save its results.';
      console.error('❌ Coding trial results could not be saved');
    }
    try {
      await claim.release();
    } catch {
      console.error('❌ Coding trial accelerator claim could not be released');
    } finally {
      active = null;
      notify(current);
    }
  }
}

export async function startCodingTrials(ids, onChange, { passes = 1 } = {}) {
  const passCount = CODING_TRIAL_PASS_OPTIONS.includes(passes) ? passes : 1;
  if (active || preparing) throw new ServerError('A coding trial is already in progress.', { status: 409, code: 'CODING_TRIAL_BUSY' });
  preparing = true;
  try {
    const unavailable = await codingTrialHarnessAvailability();
    if (unavailable) throw new ServerError(unavailable, { status: 409, code: 'CODING_TRIAL_HARNESS_UNAVAILABLE' });
    const settings = await dockerGate();
    const choices = await resolveCodingTrialCandidates(ids);
    if (choices.some((entry) => !entry)) {
      throw new ServerError('One or more selected local presets are unavailable. Reload and choose again.', { status: 409, code: 'CODING_TRIAL_PRESET_UNAVAILABLE' });
    }
    const candidates = await Promise.all(choices.map(async (candidate) => ({ ...candidate, executable: await resolveCodingTrialExecutable(candidate) })));
    const installed = await Promise.all(candidates.map((candidate) => verifyCodingTrialModel(candidate)));
    const unavailableModel = candidates.find((_, index) => !installed[index]);
    if (unavailableModel) {
      throw new ServerError(`Could not verify that ${unavailableModel.model} is served locally. Check its runtime and model installation.`,
        { status: 409, code: 'CODING_TRIAL_MODEL_UNAVAILABLE' });
    }
    await readHistory();
    const id = randomUUID();
    const claim = await claimHeavyLocalJob({ kind: 'coding-trials', id });
    if (!claim.ok) throw new ServerError('The local accelerator is already in use.', { status: 409, code: 'CODING_TRIAL_BUSY' });
    const run = {
      id, suiteVersion: CODING_TRIALS_SUITE_VERSION, timeoutMs: CODING_TRIAL_TIMEOUT_MS, passes: passCount,
      startedAt: new Date().toISOString(), finishedAt: null, status: 'running', current: null, error: null, errorCode: null,
      candidates: candidates.map((candidate) => ({
        ...publicTrialCandidate(candidate), passed: 0, total: CODING_TRIALS_FIXTURES.length * passCount, elapsedMs: 0, fixtures: [],
      })),
    };
    const current = { run, controller: new AbortController(), onChange };
    active = current;
    notify(current);
    void execute(current, candidates, settings, claim);
    return structuredClone(run);
  } finally {
    preparing = false;
  }
}

export function cancelCodingTrials(id) {
  if (!active || active.run.id !== id || active.run.status !== 'running') {
    throw new ServerError('This coding trial is no longer running.', { status: 409, code: 'CODING_TRIAL_NOT_RUNNING' });
  }
  active.run.status = 'cancelling';
  active.controller.abort();
  notify(active);
  return structuredClone(active.run);
}
