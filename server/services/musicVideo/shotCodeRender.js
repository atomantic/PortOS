/**
 * Draws a Music Video shot from its code: runs its command in a copy of the project's code and puts the movie on the shot.
 *
 * The command is the one of the version in use. The copy (shotCodeStage.js) is thrown away afterwards, and the movie
 * can replace an earlier rendered code clip (shotCodeClips.js).
 *
 * One command runs at a time on this machine, whichever project it belongs to. A maintenance hold keeps the rest
 * waiting. The jobs live in memory, and the copies and logs are swept at boot, so a restart ends them all.
 *
 * A command runs with the operator's own rights. So it needs the Trusted local mode, the code of an imported
 * project has to be trusted first, and a request names the command it wants run: what runs is what the page showed.
 * All of that has to hold when the job's turn comes as well.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripAnsi } from '../../lib/ansiStrip.js';
import { IS_WIN32, bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir } from '../../lib/fileCore.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { verifyVideoPlayable } from '../../lib/ffmpeg/probe.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { maintenance, maintenanceEnded, refusedByHold } from '../../lib/maintenanceAdmission.js';
import { shotCodeVersions } from '../../lib/musicVideo/musicVideoShotCode.js';
import { fillShotCodeCommand, shotCodeCommandNeedsTime, shotCodeCommandProblem, shotCodeProgress } from '../../lib/musicVideo/musicVideoShotCodeCommand.js';
import { PATHS } from '../../lib/paths.js';
import { stripDebugMallocEnv, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { quoteForShell } from '../../lib/shellCd.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { createLineReader, createOutputTail } from '../../lib/streamLines.js';
import { openBlenderJobLogFile } from '../blenderWorkspace/jobLog.js';
import { createBlenderJobRegistry } from '../blenderWorkspace/jobRegistry.js';
import { trackedRenderMap } from '../renderActivity.js';
import { musicVideoEvents } from './events.js';
import { requireTrustedMusicVideoSource } from './importedSourceTrust.js';
import { requireProject } from './requireProject.js';
import { holdShotCode, requireShotCodeFiles } from './shotCodeStore.js';

const scratchRoot = () => join(PATHS.data, 'music-video-shot-code');
const logsDir = () => join(scratchRoot(), 'logs');
const LOGS_KEPT = 200;
const LINE_CHARS = 300;
const TIME_LIMIT_HOURS = 12;
const PROBLEMS = {
  none: 'This version says nothing about how to run its code yet',
  out: 'The command does not say where the movie goes. Write {out} in that place.',
};

const registry = createBlenderJobRegistry({
  keyOf: (owner) => owner.id, label: 'Music Video code', keptPerOwner: 40, targetOf: ({ sceneId, version }) => JSON.stringify([sceneId, version]),
});
const liveJobs = trackedRenderMap('music-video-shot-code', {
  noun: 'shot drawn from its code',
  link: (_jobId, { projectId, sceneId }) => `/music-video/${encodeURIComponent(projectId)}/scene/${encodeURIComponent(sceneId)}`,
  queued: (_jobId, { status }) => status === 'queued',
});
const ownerOf = (id) => ({ id, emit: ({ job }) => musicVideoEvents.emit('shot-code-render', { projectId: id, job }) });
const refusal = (message, code, status = 409) => new ServerError(message, { status, code });
const inTurn = createFileWriteQueue();

function track({ owner, job }) {
  liveJobs.set(job.id, { projectId: owner.id, sceneId: job.sceneId, status: job.status });
}

function update(entry, change) {
  registry.update(entry, change);
  if (registry.isActive(entry)) track(entry);
  else liveJobs.delete(entry.job.id);
}

/** The jobs of a project since PortOS started: active ones and the last finished ones, oldest first. */
export const listShotCodeRenders = (projectId) => registry.list(ownerOf(projectId));

const EXECUTION_REQUIRED_MESSAGE = 'Shot code commands run locally on this computer with your own rights, so they need Trusted local execution mode. Enable Trusted local in Local Execution Settings.';

/** Local execution readiness for Music Video shot code renders. */
export async function getShotCodeExecutionStatus() {
  const { getCodeAnimationExecution } = await import('../codeAnimation/execution.js');
  const { executionMode } = await getCodeAnimationExecution();
  return { ready: executionMode === 'trusted-local', executionMode };
}

/**
 * The shot and the version to draw, `versionId` or else the one in use, as long as it may be drawn with the command
 * `run`. Asked when a job is queued, and again when its turn comes, because all of it can change while the job waits.
 */
async function requireDrawable(projectId, sceneId, run, versionId = null) {
  const project = await requireProject(projectId);
  const scene = (project.scenes || []).find((entry) => entry.sceneId === sceneId);
  if (!scene) throw refusal('Shot not found', 'NOT_FOUND', 404);
  requireTrustedMusicVideoSource(project);
  const version = shotCodeVersions(scene.code).find(({ id, inUse }) => (versionId ? id === versionId : inUse));
  if (versionId && !version) throw refusal('This version of the code was deleted meanwhile', 'NOT_FOUND', 404);
  const problem = shotCodeCommandProblem(version?.run);
  if (problem) throw refusal(PROBLEMS[problem], 'MUSIC_VIDEO_CODE_COMMAND', 400);
  if (run !== version.run) throw refusal('The command of this shot changed meanwhile. Look at it again before you run it.', 'MUSIC_VIDEO_CODE_CHANGED');
  if (shotCodeCommandNeedsTime(run) && !(scene.endSec > scene.startSec)) throw refusal('This shot has no place in the song yet, and its command asks for one', 'MUSIC_VIDEO_CODE_COMMAND', 400);
  if (!(await getShotCodeExecutionStatus()).ready) {
    throw refusal(EXECUTION_REQUIRED_MESSAGE, 'MUSIC_VIDEO_CODE_EXECUTION');
  }
  await requireShotCodeFiles(projectId, version);
  return { scene, version };
}

async function runCommand(entry, command, cwd, log) {
  const tail = createOutputTail({ budget: 600 });
  const onLine = (raw) => {
    const line = stripAnsi(raw).trim();
    if (!line) return;
    log.write(line);
    tail.remember(line);
    const progress = shotCodeProgress(line);
    update(entry, { line: line.slice(0, LINE_CHARS), ...(progress === null ? {} : { progress }) });
  };
  // A progress bar redraws its line with a bare carriage return.
  const readers = Object.fromEntries(['stdout', 'stderr'].map((stream) => [stream, createLineReader(onLine, { splitRe: /[\r\n]+/ })]));
  const result = await bufferedSpawn(command, [], {
    shell: true, processGroup: true, cwd, env: withSpawnCwdEnv(stripDebugMallocEnv(withoutServerSecretsEnv()), cwd), timeoutMs: TIME_LIMIT_HOURS * 3600_000,
    signal: entry.abort.signal, onOutput: (chunk, stream) => readers[stream].push(chunk),
  });
  for (const reader of Object.values(readers)) reader.flush();
  if (result.success) return;
  entry.abort.signal.throwIfAborted();
  if (result.error) throw new Error(`The command did not start: ${result.error.message}`);
  if (result.timedOut) throw new Error(`The command was stopped after ${TIME_LIMIT_HOURS} hours`);
  const said = tail.text();
  throw new Error(`The command ended with ${result.signal ? `signal ${result.signal}` : `exit code ${result.code}`}${said ? `: ${said}` : ''}`);
}

// Windows lets go of a folder a moment after the command in it ended.
const clearFolder = (folder) => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

async function drawShot(entry, { projectId, sceneId, run }) {
  const { signal } = entry.abort, { version } = entry.job;
  // The same place for every run of a version, because compilers keep their work by the path of a file. Versions do not
  // share one, or a run could get what was compiled from the files of another.
  const scratch = join(scratchRoot(), projectId), folder = join(scratch, version, 'code'), movie = join(scratch, version, 'shot.mp4');
  update(entry, { status: 'running' });
  const log = await openBlenderJobLogFile({ directory: logsDir(), name: `${entry.job.id}.log`, label: 'Music Video code', kept: LOGS_KEPT });
  try {
    const [{ stageShotCode }, { readShotCodeStamps }, { fileShotCodeClip }] = await Promise.all([import('./shotCodeStage.js'), import('./shotCodeStamp.js'), import('./shotCodeClips.js')]);
    const { scene: { label, startSec, endSec }, version: { number, files } } = await requireDrawable(projectId, sceneId, run, version);
    const code = { files, run };
    const stamp = await holdShotCode(projectId, async () => {
      const stampOf = await readShotCodeStamps(await requireProject(projectId), { fresh: true });
      await clearFolder(scratch);
      await ensureDir(folder);
      await stageShotCode(projectId, code, folder);
      const staged = await readShotCodeStamps(await requireProject(projectId), { fresh: true });
      if (staged.manifest !== stampOf.manifest) throw new Error('Shot code changed while staging. Render again.');
      return stampOf({ code, startSec, endSec });
    });
    signal.throwIfAborted();
    const command = fillShotCodeCommand(run, { out: quoteForShell(movie, IS_WIN32 ? 'cmd' : 'posix'), startSec, endSec });
    log.write(`$ ${command}`);
    // Of several lines, one that fails ends the rest.
    const lines = command.split(/\r?\n/).filter((line) => line.trim());
    await runCommand(entry, lines.length < 2 ? command : IS_WIN32 ? lines.join(' && ') : `set -e\n${command}`, folder, log);
    const playable = await verifyVideoPlayable(movie);
    if (!playable.ok) throw new Error(existsSync(movie) ? `The movie the command wrote cannot be played: ${playable.reason}` : 'The command finished without writing a movie to {out}');
    signal.throwIfAborted();
    entry.filing = true;
    update(entry, { progress: 1, line: 'Putting the movie on the shot' });
    const video = await fileShotCodeClip(projectId, sceneId, { movie, title: `${label || 'Shot'} (code, version ${number})`, code: { version, ...stamp } });
    return { videoHistoryId: video.id, ...(video.durationSec ? { durationSec: video.durationSec } : {}) };
  } catch (error) {
    log.write(signal.aborted ? 'Canceled' : `Failed: ${error.message}`);
    throw error;
  } finally {
    await log.close();
    await clearFolder(scratch).catch((error) => console.warn(`⚠️ Music Video code: could not remove the copy ${entry.job.id} was drawn in: ${error.message}`));
  }
}

async function perform(entry, request) {
  const { signal } = entry.abort;
  while (registry.isActive(entry)) {
    let admitted = false;
    try {
      const drawn = await maintenance.run('composition', 'Music Video shot drawn from its code', () => {
        admitted = true;
        return drawShot(entry, request);
      });
      update(entry, { status: 'done', ...drawn });
      // Whether the clip is still what the code draws is part of the list of code files.
      musicVideoEvents.emit('shot-code', { projectId: request.projectId });
    } catch (error) {
      // PortOS stopping ends its commands.
      if (isHostShuttingDown()) return;
      if (signal.aborted) update(entry, { status: 'canceled' });
      else if (admitted || !refusedByHold(maintenance, error)) {
        if (error.status < 500) console.log(`⏭️ Music Video code: shot ${request.sceneId} was not drawn: ${error.message}`);
        else console.error(`❌ Music Video code: shot ${request.sceneId} could not be drawn: ${error.message}`);
        update(entry, { status: 'error', error: String(error.message || 'The shot could not be drawn').slice(0, 2000) });
      } else await maintenanceEnded(maintenance, signal);
    }
  }
}

/**
 * Queue the version in use to be drawn. `run` is the command the request saw; another one stored meanwhile refuses.
 * The files and the shot's times are read when its turn comes. Answers `{ job }`.
 */
export async function startShotCodeRender(projectId, sceneId, { run }) {
  const { version } = await requireDrawable(projectId, sceneId, run);
  const owner = ownerOf(projectId);
  if (registry.active(owner).some(({ job }) => job.sceneId === sceneId && job.version === version.id)) {
    throw refusal(`Version ${version.number} of this shot is being drawn already`, 'MUSIC_VIDEO_CODE_BUSY');
  }
  const entry = registry.create(owner, { kind: 'shot-code', sceneId, version: version.id });
  track(entry);
  void inTurn(() => perform(entry, { projectId, sceneId, run })).catch((error) => console.error(`❌ Music Video code: job ${entry.job.id} could not be settled: ${error.message}`));
  return { job: { ...entry.job } };
}

function cancelEntry(entry) {
  if (!registry.isActive(entry)) return CANCEL_ALREADY_TERMINAL;
  // The movie is on its way to the shot by then.
  if (entry.filing) return { ...CANCEL_ALREADY_TERMINAL, error: 'The movie is being added to the shot and can no longer be canceled.' };
  entry.abort.abort();
  if (entry.job.status === 'queued') update(entry, { status: 'canceled' });
  return true;
}

/** Cancel one job. True when canceled, false when it was never there, CANCEL_ALREADY_TERMINAL when it cannot be stopped any more. */
export function cancelShotCodeRender(projectId, jobId) {
  const entry = registry.entry(ownerOf(projectId), jobId);
  return entry ? cancelEntry(entry) : false;
}

/** Cancel the active jobs of a project, or of one version of one shot. */
export function cancelShotCodeRenders(projectId, { sceneId = null, version = null } = {}) {
  for (const entry of registry.active(ownerOf(projectId))) {
    if ((!sceneId || entry.job.sceneId === sceneId) && (!version || entry.job.version === version)) cancelEntry(entry);
  }
}

musicVideoEvents.on('project-deleted', ({ projectId }) => cancelShotCodeRenders(projectId));

/** What a job's command printed, as the path of a text file. Null for a job that has not started or is not known. */
export function shotCodeRenderLog(projectId, jobId) {
  const path = registry.entry(ownerOf(projectId), jobId) ? join(logsDir(), `${jobId}.log`) : null;
  return path && existsSync(path) ? path : null;
}

/** Boot sweep: no job survives a restart, so every copy and log is left over. */
export const sweepShotCodeScratch = () => rm(scratchRoot(), { recursive: true, force: true });
