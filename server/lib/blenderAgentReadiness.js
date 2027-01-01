/**
 * Read a Blender launch check made in an agent's own execution context: launch posture, exit classification, and the text shown for it.
 *
 * Pure. The runs themselves are services/blenderWorkspace/agentReadiness.js. A
 * Blender that works on this computer can still crash inside an agent's sandbox
 * (its startup needs the GPU device), so "installed" and "usable by this agent"
 * are separate answers and both are kept.
 */
import { isTruthyMeta } from './metadataFlags.js';
import { commandBasename } from './aiToolkit/internal/commandBasename.js';
import { isCodexCommand } from './aiToolkit/internal/codex.js';
import { isCastMetaHumanBuildTask } from './catalog/catalogMetaHumanBuildContract.js';
import { isPublicReviewRestrictedProfile } from './agent/agentExecutionProfiles.js';
import { isPrivateSecurityTask } from './privateSecurityPolicy.js';

export const BLENDER_AGENT_SENTINEL = 'PORTOS_BLENDER_READY';
/** Blender's whole argv for the check: fixed text, no scene, no add-on, no file. */
export const BLENDER_AGENT_PROBE_ARGS = Object.freeze([
  '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python-expr',
  `import bpy; print("${BLENDER_AGENT_SENTINEL} %d.%d.%d" % tuple(bpy.app.version))`,
]);

const BLENDER_WORK = /\/api\/blender-models\/|\bportos-blender-model\b|\bbmodel-[0-9a-f]{8}-/;

/** Whether `task` is 3D work that would start Blender itself. A public-content or private review never qualifies. */
export function taskNeedsBlender(task) {
  const metadata = task?.metadata;
  if (isPrivateSecurityTask(task) || isPublicReviewRestrictedProfile(metadata?.executionProfile)) return false;
  if (isCastMetaHumanBuildTask(task) || isTruthyMeta(metadata?.needsBlender)) return true;
  return [task?.description, metadata?.prompt, metadata?.context].some((text) => typeof text === 'string' && BLENDER_WORK.test(text));
}

const CODEX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const UNCONTAINED = { mode: 'none', forward: [] };
const UNKNOWN = { mode: 'unknown', forward: [] };
// `-c` keys that shape Codex's sandbox. Nothing else on the command line is repeated.
const CODEX_SANDBOX_KEY = /^(?:sandbox_|permissions|default_permissions)/;
// Harnesses that start shell commands directly on the host unless a sandbox flag says otherwise.
const DIRECT_HARNESSES = new Set(['claude', 'opencode', 'pi']);

function codexSandbox(args) {
  const forward = [];
  let mode = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    const [flag, inline] = arg.startsWith('-') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null];
    const value = () => inline ?? String(args[index += 1] ?? '');
    if (flag === '--dangerously-bypass-approvals-and-sandbox' || flag === '--yolo') return UNCONTAINED;
    if (flag === '--sandbox' || flag === '-s') mode = value();
    else if (flag === '--approve-for-me' || flag === '--full-auto') mode ??= 'workspace-write';
    else if (flag === '--profile' || flag === '-p') forward.push('-p', value());
    else if (flag === '--config' || flag === '-c') {
      const setting = value();
      const named = setting.match(/^sandbox_mode\s*=\s*"?([a-z-]+)"?$/)?.[1];
      if (named) mode ??= named;
      else if (CODEX_SANDBOX_KEY.test(setting)) forward.push('-c', setting);
    }
  }
  if (mode === 'danger-full-access') return UNCONTAINED;
  // No mode on the command line: Codex takes it from its own configuration, and so does the check.
  if (mode === null) return { mode: 'config', forward };
  return CODEX_MODES.has(mode) ? { mode, forward } : UNKNOWN;
}

/**
 * The sandbox an agent launched as `command args` runs its shell commands in:
 * `mode` is `none`, a Codex sandbox mode, `config` (Codex decides from its own
 * configuration) or `unknown` (PortOS cannot start a command in it).
 */
export function agentSandbox(command, args = []) {
  if (isCodexCommand(command)) return codexSandbox(args);
  return DIRECT_HARNESSES.has(commandBasename(command)) && !args.some((arg) => /sandbox/i.test(String(arg))) ? UNCONTAINED : UNKNOWN;
}

const SIGNALS = { 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 9: 'SIGKILL', 10: 'SIGBUS', 11: 'SIGSEGV', 15: 'SIGTERM' };

/** What one finished run shows: `{ outcome, exitCode, signal, version }`. Success needs exit 0 and the printed sentinel. */
export function classifyBlenderRun(run) {
  const exitCode = Number.isInteger(run.code) && run.code >= 0 ? run.code : null;
  // A sandbox wrapper reports its child's signal as 128 + n.
  const signal = run.signal || (exitCode > 128 ? SIGNALS[exitCode - 128] : null) || null;
  const version = run.stdout?.match(new RegExp(`^${BLENDER_AGENT_SENTINEL} (\\d+\\.\\d+\\.\\d+)\\s*$`, 'm'))?.[1] ?? null;
  const result = (outcome) => ({ outcome, exitCode, signal, version });
  if (run.aborted) return result('canceled');
  if (run.timedOut) return result('timed-out');
  if (run.error || (!run.signal && exitCode === null)) return result('launch-failed');
  if (signal) return result('crashed');
  if (exitCode !== 0) return result('exited');
  return result(version ? 'ready' : 'sentinel-missing');
}

const SANDBOX_NAMES = { 'read-only': 'read-only sandbox', 'workspace-write': 'workspace-write sandbox', config: 'configured sandbox' };
/** Where the agent's commands run, for a sentence. */
const agentContextName = ({ harness, mode }) => (mode === 'none' ? `${harness} (no sandbox)`
  : mode === 'unknown' ? `${harness} (its own sandbox)` : `${harness}'s ${SANDBOX_NAMES[mode]}`);

const ENDINGS = {
  crashed: ({ signal, exitCode }) => `crashed at startup (${signal}${exitCode === null ? '' : `, exit ${exitCode}`})`,
  exited: ({ exitCode }) => `exited at startup with code ${exitCode}`,
  'sentinel-missing': () => 'exited normally but never ran the check script',
  'timed-out': () => 'did not finish starting in time',
  'launch-failed': () => 'could not be started',
  canceled: () => 'was not checked: the check was canceled',
};

/** One sentence for a badge, a log line or the top of the agent's context. */
export function blenderReadinessSummary({ status, route, host, ...run }) {
  const name = `Blender${host.version ? ` ${host.version}` : ''}`;
  const where = agentContextName(route);
  const ending = ENDINGS[run.outcome]?.(run);
  if (status === 'ready') return `${name} starts in ${where}.`;
  if (status === 'incompatible') return `${name} works on this computer but ${ending} in ${where}. This is an execution-context incompatibility, not a broken Blender install.`;
  if (host.outcome === 'not-installed') return 'Blender was not found on this computer.';
  if (status === 'unavailable') return `Blender ${ending} on this computer, outside any agent sandbox.`;
  if (run.outcome === 'canceled') return 'The Blender check was canceled, so its state for this agent is unknown.';
  return `${name} works on this computer. PortOS could not check it in ${where}, so its state for this agent is unknown.`;
}

/** The section a 3D task's prompt gets. It reports facts and limits; it never stops the work. */
export function blenderReadinessGuidance(readiness, { nativeCheck }) {
  const { status } = readiness;
  const lines = ['## Blender on this run (checked by PortOS)', readiness.summary];
  if (status === 'ready') lines.push('You can start it directly for local work.');
  else {
    lines.push(
      status === 'unverified'
        ? 'Before relying on it, start it once in the background and confirm your own script ran. A version number or an exit code alone is not proof.'
        : 'Do not start Blender directly in this run, and do not report a Blender check as passed.',
      'Do not reinstall Blender, and do not change a sandbox, approval, permission or Trusted local setting to get around this. Continue with work that needs no local Blender, such as portable GLB geometry, materials, skinning and morph edits.',
      'In your report, list each render or rig check that needed Blender and was not run, with the reason above.',
    );
  }
  lines.push(nativeCheck.ready
    ? 'PortOS can import a staged GLB or FBX in Blender on the host for you, measure it and render fixed views and expressions, without your sandbox: see POST /api/blender-checks. If this run cannot reach the PortOS API, report that instead.'
    : `The PortOS native Blender check (POST /api/blender-checks) is not available either: ${nativeCheck.reason} Only the operator can change that.`);
  return lines.join('\n');
}
