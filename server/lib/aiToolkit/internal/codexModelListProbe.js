/**
 * Codex publishes no plain `models` subcommand — its catalog lives behind the
 * `app-server` JSON-RPC handshake (`initialize` → `initialized` →
 * `model/list`), so listing it means driving that long-lived process
 * directly rather than treating it as a single `commandOutput` stdout capture
 * the way every other harness's `<cli> models` answer is read.
 *
 * The Harnesses page also uses this probe. It passes the resolved command,
 * arguments without needing a provider record (#8497).
 */
import { spawn } from '../../childProcess.js';
import { killWithEscalation } from '../../killWithEscalation.js';
import { cliProbeEnv } from '../../processEnv.js';
import { withSpawnCwdEnv } from '../../spawnCwd.js';
import { withCodexShippedModels } from './codexShippedModels.js';

const DEFAULT_TIMEOUT_MS = 15000;
const probeError = (probeFailure, message) => Object.assign(new Error(message), { probeFailure });

/**
 * @param {string} command - the resolved (Windows-safe) executable.
 * @param {string[]} args - argv, expected to end in `app-server`.
 * @param {object|null} provider - provider identity and environment overrides,
 *   or null for a bare Codex harness probe.
 * @param {{ timeoutMs?: number, label?: string }} [options]
 * @returns {Promise<string[]>} de-duplicated, non-hidden model ids, followed by
 *   any shipped preset id the CLI's (lagging) catalog does not list yet.
 */
export function probeCodexModelsViaAppServer(command, args, provider, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const label = options.label ?? `'${command} ${args.join(' ')}'`;
  const childEnv = withSpawnCwdEnv(cliProbeEnv(provider ?? { command: 'codex' }), options.cwd);
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    let exited = false;
    let escalationTimer;
    let awaitingStage = 'initialize';
    const settle = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !exited) {
        try {
          escalationTimer = killWithEscalation(child, {
            label: 'Codex model-list probe',
            stillRunning: () => !exited,
            delayMs: 1000,
          });
        } catch { /* already exited */ }
      }
      if (err) reject(err);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      settle(Object.assign(probeError('timeout', options.includeDetails
        ? `Codex app-server timed out waiting for ${awaitingStage}`
        : `${label} timed out waiting for model catalog`), { probeStage: awaitingStage }));
    }, timeoutMs);
    timer.unref?.();
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env: childEnv, ...(options.cwd ? { cwd: options.cwd } : {}) });
    } catch (err) {
      settle(probeError('launch', `${label} failed to spawn: ${err?.message || err}`));
      return;
    }
    child.on('error', (err) => settle(probeError('launch', `${label} failed: ${err?.message || err}`)));
    child.stdin?.on('error', () => {});
    const markExited = () => {
      exited = true;
      clearTimeout(escalationTimer);
    };
    child.on('exit', (code, signal) => {
      markExited();
      settle(probeError('early_exit', `${label} exited prematurely with code ${code ?? signal}`));
    });
    child.on('close', markExited);

    let buffer = '';
    let accountType = null;
    let requirements = null;
    let config = null;
    let modelRequestId = options.includeDetails ? 10 : 2;
    let pages = 0;
    const collected = [];
    const send = (id, method, params = {}) => {
      awaitingStage = method;
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    };
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 4 * 1024 * 1024) { settle(probeError('invalid_response', `${label} model catalog frame exceeded its bound`)); return; }
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 1) {
            if (msg.error) { settle(probeError('required_rpc', `${label} initialize failed`)); return; }
            child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
            if (options.includeDetails) send(3, 'account/read');
            else send(modelRequestId, 'model/list');
          } else if (options.includeDetails && msg.id === 3) {
            if (msg.error) { settle(probeError('required_rpc', 'Execution capabilities require account/read support')); return; }
            accountType = msg.result?.account?.type || msg.result?.account?.authMethod || null;
            send(4, 'configRequirements/read');
          } else if (options.includeDetails && msg.id === 4) {
            if (msg.error || !Object.hasOwn(msg.result || {}, 'requirements')) {
              settle(probeError('required_rpc', 'Execution capabilities require configRequirements/read support')); return;
            }
            requirements = msg.result.requirements;
            send(5, 'config/read', { includeLayers: false, ...(options.cwd ? { cwd: options.cwd } : {}) });
          } else if (options.includeDetails && msg.id === 5) {
            if (msg.error || !msg.result?.config) { settle(probeError('required_rpc', 'Execution capabilities require config/read support')); return; }
            config = msg.result.config;
            send(modelRequestId, 'model/list');
          } else if (msg.id === modelRequestId) {
            if (msg.error) { settle(probeError('invalid_response', `${label} model/list error: ${msg.error.message || 'unknown failure'}`)); return; }
            const page = msg.result?.data || msg.result?.models;
            if (!Array.isArray(page)) { settle(probeError('invalid_response', `${label} returned no model array`)); return; }
            collected.push(...page);
            pages++;
            if (msg.result.nextCursor) {
              if (pages >= 32) { settle(probeError('invalid_response', `${label} model catalog pagination did not settle`)); return; }
              modelRequestId += options.includeDetails ? 1 : 100;
              send(modelRequestId, 'model/list', { cursor: msg.result.nextCursor });
              continue;
            }
            const rawModels = collected;
            const ids = rawModels
              .filter((m) => !m.hidden)
              .map((m) => (typeof m === 'string' ? m : m?.id || m?.model))
              .filter(Boolean);
            if (ids.length === 0) {
              settle(probeError('invalid_response', `${label} returned no model ids`));
              return;
            }
            settle(null, options.includeDetails ? { models: rawModels.filter((m) => !m.hidden), accountType, requirements, config } : withCodexShippedModels(ids));
            return;
          }
        } catch { /* not JSON, or not a message we're waiting on — ignore */ }
      }
    });
    send(1, 'initialize', { clientInfo: { name: 'portos', version: '1.0.0' } });
  });
}
