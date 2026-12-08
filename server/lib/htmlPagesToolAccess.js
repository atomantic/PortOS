/** Whether an HTML Pages run may use tools, and the label shown for that choice. */

import { commandBasename } from './aiToolkit/internal/commandBasename.js';
import { localRuntimeKind } from './modelPinMembership.js';
import { gatewayForProvider, isGatewayNamespace } from './provider/providerGateways.js';
import { isOpencodeCommand } from './provider/providerModels.js';

// First-party agent CLIs. A local-runtime or gateway marker still wins and stays restricted.
const TRUSTED_COMMANDS = new Set([
  'grok', 'claude', 'codex', 'cursor', 'cursor-agent', 'agy', 'antigravity',
  'pi', 'kimi', 'hermes', 'opencode', 'kilo', 'kilocode',
]);

// Direct vendor APIs, not multi-model gateways. An id that is not in this set stays restricted.
const TRUSTED_API_IDS = new Set(['anthropic', 'openai', 'xai', 'grok', 'google', 'gemini', 'claude']);

/**
 * OpenCode's isolated MTPLX recipe cannot be given tools. The UI shows that instead of a live toggle.
 * @param {object|null|undefined} provider
 * @returns {boolean}
 */
export function htmlPagesToolAccessForced(provider) {
  return Boolean(provider && isOpencodeCommand(provider.command) && (provider.mtplxBacked === true || localRuntimeKind(provider) === 'mtplx'));
}

/**
 * Full tool access is the default only for a known first-party agent CLI or its direct API.
 * Local runners, router gateways, and anything unclassified start restricted.
 * @param {object|null|undefined} provider
 * @param {{ backend?: string|null }} [context]
 * @returns {boolean}
 */
export function htmlPagesAllowToolsByDefault(provider, { backend = null } = {}) {
  if (backend) return false;
  if (!provider || typeof provider !== 'object') return false;
  if (localRuntimeKind(provider)) return false;
  if (gatewayForProvider(provider) || isGatewayNamespace(provider.id) || provider.orcarouterBacked === true) return false;
  const command = commandBasename(provider.command);
  if (TRUSTED_COMMANDS.has(command)) return true;
  if (provider.type === 'api' && TRUSTED_API_IDS.has(provider.id)) return true;
  return false;
}

/**
 * Card text for the choice stored on a run. Null for a record from before the toggle existed.
 * @param {{ allowTools?: boolean, toolAccess?: string }} run
 * @returns {string|null}
 */
export function htmlPagesToolLabel(run) {
  if (run?.toolAccess === 'forced') return 'Tool-free (OpenCode MTPLX)';
  if (run?.toolAccess === 'restricted' || run?.allowTools === false) return 'Restricted (HTML only)';
  if (run?.toolAccess === 'full' || run?.allowTools === true) return 'Full access';
  return null;
}
