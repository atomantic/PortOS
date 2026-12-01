/**
 * Supervised release-agent process-tree settlement via a Windows Job, Linux subreaper or macOS launchd
 * coalition, with single-launch ownership and supervisor-routed cancellation.
 *
 * Server-reserved release-agent supervision (Windows Job, Linux child subreaper or macOS launchd
 * coalition), single-launch ownership, supervisor-routed cancellation and durable parent/descendant
 * settlement receipts; legacy, helper-missing or unreadable proof stays blocked. Native
 * implementations: `windowsAgentSupervisor.cs`, `linuxAgentSupervisor.py`, `darwinAgentSupervisor.py`.
 *
 *  Supervised release-agent tree settlement: a native Windows Job
 * (`windowsAgentSupervisor.cs`), a Linux child subreaper
 * (`linuxAgentSupervisor.py`) or a macOS launchd coalition
 * (`darwinAgentSupervisor.py`) writes the same reservation → started → settled
 * records. Reservations and receipts stay local and outlive agent-history
 * compaction; missing proof always retains the hold.
 *
 * Storage: `file-primary` (`data/cos/process-settlement/<agent-id>/`) — machine-local, never federated.
 * Execution evidence kept independently of agent history; launch specs may hold private arguments and
 * never reach status projections or forge artifacts.
 * Storage: `ephemeral-file` (`data/cos/process-supervisors/`) — compiled native helpers; only the current
 * server process's compiler result is reused.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from './schema/index.js';
import { PATHS } from './fileUtils.js';
import { execFile, spawn } from './childProcess.js';
import { findCommandOnPath, windowsPowerShell51Path } from './processEnv.js';

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const ownerSchema = z.object({ version: z.literal(1), agentId: idSchema, taskId: z.string(),
  startedAt: z.string().datetime(), nonce: z.string().uuid() }).strict();
const reservationSchema = z.object({ owner: ownerSchema, executable: z.string().min(1) }).strict();
// `created` is the Windows creation FILETIME, the Linux /proc start time or
// the macOS start time in microseconds. Only macOS records name their proof:
// the kernel-counted launchd coalition the whole tree was confined to.
const darwinProofSchema = z.object({ kind: z.literal('launchd-coalition'), version: z.literal(1),
  coalition: z.string().regex(/^[1-9][0-9]*$/) }).strict();
const startedSchema = z.object({ owner: ownerSchema, pid: z.number().int().positive(), created: z.string().regex(/^[1-9][0-9]*$/),
  proof: darwinProofSchema.optional() }).strict();
const receiptSchema = startedSchema.extend({ version: z.literal(1), settledAt: z.string().datetime(),
  active: z.literal(0), exitCode: z.number().int().min(0).max(0xffffffff) }).strict();
// Diagnostic only: a supervisor failure record never substitutes for proof.
const failureSchema = z.object({ version: z.literal(1), code: z.number().int(), stage: z.enum(['job', 'attributes', 'launch',
  'process-times', 'started-receipt', 'accounting', 'cancel', 'root-exit', 'exit-code', 'settled-receipt', 'subreaper', 'reap']) }).strict();
const supervised = () => ['win32', 'linux', 'darwin'].includes(process.platform);
// Each helper spelled out whole: a URL built from a chosen name hides which file it is from the test memo.
const POSIX_SUPERVISOR = process.platform === 'darwin'
  ? fileURLToPath(new URL('./darwinAgentSupervisor.py', import.meta.url))
  : fileURLToPath(new URL('./linuxAgentSupervisor.py', import.meta.url));
const directory = agentId => join(PATHS.cos, 'process-settlement', idSchema.parse(agentId));
const unavailable = (reason, failure) => {
  // Allowlisted record/stage names and a numeric code only, so a hold can be
  // diagnosed without exposing paths, PIDs or owner nonces.
  const detail = [reason, failure && `supervisor ${failure.stage} ${failure.code}`].filter(Boolean).join('; ');
  return Object.assign(new Error(`Agent process settlement is unverified${detail ? ` (${detail})` : ''}`),
    { code: 'WINDOWS_AGENT_PROCESS_UNVERIFIED', ...(reason && { reason }), ...(failure && { supervisorStage: failure.stage, supervisorCode: failure.code }) });
};
let compiled;

async function supervisor() {
  if (!compiled) compiled = (async () => {
    const root = join(PATHS.cos, 'process-supervisors');
    await mkdir(root, { recursive: true, mode: 0o700 });
    // Never execute a pre-existing binary. Reuse only this process's compilation.
    const target = await mkdtemp(join(root, 'windows-'));
    const source = join(target, 'supervisor.cs');
    const executable = join(target, 'supervisor.exe');
    await writeFile(source, await readFile(new URL('./windowsAgentSupervisor.cs', import.meta.url)), { mode: 0o600 });
    const quote = value => `'${value.replaceAll("'", "''")}'`;
    const script = `$ErrorActionPreference='Stop'; Add-Type -Path ${quote(source)} -ReferencedAssemblies System.Web.Extensions -OutputAssembly ${quote(executable)} -OutputType ConsoleApplication`;
    await new Promise((resolve, reject) => {
      const compiler = spawn(windowsPowerShell51Path(), ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore' });
      const timer = setTimeout(() => { compiler.kill(); reject(unavailable()); }, 15000);
      compiler.once('error', () => { clearTimeout(timer); reject(unavailable()); });
      compiler.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(unavailable()); });
    });
    return executable;
  })().catch(error => { compiled = null; throw error; });
  return compiled;
}

/** The Linux helper needs python3 with prctl(PR_SET_CHILD_SUBREAPER) and
 * pidfd signalling; the macOS helper probes a real launchd job round trip.
 * Without them the agent runs unsupervised and stays held. */
async function posixSupervisor() {
  const python = findCommandOnPath('python3');
  if (!python) return null;
  return new Promise(resolve => {
    execFile(python, ['-I', POSIX_SUPERVISOR, '--probe'], { timeout: 10000 }, error => resolve(error ? null : python));
  });
}

/** Called at server-controlled registration, before any agent child exists. */
export async function reserveWindowsAgentProcess(agent) {
  if (!supervised()) return;
  const owner = ownerSchema.parse({ version: 1, agentId: agent.id, taskId: agent.taskId,
    startedAt: agent.startedAt, nonce: randomUUID() });
  const executable = process.platform === 'win32' ? await supervisor() : await posixSupervisor();
  if (!executable) {
    console.log(`⏭️ ${process.platform === 'darwin' ? 'launchd coalition' : 'Linux subreaper'} supervision unavailable for agent ${agent.id}; its release recovery stays held`);
    return;
  }
  await mkdir(directory(agent.id), { mode: 0o700, recursive: true });
  await writeFile(join(directory(agent.id), 'owner.json'), JSON.stringify({ owner, executable }), { flag: 'wx', mode: 0o600 });
}

/** Synchronous so PTY/child terminal listeners can attach in the spawning tick.
 * Legacy/unregistered callers retain their old launch and cannot gain proof. */
export function prepareWindowsAgentLaunch(agentId, command, args, { cwd, env, pty = false } = {}) {
  if (!supervised() || !agentId) return { command, args };
  if ([command, cwd, ...args].some(value => typeof value === 'string' && value.includes('\0'))) {
    throw new TypeError('Agent launch contains NUL bytes');
  }
  let reservation;
  try { reservation = reservationSchema.parse(JSON.parse(readFileSync(join(directory(agentId), 'owner.json'), 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return { command, args }; throw unavailable(); }
  const resolved = findCommandOnPath(command, { env, cwd });
  if (!resolved) throw unavailable();
  const spec = join(directory(agentId), 'launch.json');
  // A duplicate dispatch must not create a second writer for this agent/start.
  writeFileSync(spec, JSON.stringify({ owner: reservation.owner, command: resolved, args, cwd, pty }), { flag: 'wx', mode: 0o600 });
  return { command: reservation.executable, args: process.platform === 'win32' ? [spec] : ['-I', POSIX_SUPERVISOR, spec],
    settlementDirectory: directory(agentId) };
}

/** Stop through the supervisor so it can persist kernel-backed settlement.
 * Lost/unreadable supervision remains a hold; PID-based fallback cannot prove it.
 * The durable request survives a supervisor that has not started listening yet;
 * every stop, SIGKILL included, lets the supervisor terminate, escalate and reap
 * the tree itself, because a killed supervisor could prove nothing. */
export function watchWindowsAgentProcess(child, launch) {
  if (!launch.settlementDirectory) return child;
  const cancel = () => {
    writeFileSync(join(launch.settlementDirectory, 'cancel'), '', { mode: 0o600 });
    if (Object.hasOwn(child, 'killed')) child.killed = true;
    return true;
  };
  const originalKill = child.kill.bind(child);
  child.requestWindowsAgentStop = cancel;
  child.kill = signal => signal === 0 || signal === '0' ? originalKill(signal) : cancel();
  return child;
}

/** Read durable server-origin launch/settlement evidence after restart. The
 * native creation/start time, rather than a recycled PID, binds the proof. */
export async function readWindowsAgentSettlement(agent) {
  const read = async name => JSON.parse(await readFile(join(directory(agent.id), name), 'utf8'));
  let record = 'reservation';
  try {
    const { owner } = reservationSchema.parse(await read('owner.json'));
    record = 'identity';
    if (owner.agentId !== agent.id || owner.taskId !== agent.taskId || owner.startedAt !== agent.startedAt) throw unavailable();
    record = 'launch';
    const launch = await read('launch.json');
    record = 'started';
    const started = startedSchema.parse(await read('started.json'));
    record = 'receipt';
    const receipt = receiptSchema.parse(await read('settled.json'));
    record = 'binding';
    if (![launch, started, receipt].every(value => isDeepStrictEqual(value.owner, owner))
      || started.pid !== receipt.pid || started.created !== receipt.created
      // A darwin receipt without its coalition proof (or another platform's
      // receipt carrying one) proves nothing on this host.
      || (process.platform === 'darwin') !== Boolean(started.proof) || !isDeepStrictEqual(started.proof, receipt.proof)
      || Date.parse(receipt.settledAt) < Date.parse(owner.startedAt) || Date.parse(receipt.settledAt) > Date.now()) throw unavailable();
    return receipt;
  } catch (error) {
    let failure = null;
    try { failure = failureSchema.parse(await read('failure.json')); } catch { /* absent or invalid diagnostics add nothing */ }
    throw unavailable(`${record}-${error?.code === 'ENOENT' ? 'missing' : 'invalid'}`, failure);
  }
}
