/** Argv for an HTML Pages CLI run: a normal agent that can write the document and use subagents. */

import { isAntigravityCommand } from '../antigravity.js';
import { isCodexCommand } from '../codex.js';
import { isCursorCommand } from '../cursor.js';
import { GROK_NO_TOOL_ALLOWLIST, isGrokCommand } from '../grok.js';
import { isKiloCommand } from '../kilo.js';
import { isPiCommand } from '../pi.js';
import { commandBasename, isOpencodeCommand, OPENCODE_BUILD_AGENT } from './providerModels.js';

const flagMatches = (arg, flag) => arg === flag || (typeof arg === 'string' && arg.startsWith(`${flag}=`));

function dropOptions(args, flags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const flag = typeof arg === 'string' && flags.find((name) => flagMatches(arg, name));
    if (!flag) {
      out.push(arg);
      continue;
    }
    if (arg !== flag) continue;
    i += 1;
  }
  return out;
}

function dropValued(args, flag, values) {
  const blocked = new Set(values);
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg === 'string' && flagMatches(arg, flag)) {
      const inline = arg === flag ? null : arg.slice(flag.length + 1);
      const value = inline ?? args[i + 1];
      if (blocked.has(value)) {
        if (inline == null) i += 1;
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

function dropConfig(args, key) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-c' || arg === '--config') {
      const value = args[i + 1];
      if (typeof value === 'string' && value.startsWith(`${key}=`)) {
        i += 1;
        continue;
      }
    }
    if (typeof arg === 'string' && (arg.startsWith(`-c=${key}=`) || arg.startsWith(`--config=${key}=`))) continue;
    out.push(arg);
  }
  return out;
}

function replaceAgent(args, from, to) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--agent' && args[i + 1] === from) {
      out.push('--agent', to);
      i += 1;
      continue;
    }
    if (arg === `--agent=${from}`) {
      out.push('--agent', to);
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Saved and headless argv with plan, read-only, and subagent bans removed.
 * Vendor builders then add the write-capable default when the posture is absent.
 * @param {object} provider
 * @param {string[]} [args]
 * @returns {string[]}
 */
export function htmlPagesAgentArgs(provider, args = []) {
  let next = [...args];
  next = next.filter((arg) => arg !== '--no-subagents');
  next = dropValued(next, '--disable', ['multi_agent']);
  next = dropConfig(next, 'features.multi_agent');
  const command = provider?.command;
  const base = commandBasename(command);
  if (isGrokCommand(command)) {
    next = dropValued(next, '--permission-mode', ['plan']);
    next = dropValued(next, '--tools', [GROK_NO_TOOL_ALLOWLIST]);
    next = dropOptions(next, ['--disallowed-tools']);
  } else if (base === 'claude') {
    next = dropValued(next, '--permission-mode', ['plan']);
    next = dropValued(next, '--tools', ['']);
    next = dropOptions(next, ['--disallowedTools']);
    if (!next.some((arg) => arg === '--dangerously-skip-permissions' || arg === '--allow-dangerously-skip-permissions' || arg === '--permission-mode' || (typeof arg === 'string' && arg.startsWith('--permission-mode=')))) {
      next.push('--dangerously-skip-permissions');
    }
  } else if (isCodexCommand(command)) {
    next = dropValued(next, '--sandbox', ['read-only']);
    next = dropValued(next, '-s', ['read-only']);
    const hasSandbox = next.some((arg) => arg === '--sandbox' || arg === '-s' || (typeof arg === 'string' && (arg.startsWith('--sandbox=') || arg.startsWith('-s='))));
    if (!next.includes('exec')) next.unshift('exec');
    if (!hasSandbox && !next.includes('--dangerously-bypass-approvals-and-sandbox') && !next.includes('--full-auto')) {
      next.splice(next.indexOf('exec') + 1, 0, '--dangerously-bypass-approvals-and-sandbox');
    }
  } else if (isPiCommand(command)) {
    next = next.filter((arg) => !['--no-tools', '--no-builtin-tools', '--no-extensions', '--no-skills', '--no-approve', '-na'].includes(arg));
  } else if (isOpencodeCommand(command) || isKiloCommand(command)) {
    next = replaceAgent(next, 'plan', OPENCODE_BUILD_AGENT);
  } else if (isAntigravityCommand(command)) {
    next = dropValued(next, '--mode', ['plan']);
    next = next.filter((arg) => arg !== '--sandbox');
  } else if (isCursorCommand(command)) {
    next = next.filter((arg) => arg !== '--trust');
  }
  return next;
}

/** Provider clone whose saved argv cannot pin plan or read-only mode. API records are unchanged. */
export function htmlPagesAgentProvider(provider) {
  if (!provider || provider.type === 'api') return provider;
  const args = htmlPagesAgentArgs(provider, [...(provider.args || []), ...(provider.headlessArgs || [])]);
  const next = { ...provider, args, headlessArgs: [] };
  if (provider.apiKey && !next.apiKey) {
    Object.defineProperty(next, 'apiKey', { value: provider.apiKey, enumerable: false, configurable: true });
  }
  return next;
}
