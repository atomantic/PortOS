import { describe, expect, it, vi, beforeEach } from 'vitest';

// maybeCreateInvestigationTask → createInvestigationTask → addTask does real
// store I/O; stub it so the skip-vs-create gate can be asserted in isolation.
// getAllTasks feeds the fingerprint dedup scan (#2615).
vi.mock('../cos/cosState.js', () => ({ getConfig: vi.fn().mockResolvedValue({ autoApproveInvestigations: true }) }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: vi.fn().mockResolvedValue('fixture-local'), UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../cos/cosTaskStore.js', () => ({ addTask: vi.fn(), updateTask: vi.fn(), getAllTasks: vi.fn() }));

import { analyzeAgentFailure, failureAnalysisTail, COMPLETION_REASON_ANALYSES, ERROR_PATTERNS, SNIPPET_RAW_MAX_CHARS, resolveFailedTaskDecision, resolveFailedTaskUpdate, resolveUndeliveredTaskUpdate, resolveTypeFailureSignal, maybeCreateInvestigationTask, createInvestigationTask, redactFailureSnippet, endsAwaitingUserInput, AWAITING_INPUT_TAIL_CHARS, MAX_TASK_RETRIES } from './agentErrorAnalysis.js';
import { INVESTIGATION_CIRCUIT_WINDOW_MS, INVESTIGATION_CIRCUIT_MAX_CREATIONS } from '../../lib/investigationTasks.js';
import { __resetInvestigationCircuit } from '../investigationTaskProducer.js';
// The pure policy + fingerprint moved to the shared leaf so every failure-driven
// producer reads one definition; the create path here still applies it.
import {
  INVESTIGATION_LOOP_WINDOW_MS,
  INVESTIGATION_STORM_HOLD_THRESHOLD,
  resolveInvestigationApproval,
} from '../../lib/investigationTasks.js';
import { describeTrustGateFailure } from '../../lib/tuiReadyTracker.js';
import { PII_PATTERNS } from '../../lib/piiRedactionPatterns.js';
import { detectImmediateFallbackSignal } from '../../lib/aiToolkit/errorDetection.js';
import { API_ACCESS_ERROR_CATEGORIES } from './agentErrorAnalysis.js';
import { ENVIRONMENTAL_ERROR_CATEGORIES } from '../taskLearning/store.js';
import { getConfig } from '../cos/cosState.js';
import { addTask, updateTask, getAllTasks } from '../cos/cosTaskStore.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { groupTasksByStatus, getAutoApprovedTasks, getAwaitingApprovalTasks } from '../../lib/taskParser.js';

// Fixed clock for the retry-hold stamp, so the assertion is exact.
const HOLD_NOW = Date.parse('2026-08-02T12:00:00.000Z');

// Default store shape for suites that exercise the create path: no existing
// tasks, so the fingerprint dedup never fires unless a test arranges it.
const mockEmptyStore = () => {
  getAllTasks.mockReset();
  getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
};

// analyzeAgentFailure ignores output shorter than 50 chars (treats it as a
// startup failure), so wrap each error line with a benign, pattern-free lead
// line that pushes the total past the threshold without matching any category.
const withLead = (errorLine) =>
  ['Initializing agent session and preparing the working directory.', errorLine].join('\n');

describe('analyzeAgentFailure', () => {
  it('classifies unsupported Codex model errors instead of matching prompt text', () => {
    const output = [
      'Global instructions:',
      'PortOS intentionally omits authentication in this deployment.',
      ...Array.from({ length: 220 }, (_, i) => `prompt line ${i}`),
      'ERROR: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-5\' model is not supported when using Codex with a ChatGPT account."}}'
    ].join('\n');

    const analysis = analyzeAgentFailure(output, { id: 'task-1' }, 'gpt-5');

    expect(analysis.category).toBe('model-not-supported');
    expect(analysis.message).toContain('gpt-5');
    expect(analysis.suggestedFix).toContain('provider model configuration');
  });

  it('classifies Claude extra-usage status as a usage-limit fallback condition', () => {
    const output = [
      'Claude Code starting...',
      ...Array.from({ length: 60 }, (_, i) => `setup line ${i}`),
      'Now using extra usage'
    ].join('\n');

    const analysis = analyzeAgentFailure(output, { id: 'task-2' }, 'claude-opus');

    expect(analysis.category).toBe('usage-limit');
    expect(analysis.requiresFallback).toBe(true);
    expect(analysis.suggestedFix).toContain('fallback provider');
  });

  it('does not classify ordinary prose about extra usage as a usage-limit fallback condition', () => {
    const output = [
      'The task failed while editing docs.',
      'The draft mentions extra usage examples in a billing section.',
      'Error: markdown validation failed'
    ].join('\n');

    const analysis = analyzeAgentFailure(output, { id: 'task-3' }, 'claude-opus');

    expect(analysis.category).not.toBe('usage-limit');
    expect(analysis.requiresFallback).toBeUndefined();
  });

  it('does not classify status-line prefixes as usage-limit fallback conditions', () => {
    const output = [
      'The task failed while editing docs.',
      'Now using extra usage examples in release notes',
      'Error: markdown validation failed'
    ].join('\n');

    const analysis = analyzeAgentFailure(output, { id: 'task-4' }, 'claude-opus');

    expect(analysis.category).not.toBe('usage-limit');
    expect(analysis.requiresFallback).toBeUndefined();
  });
});

// Exercises the real exported ERROR_PATTERNS via analyzeAgentFailure, replacing
// the inline copy that used to live (and drift) in subAgentSpawner.test.js.
describe('analyzeAgentFailure — ERROR_PATTERNS classification', () => {
  // Real incident 2026-08-17: `model_reasoning_effort = "max"` in the global
  // codex config. Codex rejects it while LOADING the config, before the prompt
  // is read, so all three retries died identically and the run escalated to an
  // investigation task instead of a Tier 1 config fix.
  it('classifies a codex config-load rejection as cli-config-invalid', () => {
    const line = 'Error: /home/x/.codex/config.toml:3:26: unknown variant `max`, expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`\n    in `model_reasoning_effort`';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'gpt-5.6-sol');
    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.actionable).toBe(true);
    expect(analysis.origin).toBe('runner');
    expect(analysis.message).toContain('max');
    expect(analysis.message).toContain('model_reasoning_effort');
    // The rejection line embeds the OS username in its path — it must never be
    // echoed into a failure record (Sensitive Data & Privacy, AGENTS.md).
    expect(analysis.message).not.toContain('/home/x/');
  });

  // Same incident, the OTHER source: PortOS's own `-c model_reasoning_effort=max`
  // override. Codex reports an override rejection with the same "Error loading
  // config.toml" lead but NO file:line:col prefix, so this wording is what the
  // three failing runs on 2026-08-17 actually recorded — verified by running
  // `codex exec -c model_reasoning_effort=max -`. Classifying it (not falling
  // through to `unknown`) is what keeps it a Tier 1 config fix instead of an
  // escalated investigation. `resolveCliEffort` is what stops PortOS emitting
  // the bad value in the first place (server/lib/provider/providerModels.js).
  it('classifies a codex -c override rejection (no file path in the message)', () => {
    const line = 'Error loading config.toml: unknown variant `max`, expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`\n    in `model_reasoning_effort`';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'gpt-5.6-sol');
    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.rejectedConfigKey).toBe('model_reasoning_effort');
    expect(analysis.rejectedConfigValue).toBe('max');
    // A CLI that dies at config load dies identically every time — the run must
    // block on the FIRST failure rather than burn all three retries on it.
    const decision = resolveFailedTaskDecision({ id: 't', metadata: {} }, analysis);
    expect(decision.status).toBe('blocked');
    expect(decision.metadataUpdates.blockedCategory).toBe('cli-config-invalid');
  });

  // Real incident 2026-08-18: the Codex desktop app wrote `service_tier =
  // "default"` into the shared `~/.codex/config.toml`, and the older `codex` on
  // PATH — the binary PortOS spawns — accepts only `fast` or `flex`. Every
  // codex agent on the machine died at config load. The first pass at this fix
  // text told the reader to check "the provider's ladder in providerModels.js",
  // which was a dead end in that incident: the analysis must retain
  // the CLI's own config file as the source.
  it('keeps the historical config remedy without inventing the source of an optional speed override', () => {
    const line = 'Error loading config.toml: unknown variant `default`, expected `fast` or `flex`\nin `service_tier`';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'gpt-5.6-luna');
    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.rejectedConfigKey).toBe('service_tier');
    expect(analysis.rejectedConfigValue).toBe('default');
    expect(analysis.suggestedFix).toContain('explicit PortOS execution-speed selection');
    expect(analysis.suggestedFix).toContain('does not prove which source');
    expect(analysis.suggestedFix).toContain('~/.codex/config.toml');
    // Pointing only at the effort ladder for optional speed config is the failure
    // mode this test exists to prevent.
    expect(analysis.suggestedFix).not.toContain('providerModels.js');
  });

  // The mirror case: `model_reasoning_effort` IS a PortOS `-c` override, so the
  // fix belongs in the effort ladder and editing the CLI config would be undone
  // on the next spawn.
  it('blames the PortOS override for a key PortOS does supply', () => {
    const line = 'Error loading config.toml: unknown variant `max`, expected one of `low`, `high`\nin `model_reasoning_effort`';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'gpt-5.6-sol');
    expect(analysis.suggestedFix).toContain('providerModels.js');
    expect(analysis.suggestedFix).not.toContain('PortOS never supplies');
  });

  // The CLI enumerates what it WILL accept; the escalation card shows the fix
  // text, not the raw log, so the accepted values have to ride along with it.
  it('echoes the accepted values the CLI listed', () => {
    const line = 'Error loading config.toml: unknown variant `default`, expected `fast` or `flex`\nin `service_tier`';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'gpt-5.6-luna');
    expect(analysis.rejectedConfigExpected).toBe('`fast` or `flex`');
    expect(analysis.suggestedFix).toContain('expects `fast` or `flex`');
  });

  // No `expected` clause (and no `in \`key\`` line) — the fix degrades to naming
  // both possible sources rather than interpolating an empty list.
  it('omits the accepted-values clause when the CLI did not list any', () => {
    const line = 'Error loading config.toml: unknown field `mystery_setting` while parsing the provider table';
    const analysis = analyzeAgentFailure(withLead(line), { id: 't' }, 'x');
    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.rejectedConfigExpected).toBeNull();
    expect(analysis.suggestedFix).not.toContain('This CLI version expects');
    expect(analysis.suggestedFix).toContain('Look first in');
  });

  it('classifies a config file that fails to load at all', () => {
    const analysis = analyzeAgentFailure(withLead('Error loading config.toml: expected a value after the equals sign'), { id: 't' }, 'x');
    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.actionable).toBe(true);
  });

  // Real incident (agent-a12b1837): the attachable Stage 3 pr-reviewer recipe
  // carried `--no-session-persistence`, which Claude Code accepts only under
  // `--print`. The CLI exited at argv-parse time — three seconds in, before the
  // prompt was pasted — so the ONLY thing in the PTY transcript was the shell's
  // echo of PortOS's own launch command, and the loose MCP sweep classified the
  // run off `--mcp-config '{"mcpServers":{}}'` as an "MCP server error". Three
  // retries, three bogus diagnoses. Both halves are asserted here: the flag
  // rejection is recognised, and the echoed argv alone is not an MCP failure.
  it('classifies a CLI argv rejection as cli-config-invalid and names the flag', () => {
    const echoedArgv = "claude --permission-mode acceptEdits --settings '{\"sandbox\":{\"enabled\":true}}' "
      + "--disallowedTools 'WebFetch,WebSearch' --strict-mcp-config --mcp-config '{\"mcpServers\":{}}' "
      + '--no-chrome --no-session-persistence --disable-slash-commands --model qwen3-coder:30b --bare; exit $?';
    const output = [echoedArgv, 'Error: --no-session-persistence can only be used with --print mode.'].join('\n');

    const analysis = analyzeAgentFailure(output, { id: 't' }, 'qwen3-coder:30b', { completionReason: 'shell-exit' });

    expect(analysis.category).toBe('cli-config-invalid');
    expect(analysis.actionable).toBe(true);
    expect(analysis.origin).toBe('runner');
    expect(analysis.rejectedCliFlag).toBe('--no-session-persistence');
    expect(analysis.suggestedFix).toContain('--print mode');
    expect(analysis.suggestedFix).toContain('providerVendors.js');
  });

  it('does not read PortOS\'s own empty --mcp-config argv as an MCP outage', () => {
    // The echoed launch line WITHOUT the rejection under it — nothing here is a
    // failure, so it must fall through to the generic bucket rather than being
    // filed as an MCP server error off the `"mcpServers"` key or the flag names.
    const echoedArgv = "claude --strict-mcp-config --mcp-config '{\"mcpServers\":{}}' --no-chrome "
      + '--disable-slash-commands --model qwen3-coder:30b --bare; exit $?';

    expect(analyzeAgentFailure(withLead(echoedArgv), { id: 't' }, 'x').category).not.toBe('mcp-error');
  });

  it('still classifies a genuine MCP server failure', () => {
    const analysis = analyzeAgentFailure(withLead('MCP server "notes" failed to connect: connection refused'), { id: 't' }, 'x');
    expect(analysis.category).toBe('mcp-error');
  });

  it('classifies a 404 model-not-found error as actionable', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 404 - model: claude-4-ultra not found'), { id: 't' }, 'claude-4-ultra');
    expect(analysis.category).toBe('model-not-found');
    expect(analysis.actionable).toBe(true);
  });

  it('classifies a not_found_error model response as model-not-found', () => {
    const analysis = analyzeAgentFailure(withLead('Response: not_found_error - the requested model does not exist'), { id: 't' }, 'x');
    expect(analysis.category).toBe('model-not-found');
    expect(analysis.actionable).toBe(true);
  });

  it("classifies the Claude CLI's own \"issue with the selected model\" rejection as model-not-found", () => {
    // Regression: this is the CLI's startup rejection of `--model <id>`, printed
    // before any API call — so no `API Error: 4NN` token, and it matched none of
    // the model patterns. It fell into `unknown` ("did not match known
    // patterns"), which autoFixer maps to Tier 4 (escalate): the task burned all
    // three retries and spawned an investigation instead of getting the Tier 1
    // config/env model correction it deserved.
    const output = withLead("There's an issue with the selected model (gemini-3.6-flash). It may not exist or you may not have access to it. Run --model to pick a different model.");
    const analysis = analyzeAgentFailure(output, { id: 't' }, 'gemini-3.6-flash');
    expect(analysis.category).toBe('model-not-found');
    expect(analysis.actionable).toBe(true);
    // Distinctive CLI banner text, not something a task's own output prints.
    expect(analysis.origin).toBe('provider');
    // The rejected id is extracted from the message, not just echoed from config.
    expect(analysis.affectedModel).toBe('gemini-3.6-flash');
    expect(analysis.message).toContain('gemini-3.6-flash');
  });

  describe('launcher interactive sign-in in an unattended run', () => {
    const options = { completionReason: 'shell-exit', completionError: 'Process exited with code 1' };
    const spin = '⠼ Starting Example authentication… ⠴ Starting Example authentication… ⠦ Starting Example authentication… ';

    it('classifies the callback-port collision as a provider auth-error, not unknown', () => {
      const analysis = analyzeAgentFailure(withLead(`${spin}listen EADDRINUSE: address already in use 127.0.0.1:8787`), { id: 't' }, 'x', options);
      expect(analysis).toMatchObject({ category: 'auth-error', origin: 'provider', actionable: false, requiresFallback: true });
      expect(analysis.message).toContain('8787');
    });

    it('classifies the unanswered browser login timeout the same way', () => {
      const output = withLead('⠧ Waiting for Example login in your browser…\nError: Example login timed out after five minutes');
      expect(analyzeAgentFailure(output, { id: 't' }, 'x', options)).toMatchObject({ category: 'auth-error', origin: 'provider' });
    });

    it('classifies an input-ready deadline that fired mid sign-in as a provider auth-error', () => {
      const waiting = '⠏ Waiting for Example login in your browser…\r⠋ Waiting for Example login in your browser…\r⠙ Waiting for Example login in your browser…\n';
      const output = withLead(`⠧ Starting Example authentication…\nComplete Example login:\nhttps://sso.example.com/authorize?state=x\n${waiting}`);
      const analysis = analyzeAgentFailure(output, { id: 't' }, 'x', { completionReason: 'tui-not-ready', completionError: 'claude did not present an input prompt within 45s, so no prompt was sent.' });
      expect(analysis).toMatchObject({ category: 'auth-error', origin: 'provider', actionable: false, requiresFallback: true, completionReason: 'tui-not-ready' });
    });

    it('keeps the startup verdict when the run got past the sign-in spinner', () => {
      const output = withLead('⠙ Waiting for Example login in your browser…\nSigned in.\nWelcome to the CLI, loading workspace and plugins now');
      expect(analyzeAgentFailure(output, { id: 't' }, 'x', { completionReason: 'tui-not-ready', completionError: 'x' }).category).toBe('startup-failure');
    });

    it('does not promote a transcript that only quotes the spinner line', () => {
      const output = withLead('The log said "Starting Example authentication…" and then the tests failed: test failed: expected 1 to be 2');
      // The pre-existing loose `authentication` rule may still match, but only as
      // output-scan, which never benches the provider.
      expect(analyzeAgentFailure(output, { id: 't' }, 'x', options).origin).not.toBe('provider');
    });
  });

  it('classifies a 401/authentication error as actionable auth-error', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 401 Unauthorized — authentication failed'), { id: 't' }, 'x');
    expect(analysis.category).toBe('auth-error');
    expect(analysis.actionable).toBe(true);
  });

  it('classifies a 429 rate-limit error as non-actionable (transient retry)', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 429 Too Many Requests, please slow down'), { id: 't' }, 'x');
    expect(analysis.category).toBe('rate-limit');
    expect(analysis.actionable).toBe(false);
  });

  it('classifies a 5xx server error as non-actionable (transient)', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 500 Internal Server Error from the provider'), { id: 't' }, 'x');
    expect(analysis.category).toBe('server-error');
    expect(analysis.actionable).toBe(false);
  });

  it('classifies a connection-refused error as network-error', () => {
    const analysis = analyzeAgentFailure(withLead('Error: connect ECONNREFUSED 127.0.0.1:443 while reaching the API'), { id: 't' }, 'x');
    expect(analysis.category).toBe('network-error');
    expect(analysis.actionable).toBe(false);
  });

  it('attaches compaction hints to context-length errors', () => {
    const analysis = analyzeAgentFailure(withLead('Error: maximum context length exceeded for this request'), { id: 't' }, 'x');
    expect(analysis.category).toBe('context-length');
    expect(analysis.compaction?.needed).toBe(true);
  });

  it('lets Claude Code\'s structured output-ceiling banner override a false idle phase', () => {
    const banner = "API Error: Claude's response exceeded the 32000 output token maximum.\nTo configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.";
    const analysis = analyzeAgentFailure(withLead(banner), { id: 't' }, 'local-model', {
      completionReason: 'merge-queue-idle-timeout',
    });
    expect(analysis.category).toBe('output-length');
    expect(analysis.origin).toBe('provider');
    expect(analysis.actionable).toBe(false);
    expect(analysis.compaction).toMatchObject({ needed: true, reason: 'output-limit' });
    expect(analysis.completionReason).toBe('merge-queue-idle-timeout');
  });

  it('does not promote ordinary prose about Claude Code output limits to provider origin', () => {
    const prose = "The prior run said Claude's response exceeded the 32000 output token maximum and named CLAUDE_CODE_MAX_OUTPUT_TOKENS.";
    const analysis = analyzeAgentFailure(withLead(prose), { id: 't' }, 'local-model', {
      completionReason: 'idle-no-changes',
    });
    expect(analysis.category).toBe('no-changes');
    expect(analysis.origin).toBe('runner');
  });

  it('classifies an Ollama context overflow separately from a generic context-length error', () => {
    const body = 'API Error: 400 {"error":{"code":400,"message":"request (32768 tokens) exceeds the available ' +
      'context size (32768 tokens), try increasing it","type":"exceed_context_size_error",' +
      '"n_prompt_tokens":32768,"n_ctx":32768}}';
    const analysis = analyzeAgentFailure(withLead(body), { id: 't' }, 'qwen3.8:27b');
    // NOT `context-length`: the task isn't too big, the daemon loaded the model
    // at 32K. Splitting the task (that rule's advice) would lose the work again.
    expect(analysis.category).toBe('ollama-context-window');
    expect(analysis.actionable).toBe(true);
    expect(analysis.affectedContextLength).toBe(32768);
    expect(analysis.requestedTokens).toBe(32768);
    expect(analysis.suggestedFix).toContain('num_ctx');
  });

  it('classifies an Ollama tool-capability rejection as a model problem, not a bad request', () => {
    const body = 'API Error: 400 registry.ollama.ai/library/gemma3:27b does not support tools';
    const analysis = analyzeAgentFailure(withLead(body), { id: 't' }, 'gemma3:27b');
    // NOT `bad-request`: the request was well-formed and the model simply can't
    // emit tool calls, so "check prompt formatting" (that rule's advice) sends
    // the retry after a defect that isn't there.
    expect(analysis.category).toBe('model-not-found');
    expect(analysis.origin).toBe('provider');
    expect(analysis.actionable).toBe(true);
    // The registry path is stripped down to the tag a provider's model field holds.
    expect(analysis.affectedModel).toBe('gemma3:27b');
    expect(analysis.affectedCapability).toBe('tools');
    expect(analysis.suggestedFix).toMatch(/tool-capable model/i);
  });

  it('classifies the same rejection for a non-tools capability', () => {
    const body = 'API Error: 400 {"error":"nomic-embed-text:latest does not support chat"}';
    const analysis = analyzeAgentFailure(withLead(body), { id: 't' }, 'nomic-embed-text:latest');
    expect(analysis.category).toBe('model-not-found');
    expect(analysis.affectedModel).toBe('nomic-embed-text:latest');
    expect(analysis.affectedCapability).toBe('chat');
  });

  it('does not classify prose about tool support as a model rejection', () => {
    // This file's rules sweep the whole transcript, and an agent editing this
    // very code writes the phrase in passing — without the `API Error: 4NN`
    // anchor that output would be misread as a provider signal.
    const prose = 'Noted in the review that gemma3:27b does not support tools, so the harness needs a different model.';
    const analysis = analyzeAgentFailure(withLead(prose), { id: 't' }, 'x');
    expect(analysis.category).not.toBe('model-not-found');
  });

  it('still classifies an ordinary malformed request as bad-request', () => {
    const body = 'API Error: 400 {"type":"invalid_request_error","message":"messages: at least one message is required"}';
    const analysis = analyzeAgentFailure(withLead(body), { id: 't' }, 'x');
    expect(analysis.category).toBe('bad-request');
  });

  it('falls back to an unknown, non-actionable category for unrecognized output', () => {
    const analysis = analyzeAgentFailure(withLead('The agent halted after an unrecognized condition with no diagnostic.'), { id: 't' }, 'x');
    expect(analysis.category).toBe('unknown');
    expect(analysis.actionable).toBe(false);
  });

  it('treats near-empty output as a startup failure', () => {
    const analysis = analyzeAgentFailure('boom', { id: 't' }, 'x');
    expect(analysis.category).toBe('startup-failure');
    expect(analysis.actionable).toBe(false);
  });
});

// Classification provenance (#2642): the environmental-exclusion gate in
// task-learning trusts `origin` to tell a genuine provider/runner signal from a
// loose keyword sweep over agent output, so every classifier return stamps one.
describe('analyzeAgentFailure — provenance origin (#2642)', () => {
  it('stamps provider origin on a structured API-error rate-limit', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 429 Too Many Requests, please slow down'), { id: 't' }, 'x');
    expect(analysis.category).toBe('rate-limit');
    expect(analysis.origin).toBe('provider');
  });

  it('stamps output-scan origin on a bare "rate limit" phrase in agent output', () => {
    // A failing test whose tail prints "rate limit" trips /rate.?limit/ but is NOT
    // a provider signal — it must stay output-scan so learning counts it as real.
    const analysis = analyzeAgentFailure(withLead('FAIL src/foo.test.js — the rate limit guard rejected the request'), { id: 't' }, 'x');
    expect(analysis.category).toBe('rate-limit');
    expect(analysis.origin).toBe('output-scan');
  });

  it('stamps runner origin on a structured ECONNREFUSED but output-scan on a bare "network error"', () => {
    const refused = analyzeAgentFailure(withLead('Error: connect ECONNREFUSED 127.0.0.1:443 while reaching the API'), { id: 't' }, 'x');
    expect(refused.category).toBe('network-error');
    expect(refused.origin).toBe('runner');

    const bare = analyzeAgentFailure(withLead('The integration test asserted a network error banner is shown'), { id: 't' }, 'x');
    expect(bare.category).toBe('network-error');
    expect(bare.origin).toBe('output-scan');
  });

  it('stamps provider origin on a structured 401 but output-scan on a bare "unauthorized"', () => {
    const structured = analyzeAgentFailure(withLead('API Error: 401 Unauthorized — authentication failed'), { id: 't' }, 'x');
    expect(structured.origin).toBe('provider');

    const bare = analyzeAgentFailure(withLead('The e2e suite failed: expected a 403 when unauthorized users hit /admin'), { id: 't' }, 'x');
    expect(bare.category).toBe('auth-error');
    expect(bare.origin).toBe('output-scan');
  });

  it('stamps provider origin on structured model errors', () => {
    expect(analyzeAgentFailure(withLead('API Error: 404 - model: claude-4-ultra not found'), { id: 't' }, 'x').origin).toBe('provider');
    expect(analyzeAgentFailure(withLead('Response: not_found_error - the requested model does not exist'), { id: 't' }, 'x').origin).toBe('provider');
  });

  it('stamps provider origin on a distinctive usage-limit idiom but output-scan on a bare "quota exceeded"', () => {
    const idiom = analyzeAgentFailure(withLead('You have hit your usage limit for this account.'), { id: 't' }, 'x');
    expect(idiom.category).toBe('usage-limit');
    expect(idiom.origin).toBe('provider');

    const generic = analyzeAgentFailure(withLead('The integration test expected a quota exceeded response from the stub.'), { id: 't' }, 'x');
    expect(generic.category).toBe('usage-limit');
    expect(generic.origin).toBe('output-scan');
  });

  // One signature for both tables (aiToolkit/errorDetection.js): every real
  // Claude Code banner kind must bench, and prose containing the words must not.
  it.each([
    "You've hit your session limit · resets 12:40am (UTC)",
    "You've hit your weekly limit · resets Mon",
    "You've hit your 5-hour limit",
    "You've hit your Opus usage limit",
    'Claude usage limit reached',
  ])('promotes the usage-limit banner %j to a provider signal', (banner) => {
    const analysis = analyzeAgentFailure(withLead(banner), { id: 't' }, 'x');
    expect(analysis.category).toBe('usage-limit');
    expect(analysis.origin).toBe('provider');
  });

  it.each([
    'he had hit your limit of patience',
    'the tool hit your tool call limit while indexing',
  ])('does not promote prose that merely contains limit words: %j', (prose) => {
    const analysis = analyzeAgentFailure(withLead(prose), { id: 't' }, 'x');
    expect(analysis.origin).not.toBe('provider');
    expect(analysis.category).not.toBe('usage-limit');
  });

  it.each([
    'FAIL src/foo.test.js — the usage limit guard rejected the request',
    'The docs describe a usage limit for uploaded files.',
  ])('classifies but does not promote a bare usage-limit phrase: %j', (prose) => {
    const analysis = analyzeAgentFailure(withLead(prose), { id: 't' }, 'x');
    expect(analysis.category).toBe('usage-limit');
    expect(analysis.origin).toBe('output-scan');
  });

  it('keeps promoting the older "<N>-hour limit reached" banner', () => {
    const analysis = analyzeAgentFailure(withLead('5-hour limit reached ∙ resets 3pm'), { id: 't' }, 'x');
    expect(analysis.category).toBe('usage-limit');
    expect(analysis.origin).toBe('provider');
  });

  // A spent agy subscription used to match no usage-limit alternative at all
  // ("quota reached" is not "quota exceeded", "your limits" is not "usage
  // limit"), so it stayed `unknown` and agy was never benched — every
  // subsequent dequeue re-picked the dead provider.
  it('classifies and promotes the Antigravity spent-quota banner', () => {
    const analysis = analyzeAgentFailure(
      withLead('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h51m14s.'),
      { id: 't' },
      'x'
    );
    expect(analysis.category).toBe('usage-limit');
    expect(analysis.origin).toBe('provider');
    expect(analysis.requiresFallback).toBe(true);
  });

  it('stamps output-scan on model-not-supported (indistinguishable from a test asserting the phrase)', () => {
    const analysis = analyzeAgentFailure(withLead("The 'gpt-5' model is not supported when using Codex with a ChatGPT account."), { id: 't' }, 'gpt-5');
    expect(analysis.category).toBe('model-not-supported');
    expect(analysis.origin).toBe('output-scan');
  });

  it('promotes to provider when a structured marker appears LATER than a loose match in the window', () => {
    // Regex returns the leftmost match ("rate limit"), but a genuine "API Error: 429"
    // later in the same output is still a real provider signal → provider, not output-scan.
    const output = [
      'Initializing agent session and preparing the working directory.',
      'Note: the rate limit guard is enabled for this run',
      'API Error: 429 Too Many Requests — backing off'
    ].join('\n');
    const analysis = analyzeAgentFailure(output, { id: 't' }, 'x');
    expect(analysis.category).toBe('rate-limit');
    expect(analysis.origin).toBe('provider');
  });

  it('stamps runner origin on a startup failure and output-scan on an unknown match', () => {
    expect(analyzeAgentFailure('boom', { id: 't' }, 'x').origin).toBe('runner');
    expect(analyzeAgentFailure(withLead('The agent halted after an unrecognized condition with no diagnostic.'), { id: 't' }, 'x').origin).toBe('output-scan');
  });

  it('stamps output-scan on a non-environmental keyword match (test-failure)', () => {
    const analysis = analyzeAgentFailure(withLead('A unit test failed while running the suite; review the assertions'), { id: 't' }, 'x');
    expect(analysis.category).toBe('test-failure');
    expect(analysis.origin).toBe('output-scan');
  });
});

// Pure decision branch of resolveFailedTaskUpdate. Replaces the inline
// resolveFailedTaskStatus copy in subAgentSpawner.test.js, which omitted the
// MAX_TOTAL_SPAWNS short-circuit and the compaction metadata entirely.
describe('agent-reported blocks', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const outcome = { status: 'blocked', reason: 'The upstream fix has not landed.' };

  it.each([[0, 15], ['1', 60]])('waits after %s prior failures', (failureCount, minutes) => {
    const update = resolveUndeliveredTaskUpdate({ metadata: { failureCount } }, outcome, 'agent-x', now);
    expect(update).toMatchObject({ status: 'blocked', metadata: {
      blockedCategory: 'task-blocked-wait', blockedReason: outcome.reason, taskOutcome: outcome,
      failureCount: Number(failureCount) + 1, deliveryDecisionAgentId: 'agent-x',
      cooldownUntil: new Date(now + minutes * 60_000).toISOString(),
    } });
    expect(update.metadata.retryPendingCleanup).toBeUndefined();
  });

  it('keeps the existing exhausted decision and options on the third failure', () => {
    const update = resolveUndeliveredTaskUpdate({ metadata: { failureCount: 2 } }, outcome, 'agent-x', now);
    expect(update).toMatchObject({ status: 'blocked', metadata: { blockedCategory: 'task-recovery-exhausted', failureCount: 3 } });
    expect(update.metadata.cooldownUntil).toBeUndefined();
    expect(update.metadata.blockedReason).toContain('Options:\n1. Fix the reported cause');
  });

  it.each([
    [{ status: 'incomplete' }, 'in_progress', { retryPendingCleanup: 'agent-x', failureCount: 1 }],
    [{ recovery: { mode: 'approval', options: ['Wait for signoff'] } }, 'blocked', { blockedCategory: 'task-approval' }],
    [{ recovery: { mode: 'runtime' } }, 'in_progress', { retryPendingCleanup: 'agent-x' }],
    [{ recovery: { mode: 'dependency-wait' } }, 'in_progress', { retryPendingCleanup: 'agent-x' }],
  ])('leaves the existing recovery decision for %j intact', (report, status, metadata) => {
    const update = resolveUndeliveredTaskUpdate({ metadata: {} }, { ...outcome, ...report }, 'agent-x', now);
    expect(update).toMatchObject({ status, metadata });
    expect(update.metadata.cooldownUntil).toBeUndefined();
  });
});

describe('host-capability blocks', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const outcome = { status: 'blocked', reason: 'Watcher tests need file notifications.',
    recovery: { mode: 'host', capability: 'native-file-notifications' } };

  it('holds the task without spending its retry budget while the host has lost the capability', () => {
    const update = resolveUndeliveredTaskUpdate({ metadata: { failureCount: 2, retryPendingCleanup: 'agent-old' } }, outcome, 'agent-x', now,
      { hostUnavailable: () => true });
    expect(update).toMatchObject({ status: 'blocked', metadata: {
      blockedCategory: 'task-blocked-wait', hostCapabilityWait: 'native-file-notifications', failureCount: 2,
      taskOutcome: outcome, deliveryDecisionAgentId: 'agent-x', cooldownUntil: new Date(now + 15 * 60_000).toISOString(),
    } });
    expect(update.metadata.retryPendingCleanup).toBeUndefined();
    expect(update.metadata.blockedReason).toContain(outcome.reason);
  });

  it('treats the claim as an ordinary counted block when the host probe sees no outage', () => {
    const update = resolveUndeliveredTaskUpdate({ metadata: { failureCount: 2 } }, outcome, 'agent-x', now,
      { hostUnavailable: () => false });
    expect(update).toMatchObject({ status: 'blocked', metadata: { blockedCategory: 'task-recovery-exhausted', failureCount: 3 } });
    expect(update.metadata.hostCapabilityWait).toBeUndefined();
  });
});

describe('resolveFailedTaskDecision', () => {
  const task = (metadata = {}) => ({ id: 'task-1', description: 'test', metadata });

  describe('actionable errors', () => {
    it('blocks immediately and hands the original analysis to the investigation', () => {
      const errorAnalysis = { actionable: true, category: 'model-not-found', message: 'Model not found' };
      const decision = resolveFailedTaskDecision(task(), errorAnalysis);
      expect(decision.status).toBe('blocked');
      expect(decision.investigationAnalysis).toBe(errorAnalysis);
      expect(decision.metadataUpdates.blockedCategory).toBe('model-not-found');
      expect(decision.metadataUpdates.blockedReason).toBe('Model not found');
    });

    it('blocks regardless of prior failure count', () => {
      const decision = resolveFailedTaskDecision(task({ failureCount: 0 }), { actionable: true, category: 'bad-request', message: 'bad' });
      expect(decision.status).toBe('blocked');
    });

  });

  // #6124: an empty pr-reviewer stage burned MAX_TASK_RETRIES spawns and then
  // regenerated, because "the agent wrote nothing" was classified as an ordinary
  // retryable failure. A permanent failure re-fails identically, so it blocks now.
  describe('permanent failures', () => {
    const noOutput = {
      actionable: false,
      permanent: true,
      category: 'stage-produced-no-output',
      message: 'The pr-reviewer eligibility stage agent finished without writing any parseable output',
    };

    it('blocks on the FIRST failure and files no investigation task', () => {
      const decision = resolveFailedTaskDecision(task(), noOutput, { agentId: 'agent-z', now: HOLD_NOW });
      expect(decision.status).toBe('blocked');
      expect(decision.investigationAnalysis).toBeNull();
      expect(decision.metadataUpdates.failureCount).toBe(1);
      expect(decision.metadataUpdates.blockedCategory).toBe('stage-produced-no-output');
      expect(decision.metadataUpdates.blockedReason).toBe(noOutput.message);
      // No retry hold: there is no retry to release.
      expect(decision.metadataUpdates.retryPendingCleanup).toBeUndefined();
    });

    it('outranks the actionable branch so no investigation agent is spawned either', () => {
      const decision = resolveFailedTaskDecision(task(), { ...noOutput, actionable: true });
      expect(decision.status).toBe('blocked');
      expect(decision.investigationAnalysis).toBeNull();
    });
  });

  describe('non-actionable errors with retry tracking', () => {
    // NOT `pending` (#3373): the retry is HELD non-spawnable — `in_progress` plus
    // the hold marker — until `releaseRetryHold` writes its resume pointer.
    it('retries on the first failure (failureCount → 1) with no investigation', () => {
      const decision = resolveFailedTaskDecision(task(), { actionable: false, category: 'rate-limit', message: 'Rate limited' }, { agentId: 'agent-x', now: HOLD_NOW });
      expect(decision.status).toBe('in_progress');
      expect(decision.metadataUpdates.retryPendingCleanup).toBe('agent-x');
      expect(decision.metadataUpdates.retryPendingSince).toBe(new Date(HOLD_NOW).toISOString());
      expect(decision.metadataUpdates.failureCount).toBe(1);
      expect(decision.metadataUpdates.lastErrorCategory).toBe('rate-limit');
      expect(decision.investigationAnalysis).toBeNull();
    });

    // The agy "we're still verifying your account eligibility" banner is an
    // auth-error, but a self-clearing one — blocking the task strands work that
    // would have succeeded minutes later on a fallback provider. The signal is
    // emitted non-actionable precisely so it lands here; this pins the two files
    // together (the analysis comes from the real detector).
    it('retries — does not block — the self-clearing Antigravity eligibility block', () => {
      const analysis = detectImmediateFallbackSignal(
        "We're finishing verifying your account eligibility. This usually takes a moment. Please try again shortly."
      );
      expect(analysis.category).toBe('auth-error');
      const decision = resolveFailedTaskDecision(task(), analysis, { agentId: 'agent-y', now: HOLD_NOW });
      expect(decision.status).toBe('in_progress');
      expect(decision.investigationAnalysis).toBeNull();
    });

    it('blocks once failureCount reaches MAX_TASK_RETRIES', () => {
      const decision = resolveFailedTaskDecision(
        task({ failureCount: MAX_TASK_RETRIES - 1, lastErrorCategory: 'task-blocked' }),
        { actionable: false, category: 'network-error', message: 'Network failed' }
      );
      expect(decision.status).toBe('blocked');
      expect(decision.metadataUpdates.failureCount).toBe(MAX_TASK_RETRIES);
      expect(decision.metadataUpdates.blockedReason).toContain('Max retries exceeded');
      expect(decision.metadataUpdates.blockedCategory).toBe('network-error');
      expect(decision.investigationAnalysis.message).toContain(`failed ${MAX_TASK_RETRIES} times`);
      expect(decision.investigationAnalysis.suggestedFix).toContain('The latest failure was classified as network-error.');
    });

    it('blocks on the total-spawn ceiling even when the retry count is low (the gap the inline copy missed)', () => {
      const decision = resolveFailedTaskDecision(
        task({ failureCount: 0, totalSpawnCount: MAX_TOTAL_SPAWNS }),
        { actionable: false, category: 'server-error', message: 'Server error' }
      );
      expect(decision.status).toBe('blocked');
      expect(decision.metadataUpdates.failureCount).toBe(1);
      expect(decision.investigationAnalysis).not.toBeNull();
    });

    it('propagates compaction hints into the retry metadata (also missed by the inline copy)', () => {
      const compaction = { needed: true, reason: 'context-limit' };
      const decision = resolveFailedTaskDecision(task(), { actionable: false, category: 'context-length', message: 'too big', compaction });
      expect(decision.status).toBe('in_progress');
      expect(decision.metadataUpdates.compaction).toEqual(compaction);
    });
  });

  describe('missing errorAnalysis', () => {
    it('treats null as a non-actionable unknown error', () => {
      const decision = resolveFailedTaskDecision(task(), null);
      expect(decision.status).toBe('in_progress');
      expect(decision.metadataUpdates.failureCount).toBe(1);
      expect(decision.metadataUpdates.lastErrorCategory).toBe('unknown');
    });

    it('still blocks after max retries with null errorAnalysis', () => {
      const decision = resolveFailedTaskDecision(task({ failureCount: MAX_TASK_RETRIES - 1 }), null);
      expect(decision.status).toBe('blocked');
      expect(decision.metadataUpdates.failureCount).toBe(MAX_TASK_RETRIES);
    });
  });

  // Acceptance criterion (#3373): a dequeue that runs during the cleanup window
  // must not claim the retry. Every dequeue tier selects candidates through these
  // two taskParser helpers (`grouped.pending` for user tasks, `autoApproved` for
  // system tasks), so asserting against the REAL helpers — rather than restating
  // "status !== pending" — is what proves no tier can see the held task.
  describe('a held retry is not a dequeue candidate', () => {
    const applyDecision = (base, decision) => ({ ...base, status: decision.status, metadata: { ...base.metadata, ...decision.metadataUpdates } });

    it('is excluded from the pending, auto-approved, and approval queues', () => {
      const base = { id: 'task-1', description: 'do a thing', priority: 'HIGH', priorityValue: 3, autoApproved: true, approvalRequired: false, metadata: {} };
      const held = applyDecision(base, resolveFailedTaskDecision(base, { actionable: false, category: 'rate-limit', message: 'Rate limited' }, { agentId: 'agent-x', now: HOLD_NOW }));

      expect(groupTasksByStatus([held]).pending).toEqual([]);
      expect(groupTasksByStatus([held]).in_progress).toEqual([held]);
      expect(getAutoApprovedTasks([held])).toEqual([]);
      expect(getAwaitingApprovalTasks([{ ...held, approvalRequired: true, autoApproved: false }])).toEqual([]);
    });

    // ...and a blocked task gets no hold at all, so nothing has to release it.
    it('a blocked task carries no hold marker', () => {
      const decision = resolveFailedTaskDecision({ id: 'task-1', metadata: { failureCount: MAX_TASK_RETRIES - 1 } }, { actionable: false, category: 'network-error', message: 'Network failed' }, { agentId: 'agent-x', now: HOLD_NOW });
      expect(decision.status).toBe('blocked');
      expect(decision.metadataUpdates.retryPendingCleanup).toBeUndefined();
      expect(decision.metadataUpdates.retryPendingSince).toBeUndefined();
    });
  });
});

describe('resolveFailedTaskUpdate private assessments', () => {
  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-1' });
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  it('blocks a failed private assessment without filing an investigation', async () => {
    const task = { id: 'task-1', description: 'assess the sample app', metadata: { analysisType: 'private-security-assessment' } };

    const update = await resolveFailedTaskUpdate(task, { category: 'model-not-found', message: 'Model not found', actionable: true }, 'agent-1');

    expect(update).toMatchObject({ status: 'blocked', metadata: { blockedCategory: 'private-security-assessment-failed' } });
    expect(addTask).not.toHaveBeenCalled();
  });
});

describe('resolveTypeFailureSignal (#2616)', () => {
  it('a user-terminated run is skipped (never touches the ledger)', () => {
    expect(resolveTypeFailureSignal({ success: false, terminatedByUser: true }))
      .toEqual({ record: 'skip', category: null });
    // ...even when the exit code says success.
    expect(resolveTypeFailureSignal({ success: true, terminatedByUser: true }).record).toBe('skip');
  });

  it('a clean exit with no hook is a success signal', () => {
    expect(resolveTypeFailureSignal({ success: true })).toEqual({ record: 'success', category: null });
  });

  it('a failed exit with no hook is a failure signal carrying the error category', () => {
    expect(resolveTypeFailureSignal({ success: false, errorCategory: 'rate-limit' }))
      .toEqual({ record: 'failure', category: 'rate-limit' });
    // No category → 'unknown'.
    expect(resolveTypeFailureSignal({ success: false }).category).toBe('unknown');
  });

  it('an exit-0 run whose hook reports unparseable-response counts as a failure', () => {
    const signal = resolveTypeFailureSignal({
      success: true,
      hookResult: { ran: true, outcome: { action: 'no-op', reason: 'unparseable-response' } }
    });
    expect(signal).toEqual({ record: 'failure', category: 'unparseable-response' });
  });

  it('a thrown hook counts as a failure (hook-error) even on a clean exit', () => {
    const signal = resolveTypeFailureSignal({ success: true, hookResult: { ran: true, threw: true } });
    expect(signal).toEqual({ record: 'failure', category: 'hook-error' });
  });

  it('a run that already failed keeps its real error category (hook throw does not relabel it)', () => {
    const signal = resolveTypeFailureSignal({
      success: false,
      errorCategory: 'rate-limit',
      hookResult: { ran: true, threw: true }
    });
    expect(signal).toEqual({ record: 'failure', category: 'rate-limit' });
  });

  it('benign hook reasons (no-proposal/duplicate) leave the exit-code verdict intact', () => {
    for (const reason of ['no-proposal', 'duplicate', 'scope-suppressed', null]) {
      expect(resolveTypeFailureSignal({ success: true, hookResult: { ran: true, outcome: { reason } } }).record)
        .toBe('success');
    }
    // A hook that didn't run at all (no-op path) also defers to the exit code.
    expect(resolveTypeFailureSignal({ success: true, hookResult: { ran: false } }).record).toBe('success');
  });
});

// The actual "create an investigation task or skip it" decision lives in
// maybeCreateInvestigationTask (the sole owner of the API_ACCESS gate). Assert
// the real branch by spying on the store write it ultimately performs.
describe('maybeCreateInvestigationTask', () => {
  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-1' });
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  const task = { id: 'task-1', description: 'do the thing', metadata: {} };

  it('skips investigation for API-access categories (auth/forbidden/usage-limit)', async () => {
    for (const category of ['auth-error', 'forbidden', 'usage-limit']) {
      addTask.mockClear();
      await maybeCreateInvestigationTask('agent-1', task, { category, message: `${category} error` });
      expect(addTask).not.toHaveBeenCalled();
    }
  });

  it('creates an investigation task for a non-API-access category', async () => {
    await maybeCreateInvestigationTask('agent-1', task, { category: 'model-not-found', message: 'Model not found' });
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  it('does not turn a failed repository cleanup recovery into a new investigation', async () => {
    await maybeCreateInvestigationTask('agent-1', { id: 'cleanup-review', metadata: {
      recoveryOrigin: { subsystem: 'repository-cleanup', parentAgentId: 'original' },
    } }, { category: 'unknown', message: 'synthetic recoverable failure', actionable: true });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('never spawns an investigation for a failed investigation task (meta-cascade guard)', async () => {
    await maybeCreateInvestigationTask('agent-1', { id: 'inv-1', description: '[Auto] Investigate agent failure: x', metadata: { isInvestigation: true } }, { category: 'unknown', message: 'boom' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('honors the string-true marker from the markdown metadata round-trip', async () => {
    await maybeCreateInvestigationTask('agent-1', { id: 'inv-2', description: 'x', metadata: { isInvestigation: 'true' } }, { category: 'unknown', message: 'boom' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('recognizes pre-#2615 investigation tasks by their legacy headline (no metadata marker)', async () => {
    await maybeCreateInvestigationTask('agent-1', {
      id: 'inv-legacy',
      description: '[Auto] Investigate agent failure: some old failure message\n\n## What happened\n...',
      metadata: {}
    }, { category: 'unknown', message: 'boom' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it('does not mistake an ordinary task mentioning investigations for an investigation', async () => {
    await maybeCreateInvestigationTask('agent-1', {
      id: 'task-ordinary',
      description: 'Improve the [Auto] Investigate agent failure flow',
      metadata: {}
    }, { category: 'unknown', message: 'boom' });
    expect(addTask).toHaveBeenCalledTimes(1);
  });
});

// `buildInvestigationFingerprint` itself is covered in
// `lib/investigationTasks.test.js` alongside the rest of the pure leaf.

describe('createInvestigationTask guards (#2615)', () => {
  const failedTask = { id: 'task-1', description: 'do the thing', taskType: 'user', metadata: {} };
  const analysis = { category: 'startup-failure', message: 'Agent exited during startup' };

  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-1' });
    updateTask.mockReset();
    updateTask.mockResolvedValue({});
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  it('stamps the fingerprint, isInvestigation marker, and affectedTasks onto the created task', async () => {
    await createInvestigationTask('agent-1', failedTask, analysis);
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      priority: 'HIGH',
      approvalRequired: false, // isolated failure — runs unattended (#3714)
      useWorktree: true,
      openPR: true,
      prCompletion: 'merge-on-green',
      isInvestigation: true,
      investigationFingerprint: 'startup-failure:user:none',
      affectedTasks: ['task-1']
    }), 'internal');
    expect(addTask.mock.calls[0][0].approvalReason).toBeFalsy();
  });

  it('unions a later same-fingerprint failure into the surviving investigation\'s affectedTasks and body', async () => {
    const existing = {
      id: 'inv-open', status: 'pending', description: '[Auto] Investigate agent failure [startup-failure:user:none]: x\n\nbody',
      metadata: { investigationFingerprint: 'startup-failure:user:none', affectedTasks: ['task-1'] }
    };
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [existing] } });
    await createInvestigationTask('agent-2', { ...failedTask, id: 'task-2' }, analysis);
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('inv-open', {
      description: `${existing.description}\n- Also blocks task \`task-2\` (same cause; agent \`agent-2\`).`,
      metadata: { affectedTasks: ['task-1', 'task-2'] }
    }, 'internal');
  });

  it('adds a trust-prompt failure from another app to the investigation that is waiting for a restart', async () => {
    const { reason, error } = describeTrustGateFailure({ trustChoiceReady: false }, 'example');
    const failed = { id: 'task-2', description: 'audit', taskType: 'internal',
      metadata: { analysisType: 'code-simplification', app: 'app-b', failureCount: MAX_TASK_RETRIES - 1 } };
    const errorAnalysis = analyzeAgentFailure('Do you trust the contents of this directory?\n', failed, 'example-model', {
      completionReason: reason, completionError: error, providerId: 'example-tui',
    });
    const { investigationAnalysis } = resolveFailedTaskDecision(failed, errorAnalysis);
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [{
      id: 'inv-waiting', status: 'blocked', description: 'body',
      metadata: { blockedCategory: 'runtime-verification', affectedTasks: ['task-1'],
        investigationFingerprint: `startup-failure:${reason}:example-tui` },
    }] } });
    await maybeCreateInvestigationTask('agent-2', failed, investigationAnalysis);
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('inv-waiting',
      expect.objectContaining({ metadata: { affectedTasks: ['task-1', 'task-2'] } }), 'internal');
  });

  it('does not re-write affectedTasks when the failed task is already recorded', async () => {
    const existing = {
      id: 'inv-open', status: 'pending',
      metadata: { investigationFingerprint: 'startup-failure:user:none', affectedTasks: ['task-1'] }
    };
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [existing] } });
    await createInvestigationTask('agent-2', failedTask, analysis); // task-1 again
    expect(updateTask).not.toHaveBeenCalled();
  });

  it.each(['pending', 'in_progress', 'challenged', 'blocked'])(
    'skips creation while a same-fingerprint investigation is %s',
    async (status) => {
      const existing = { id: 'inv-open', status, metadata: { investigationFingerprint: 'startup-failure:user:none' } };
      getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [existing] } });
      const result = await createInvestigationTask('agent-1', failedTask, analysis);
      expect(addTask).not.toHaveBeenCalled();
      expect(result).toBe(existing);
    }
  );

  it('creates a fresh task once the prior investigation reached a terminal status', async () => {
    const done = { id: 'inv-done', status: 'completed', metadata: { investigationFingerprint: 'startup-failure:user:none' } };
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [done] } });
    await createInvestigationTask('agent-1', failedTask, analysis);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  it('does not dedupe against an open investigation with a DIFFERENT fingerprint', async () => {
    const other = { id: 'inv-other', status: 'pending', metadata: { investigationFingerprint: 'network-error:user:none' } };
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [other] } });
    await createInvestigationTask('agent-1', failedTask, analysis);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  it('caps creations per rolling hour across all fingerprints', async () => {
    for (let i = 0; i < INVESTIGATION_CIRCUIT_MAX_CREATIONS; i++) {
      await createInvestigationTask(`agent-${i}`, { ...failedTask, id: `task-${i}` }, { category: `cat-${i}`, message: 'x' });
    }
    expect(addTask).toHaveBeenCalledTimes(INVESTIGATION_CIRCUIT_MAX_CREATIONS);

    const suppressed = await createInvestigationTask('agent-over', failedTask, analysis);
    expect(suppressed).toBeNull();
    expect(addTask).toHaveBeenCalledTimes(INVESTIGATION_CIRCUIT_MAX_CREATIONS);
  });

  it('re-closes the circuit once creations age out of the rolling window', async () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < INVESTIGATION_CIRCUIT_MAX_CREATIONS; i++) {
        await createInvestigationTask(`agent-${i}`, { ...failedTask, id: `task-${i}` }, { category: `cat-${i}`, message: 'x' });
      }
      expect(await createInvestigationTask('agent-over', failedTask, analysis)).toBeNull();

      vi.advanceTimersByTime(INVESTIGATION_CIRCUIT_WINDOW_MS + 1);
      await createInvestigationTask('agent-later', failedTask, analysis);
      expect(addTask).toHaveBeenCalledTimes(INVESTIGATION_CIRCUIT_MAX_CREATIONS + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count an addTask description-level duplicate against the circuit', async () => {
    addTask.mockResolvedValue({ id: 'inv-existing', duplicate: true });
    for (let i = 0; i < INVESTIGATION_CIRCUIT_MAX_CREATIONS + 1; i++) {
      await createInvestigationTask(`agent-${i}`, { ...failedTask, id: `task-${i}` }, { category: `cat-${i}`, message: 'x' });
    }
    // Every call reached addTask — none were suppressed by the circuit, because
    // duplicate returns never consumed creation budget.
    expect(addTask).toHaveBeenCalledTimes(INVESTIGATION_CIRCUIT_MAX_CREATIONS + 1);
  });

  it('embeds the fingerprint in the headline so first-line dedup tracks fingerprint identity exactly', async () => {
    await createInvestigationTask('agent-1', { ...failedTask, metadata: { app: 'ExampleApp' } }, analysis);
    expect(addTask.mock.calls[0][0].description.split('\n')[0])
      .toBe('[Auto] Investigate agent failure [startup-failure:user:ExampleApp]: Agent exited during startup');
    // Different kind, same message → different first line, so addTask's
    // description dedup can never falsely collapse two distinct causes.
    addTask.mockClear();
    mockEmptyStore();
    await createInvestigationTask('agent-2', { ...failedTask, metadata: { analysisType: 'app-improve' } }, analysis);
    expect(addTask.mock.calls[0][0].description.split('\n')[0])
      .toBe('[Auto] Investigate agent failure [startup-failure:app-improve:none]: Agent exited during startup');
  });

  it('serializes concurrent same-fingerprint creates so only one task lands (TOCTOU)', async () => {
    // Stateful store double: created tasks become visible to the NEXT scan,
    // proving the second create's fingerprint scan runs after the first's
    // addTask instead of interleaving ahead of it.
    const store = [];
    getAllTasks.mockReset();
    getAllTasks.mockImplementation(async () => ({ user: { tasks: [] }, cos: { tasks: [...store] } }));
    addTask.mockReset();
    addTask.mockImplementation(async (taskData) => {
      const created = {
        id: `inv-${store.length + 1}`,
        status: 'pending',
        metadata: { investigationFingerprint: taskData.investigationFingerprint, isInvestigation: true }
      };
      store.push(created);
      return created;
    });

    const [first, second] = await Promise.all([
      createInvestigationTask('agent-a', failedTask, analysis),
      createInvestigationTask('agent-b', { ...failedTask, id: 'task-2' }, analysis)
    ]);

    expect(addTask).toHaveBeenCalledTimes(1);
    expect(store).toHaveLength(1);
    expect(first).toBe(store[0]);  // creator gets the created task
    expect(second).toBe(store[0]); // second create deduped to the same task
  });
});

describe('resolveInvestigationApproval (failure-loop policy, #3714)', () => {
  const FP = 'startup-failure:user:none';
  const NOW = Date.parse('2026-08-10T12:00:00.000Z');
  const settled = (offsetMs, overrides = {}) => ({
    id: 'inv-old',
    status: 'completed',
    metadata: {
      investigationFingerprint: FP,
      updatedAt: new Date(NOW - offsetMs).toISOString(),
      ...overrides
    }
  });

  it('auto-approves an isolated failure — the default, so CoS diagnoses itself unattended', () => {
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks: [], now: NOW }))
      .toMatchObject({ approvalRequired: false, loopReason: null, approvalReason: null });
  });

  it('holds for a human when the same cause was already investigated inside the loop window', () => {
    const tasks = [settled(INVESTIGATION_LOOP_WINDOW_MS - 1000)];
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks, now: NOW }))
      .toMatchObject({ approvalRequired: true, loopReason: 'repeat-fingerprint', approvalReason: 'investigation-loop:repeat-fingerprint' });
  });

  it('auto-approves again once the prior investigation ages out of the loop window', () => {
    const tasks = [settled(INVESTIGATION_LOOP_WINDOW_MS + 1000)];
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks, now: NOW }).approvalRequired).toBe(false);
  });

  it('ignores an auto-expired prior — the reaper completed it, nothing was ever attempted', () => {
    const tasks = [settled(1000, { resolution: 'auto-expired' })];
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks, now: NOW }).approvalRequired).toBe(false);
  });

  it('ignores an undated prior completion rather than gating on an unprovable timestamp', () => {
    const tasks = [{ id: 'inv-legacy', status: 'completed', metadata: { investigationFingerprint: FP } }];
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks, now: NOW }).approvalRequired).toBe(false);
  });

  it('ignores a recent completion for a DIFFERENT fingerprint', () => {
    const tasks = [settled(1000, { investigationFingerprint: 'network-error:user:none' })];
    expect(resolveInvestigationApproval({ fingerprint: FP, tasks, now: NOW }).approvalRequired).toBe(false);
  });

  it('holds for a human once the circuit window is at the storm threshold', () => {
    expect(resolveInvestigationApproval({
      fingerprint: FP, tasks: [], recentCreations: INVESTIGATION_STORM_HOLD_THRESHOLD, now: NOW
    })).toMatchObject({ approvalRequired: true, loopReason: 'failure-storm', approvalReason: 'investigation-loop:failure-storm' });
  });

  it('leaves ordinary traffic below the storm threshold unattended', () => {
    expect(resolveInvestigationApproval({
      fingerprint: FP, tasks: [], recentCreations: INVESTIGATION_STORM_HOLD_THRESHOLD - 1, now: NOW
    }).approvalRequired).toBe(false);
  });

  it('keeps the storm threshold below the circuit cap so the held slot is reachable', () => {
    // At the cap no task is filed at all, so a threshold >= cap would mean the
    // failure-storm hold could never actually happen.
    expect(INVESTIGATION_STORM_HOLD_THRESHOLD).toBeGreaterThan(0);
    expect(INVESTIGATION_STORM_HOLD_THRESHOLD).toBeLessThan(INVESTIGATION_CIRCUIT_MAX_CREATIONS);
  });

  it('prefers the repeat-fingerprint reason over failure-storm when both fire', () => {
    const tasks = [settled(1000)];
    expect(resolveInvestigationApproval({
      fingerprint: FP, tasks, recentCreations: INVESTIGATION_STORM_HOLD_THRESHOLD, now: NOW
    }).loopReason).toBe('repeat-fingerprint');
  });
});

describe('createInvestigationTask approval wiring (#3714)', () => {
  const failedTask = { id: 'task-1', description: 'do the thing', taskType: 'user', metadata: {} };
  const analysis = { category: 'startup-failure', message: 'Agent exited during startup' };

  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-1' });
    updateTask.mockReset();
    updateTask.mockResolvedValue({});
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  it('creates local supervised diagnosis without refunding exhausted original work', async () => {
    await createInvestigationTask('agent-original', { ...failedTask, taskType: 'internal' },
      { ...analysis, blockedSystemRecovery: true });
    expect(addTask.mock.calls[0][0]).toMatchObject({ targetInstanceId: 'fixture-local',
      metadata: { preserveOriginalBudget: true, blockedSystemRecovery: true }, approvalRequired: false });
    const body = addTask.mock.calls[0][0].description;
    expect(body).toContain('Resolve the affected work');
    expect(body).toContain('regression tests');
    expect(body).toContain('PR review, CI and merge delivery');
    expect(body).toContain('reuse an active fix');
    expect(body).toContain('without inventing a code defect');
    expect(body).toContain('original work, approvals and retry/spawn budgets');
  });

  it.each(['disabled', 'unreadable'])('requires approval for system recovery when the setting is %s', async mode => {
    if (mode === 'disabled') getConfig.mockResolvedValueOnce({ autoApproveInvestigations: false });
    else getConfig.mockRejectedValueOnce(new Error('configuration unavailable'));
    await createInvestigationTask('agent-original', { ...failedTask, taskType: 'internal' },
      { ...analysis, blockedSystemRecovery: true });
    expect(addTask.mock.calls[0][0]).toMatchObject({ approvalRequired: true,
      approvalReason: 'system-investigation-approval-required', targetInstanceId: 'fixture-local',
      metadata: { preserveOriginalBudget: true, blockedSystemRecovery: true } });
    expect(addTask.mock.calls[0][0].description).toContain('Approve this scoped investigation');
    expect(addTask.mock.calls[0][0].description).not.toContain('undefined');
  });

  it('defers repeated system diagnosis instead of creating another blocked approval card', async () => {
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [{ id: 'prior', status: 'completed', metadata: {
      investigationFingerprint: 'startup-failure:internal:none', updatedAt: new Date().toISOString() } }] } });
    expect(await createInvestigationTask('agent-original', { ...failedTask, taskType: 'internal' },
      { ...analysis, blockedSystemRecovery: true })).toBeNull();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('runs unattended up to the storm threshold, then holds and records the loop reason', async () => {
    // Distinct categories so each call mints its own fingerprint and reaches
    // the circuit rather than deduping into the previous investigation.
    for (let i = 0; i < INVESTIGATION_STORM_HOLD_THRESHOLD; i++) {
      await createInvestigationTask(`agent-${i}`, { ...failedTask, id: `task-${i}` }, { category: `cat-${i}`, message: 'x' });
      expect(addTask.mock.calls[i][0].approvalRequired).toBe(false);
    }

    await createInvestigationTask('agent-storm', { ...failedTask, id: 'task-storm' }, { category: 'network-error', message: 'x' });
    const held = addTask.mock.calls[INVESTIGATION_STORM_HOLD_THRESHOLD][0];
    expect(held.approvalRequired).toBe(true);
    expect(held.approvalReason).toBe('investigation-loop:failure-storm');
    expect(held.description).toContain('## What to approve');
    expect(held.description).toContain('## Why this is held for you');
    expect(held.description).toContain('cascading');
  });

  it('holds a repeat of a cause investigated within the loop window', async () => {
    const done = {
      id: 'inv-done',
      status: 'completed',
      metadata: {
        investigationFingerprint: 'startup-failure:user:none',
        updatedAt: new Date(Date.now() - 60_000).toISOString()
      }
    };
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [done] } });

    await createInvestigationTask('agent-1', failedTask, analysis);
    const created = addTask.mock.calls[0][0];
    expect(created.approvalRequired).toBe(true);
    expect(created.approvalReason).toBe('investigation-loop:repeat-fingerprint');
    expect(created.description).toContain('## Why this is held for you');
    // The held body asks the USER to approve; the unattended one never does.
    expect(created.description).toContain('Approving and applying the fix');
  });

  it('marks an auto-approved investigation as unattended in its own body', async () => {
    await createInvestigationTask('agent-1', failedTask, analysis);
    const body = addTask.mock.calls[0][0].description;
    expect(body).toContain('No approval needed');
    expect(body).not.toContain('Approving and applying the fix');
  });
});

describe('redactFailureSnippet', () => {
  it('strips OS usernames, emails, IPs, hostnames, and secrets, collapsing to one line', () => {
    const raw = [
      'error at /Users/alice/github.com/app/index.js:42',
      'and windows path C:\\Users\\bob\\app\\index.js',
      'contact ops@example.com or reach host node-alpha.tailnet.ts.net',
      'also short-host printer.local timed out',
      'connect ECONNREFUSED 192.0.2.10:5555',
      'Authorization: Bearer abcdef0123456789abcdef',
    ].join('\n');
    const out = redactFailureSnippet(raw);
    expect(out).not.toContain('alice');
    expect(out).not.toContain('ops@example.com');
    // Assert the leading node-name label is gone, not just the full hostname —
    // a single-label regex would leave `node-alpha.<host>` behind.
    expect(out).not.toContain('node-alpha');
    expect(out).not.toContain('printer'); // multi-label + short .local host label stripped
    expect(out).not.toContain('bob'); // windows username stripped
    expect(out).not.toContain('192.0.2.10');
    expect(out).not.toContain('abcdef0123456789abcdef');
    expect(out).toContain('/Users/<user>/github.com/app/index.js');
    expect(out).toContain('<email>');
    expect(out).toContain('<host>');
    expect(out).toContain('<ip>');
    expect(out).not.toContain('\n'); // collapsed to a single line
  });

  it('returns an empty string for non-string / blank input', () => {
    expect(redactFailureSnippet(null)).toBe('');
    expect(redactFailureSnippet('   ')).toBe('');
  });

  it('caps overly long snippets with an ellipsis', () => {
    const out = redactFailureSnippet('x'.repeat(500));
    expect(out.length).toBeLessThanOrEqual(241);
    expect(out.endsWith('…')).toBe(true);
  });

  it('reaches codes this file never redacted before #7474 (phone, MAC, GPS)', () => {
    // agentErrorAnalysis's own SNIPPET_REDACTIONS table (pre-#7474) had no
    // phone, MAC, or GPS entries, so a bare MAC address or lat/long pair
    // reached the investigation body verbatim. redactFailureSnippet now
    // reads lib/piiRedactionPatterns.js's full table via redactPii, so a
    // later addition there reaches this consumer automatically — this pins
    // that it does today, for the codes this file gained by converging.
    const newlyCoveredCodes = ['mac-address', 'phone-number', 'gps-coordinate'];
    for (const code of newlyCoveredCodes) {
      expect(PII_PATTERNS.some((entry) => entry.code === code), `table still declares ${code}`).toBe(true);
    }
    expect(redactFailureSnippet('nic de:ad:be:ef:00:11 reset')).not.toContain('de:ad:be:ef:00:11');
    expect(redactFailureSnippet('call +1 555 010 4477')).not.toContain('555 010 4477');
    expect(redactFailureSnippet('recorded latitude: 37.4219')).not.toContain('37.4219');
  });
});

describe('analyzeAgentFailure — snippet & escalation enrichment', () => {
  it('captures the matched failure line as a snippet and category-specific escalation prose', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 404 - model: claude-4-ultra not found'), { id: 't' }, 'claude-4-ultra');
    expect(analysis.snippet).toContain('claude-4-ultra');
    expect(analysis.escalation).toMatch(/approve the retry/i);
  });

  it('leaves escalation null for categories without custom prose', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 429 Too Many Requests, please slow down'), { id: 't' }, 'x');
    expect(analysis.escalation).toBeNull();
  });
});

// A TUI transcript is a SCREEN, not a log: ANSI cursor-addressing repaints mean a
// multi-hundred-KB PTY spool can carry almost no newlines. Regression cover for the
// incident where that collapsed the "last 200 lines" window onto a whole 17-minute
// session — a `grep max_tokens` the agent itself ran classified an idle-reaper kill
// as `context-length` (actionable → task blocked + investigation filed), and the
// "matched line" snippet persisted 816KB of escape codes into metadata.json.
describe('analyzeAgentFailure — PTY transcript windowing', () => {
  // Cursor-addressed repaint: no newline anywhere, escapes between every token.
  const repaint = (text) => `\x1B[H\x1B[2J\x1B[38;2;215;119;87m${text}\x1B[39m\x1B[24;1H`;

  it('bounds the analysis window by characters so a newline-free transcript cannot match its own head', () => {
    const stale = repaint('Bash(grep -rn "budget\\|maxTokens\\|max_tokens\\|cost" server/services/)');
    const filler = repaint('Synthesizing… ').repeat(3000); // ≫ FAILURE_WINDOW_MAX_CHARS of escapes+text
    const analysis = analyzeAgentFailure(stale + filler, { id: 't' }, 'x');
    expect(analysis.category).not.toBe('context-length');
  });

  it('gives the classifier the end of the window the rules read: escapes stripped, bounded, and without the supplied prompt', () => {
    const prompt = 'Synthetic supplied prompt about max_tokens budgets';
    const transcript = `${repaint(prompt)}\n${'Earlier step finished.\n'.repeat(500)}${repaint('The run stopped waiting for a decision.')}`;
    const options = { promptProvenance: { submitted: false, suppliedPrompt: prompt } };
    const tail = failureAnalysisTail(transcript, options, 300);
    expect(tail.length).toBeLessThanOrEqual(300);
    expect(tail.endsWith('The run stopped waiting for a decision.')).toBe(true);
    expect(tail).not.toContain('\x1B');
    // The whole window, to show the prompt echo is gone from what a scorer could read.
    const window = failureAnalysisTail(transcript, options);
    expect(window).toContain('Earlier step finished.');
    expect(window).not.toContain('max_tokens');
    expect(failureAnalysisTail('', undefined, 300)).toBe('');
  });

  it('caps the captured snippet instead of persisting the whole newline-free buffer', () => {
    // Match sits deep inside a single newline-free line — the snippet must be a
    // bounded window around it, not the line (i.e. the whole transcript).
    const analysis = analyzeAgentFailure(
      repaint(`${'noise '.repeat(1000)}API Error: 401 Unauthorized${' trailing'.repeat(1000)}`),
      { id: 't' }, 'x'
    );
    expect(analysis.category).toBe('auth-error');
    expect(analysis.snippet.length).toBeLessThanOrEqual(SNIPPET_RAW_MAX_CHARS);
    expect(analysis.snippet).toContain('API Error: 401');
  });

  it('strips escape sequences out of the snippet', () => {
    const analysis = analyzeAgentFailure(withLead(repaint('API Error: 401 Unauthorized')), { id: 't' }, 'x');
    expect(analysis.snippet).not.toMatch(/\x1B/);
  });

  it('treats an all-escape transcript as a startup failure rather than scanning garbage', () => {
    const analysis = analyzeAgentFailure('\x1B[H\x1B[2J\x1B[?25l\x1B[24;1H'.repeat(200), { id: 't' }, 'x');
    expect(analysis.category).toBe('startup-failure');
    expect(analysis.origin).toBe('runner');
  });
});

describe('analyzeAgentFailure — runner completion reason (COMPLETION_REASON_ANALYSES)', () => {
  it('retains a runner-observed permission loop rather than spending retries or switching providers', () => {
    const task = { id: 'sys-permission-example', metadata: { failureCount: 1, totalSpawnCount: 2 } };
    const result = analyzeAgentFailure('Permission dialog was automatically declined.', task, 'example-model', { completionReason: 'permission-prompt-loop' });
    expect(result).toMatchObject({ category: 'permission-denied', permanent: true, requiresFallback: false, origin: 'runner' });
    const decision = resolveFailedTaskDecision(task, result, { agentId: 'agent-example' });
    expect(decision).toMatchObject({ status: 'blocked', investigationAnalysis: null, metadataUpdates: {
      blockedCategory: 'task-approval', failureCount: 2, deliveryDecisionAgentId: 'agent-example',
      taskOutcome: { status: 'blocked', recovery: { mode: 'approval' } },
    } });
  });
  // The transcript the real incident produced: a keyword the AGENT typed, with the
  // run actually ended by the idle reaper.
  const noisyTranscript = withLead('Bash(grep -rn "maxTokens\\|max_tokens\\|cost" server/services/)');

  it('prefers the runner verdict over a loose output-scan match', () => {
    const analysis = analyzeAgentFailure(noisyTranscript, { id: 't' }, 'x', {
      completionReason: 'idle-no-changes',
      completionError: 'TUI agent idled out with zero uncommitted file changes',
    });
    expect(analysis.category).toBe('no-changes');
    expect(analysis.actionable).toBe(false);
    expect(analysis.origin).toBe('runner');
    expect(analysis.completionReason).toBe('idle-no-changes');
    // The runner's own prose is the snippet — never the escape-laden transcript.
    expect(analysis.snippet).toContain('idled out');
  });

  // A programmatic-I/O run (issue-watcher) is told NOT to touch the repo,
  // so "no file changes" was the wrong diagnosis and the wrong advice. Same
  // `no-changes` category so the downstream taxonomies keep classifying it, but
  // the prose has to name the payload that never landed.
  it('explains a programmatic-I/O idle-out as a missing payload, not a clean tree', () => {
    const analysis = analyzeAgentFailure(noisyTranscript, { id: 't' }, 'x', {
      completionReason: 'idle-no-deliverable',
      completionError: 'TUI agent idled out without writing its .agent-done payload',
    });
    expect(analysis.category).toBe('no-changes');
    expect(analysis.origin).toBe('runner');
    expect(analysis.completionReason).toBe('idle-no-deliverable');
    expect(analysis.message).toBe(COMPLETION_REASON_ANALYSES['idle-no-deliverable'].message);
    expect(analysis.suggestedFix).toContain('.agent-done');
  });

  it('still yields to a STRUCTURED provider signal in the transcript', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 429 Too Many Requests — backing off'), { id: 't' }, 'x', {
      completionReason: 'idle-no-changes',
    });
    expect(analysis.category).toBe('rate-limit');
    expect(analysis.origin).toBe('provider');
  });

  it('keeps scanning past a loose match so a later structured one still wins', () => {
    // `context-length` (output-scan) matches earlier in the text than the
    // structured 401; discarding the loose match must not abort the sweep.
    const output = [
      'Initializing agent session and preparing the working directory.',
      'Checked the max_tokens budget helper in server/lib/',
      'API Error: 401 Unauthorized',
    ].join('\n');
    const analysis = analyzeAgentFailure(output, { id: 't' }, 'x', { completionReason: 'idle-no-changes' });
    expect(analysis.category).toBe('auth-error');
    expect(analysis.origin).toBe('provider');
  });

  it('applies the runner verdict when nothing in the transcript matches at all', () => {
    const analysis = analyzeAgentFailure(withLead('Reviewed the reference commits and recorded proposals.'), { id: 't' }, 'x', {
      completionReason: 'max-runtime-timeout',
      completionError: 'TUI agent exceeded max runtime',
    });
    expect(analysis.category).toBe('timeout');
    expect(analysis.completionReason).toBe('max-runtime-timeout');
  });

  it('applies the runner verdict when the transcript is empty', () => {
    const analysis = analyzeAgentFailure('', { id: 't' }, 'x', { completionReason: 'idle-no-activity' });
    expect(analysis.category).toBe('startup-failure');
    expect(analysis.completionReason).toBe('idle-no-activity');
  });

  it('ignores an unrecognized reason and classifies from the output as before', () => {
    const analysis = analyzeAgentFailure(withLead('API Error: 429 Too Many Requests'), { id: 't' }, 'x', {
      completionReason: 'agent-signaled-done',
    });
    expect(analysis.category).toBe('rate-limit');
  });

  // Verbatim-shaped tail of the real incident: a `/do:plan-task` run parked on the
  // skill's scope question until the idle reaper killed it. The transcript is
  // repaint-mangled (the TUI spools a SCREEN, not a log), which is why the marker
  // set only leans on fragments that survive a repaint.
  const parkedOnSelector = [
    'Initializing agent session and preparing the working directory.',
    'Found the real gap. Let me confirm the reuse surface.',
    '☐ Scope The drum-kit Web Audio play-along already exists in play mode. Which gap should I file?',
    '❯1.Audible preview in edit + import (Recommended)  2. Edit-mode preview only',
    'Enter to select · ↑/↓ to navigate · Esc to ancel',
  ].join('\n');

  it('names the unanswered prompt as the cause of an idle-no-changes run', () => {
    const analysis = analyzeAgentFailure(parkedOnSelector, { id: 't' }, 'x', {
      completionReason: 'idle-no-changes',
      completionError: 'TUI agent idled out with zero uncommitted file changes',
    });
    expect(analysis.message).toMatch(/interactive prompt/i);
    expect(analysis.suggestedFix).toMatch(/non-interactive/i);
    // Category is deliberately unchanged so the auto-fix tier keeps classifying
    // it identically.
    expect(analysis.category).toBe(COMPLETION_REASON_ANALYSES['idle-no-changes'].category);
    expect(analysis.completionReason).toBe('idle-no-changes');
    expect(analysis.origin).toBe('runner');
  });

  it('preserves the original category when refining an idle-no-activity stall', () => {
    const analysis = analyzeAgentFailure(parkedOnSelector, { id: 't' }, 'x', {
      completionReason: 'idle-no-activity',
    });
    expect(analysis.category).toBe('startup-failure');
    expect(analysis.message).toMatch(/interactive prompt/i);
  });

  // A programmatic-I/O run parked on a selector never got far enough to write
  // its payload, so the prompt IS the proximate cause and outranks "no payload".
  it('names the unanswered prompt as the cause of an idle-no-deliverable run too', () => {
    const analysis = analyzeAgentFailure(parkedOnSelector, { id: 't' }, 'x', {
      completionReason: 'idle-no-deliverable',
    });
    expect(analysis.message).toMatch(/interactive prompt/i);
    expect(analysis.category).toBe(COMPLETION_REASON_ANALYSES['idle-no-deliverable'].category);
  });

  it('leaves a plain idle-out alone when no prompt is on screen', () => {
    const analysis = analyzeAgentFailure(withLead('Ran 4 shell commands and read 2 files.'), { id: 't' }, 'x', {
      completionReason: 'idle-no-changes',
    });
    expect(analysis.message).toBe(COMPLETION_REASON_ANALYSES['idle-no-changes'].message);
  });

  it('does not re-word a non-idle reason that happens to show a prompt', () => {
    const analysis = analyzeAgentFailure(parkedOnSelector, { id: 't' }, 'x', {
      completionReason: 'max-runtime-timeout',
    });
    expect(analysis.message).toBe(COMPLETION_REASON_ANALYSES['max-runtime-timeout'].message);
  });

  it('ignores a prompt the agent got PAST — only the tail counts as parked', () => {
    const answeredEarly = [
      'Enter to select · ↑/↓ to navigate',
      // Enough subsequent work to push the selector out of the tail window.
      ...Array.from({ length: 60 }, (_, i) => `Edited server/services/file${i}.js and ran the suite.`),
    ].join('\n');
    expect(answeredEarly.length).toBeGreaterThan(AWAITING_INPUT_TAIL_CHARS);
    expect(endsAwaitingUserInput(answeredEarly)).toBe(false);
  });

  // #3632: the runner refused the spawn, so there is no transcript at all — the
  // rejection prose is the entire diagnosis, and it must reach the analysis.
  it('classifies a runner-rejected spawn from its reason alone, carrying the rejection prose', () => {
    const rejection = 'Command not allowed: grok. Permitted commands: claude, codex';
    const analysis = analyzeAgentFailure('', { id: 't' }, 'x', {
      completionReason: 'spawn-rejected',
      completionError: rejection,
    });
    expect(analysis.category).toBe('spawn-error');
    expect(analysis.origin).toBe('runner');
    expect(analysis.completionReason).toBe('spawn-rejected');
    expect(analysis.snippet).toContain('Command not allowed: grok');
  });

  // The distinction from its `spawn-error` sibling is the whole point: an
  // actionable verdict BLOCKS the task for a human, and a runner that was briefly
  // unreachable does not warrant that. Non-actionable ⇒ resolveFailedTaskDecision
  // budgets an ordinary retry (held for its resume pointer, then released).
  it('leaves a runner-rejected spawn retryable rather than blocking the task', () => {
    expect(COMPLETION_REASON_ANALYSES['spawn-rejected'].actionable).toBe(false);
    expect(COMPLETION_REASON_ANALYSES['spawn-error'].actionable).toBe(true);

    const analysis = analyzeAgentFailure('', { id: 't' }, 'x', {
      completionReason: 'spawn-rejected',
      completionError: 'runner unreachable',
    });
    const decision = resolveFailedTaskDecision({ id: 't', metadata: {} }, analysis, { agentId: 'agent-1' });
    expect(decision.status).toBe('in_progress');
    expect(decision.metadataUpdates.blockedReason).toBeUndefined();
  });

  it('maps every reason to a category ERROR_PATTERNS already produces (no orphan taxonomy tokens)', () => {
    const known = new Set([...ERROR_PATTERNS.map(p => p.category), 'startup-failure']);
    for (const [reason, def] of Object.entries(COMPLETION_REASON_ANALYSES)) {
      expect(known.has(def.category), `${reason} → ${def.category}`).toBe(true);
    }
  });
});

// agent-f71b794e (2026-08-14): claude v2.1.233 put its auto-mode offer up before
// the paste landed, so the run submitted nothing. With no COMPLETION_REASON entry
// for `paste-not-rendered` the analyzer fell through to the regex sweep and matched
// the idle composer's placeholder hint — filing a never-started run as `lint-error`
// / "Linting failed", which is what the follow-up investigation task was named for.
describe('analyzeAgentFailure — TUI startup gates are not lint errors', () => {
  // Verbatim shape of the failing screen: banner, the composer's rotating
  // placeholder, then the modal that swallowed the paste.
  const stuckOnAutoModeOffer = withLead(
    [
      'Claude Code v2.1.233',
      'Opus 5 with high effort · Claude Max',
      '❯ Try "fix lint errors"',
      '⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
      'Make auto mode your default permission mode?',
      '   ❯ 1. Yes, set auto mode as my default permission mode',
      "     2. No, keep don't ask",
    ].join('\n')
  );

  it('classifies a swallowed paste as a startup failure, not a lint error', () => {
    const analysis = analyzeAgentFailure(stuckOnAutoModeOffer, { id: 't' }, 'x', {
      completionReason: 'paste-not-rendered',
      completionError: 'claude was still initializing and the paste was silently swallowed.',
    });
    expect(analysis.category).toBe('startup-failure');
    expect(analysis.category).not.toBe('lint-error');
    expect(analysis.origin).toBe('runner');
  });

  it('names the unanswered dialog as the cause instead of blaming the idle reaper', () => {
    const analysis = analyzeAgentFailure(stuckOnAutoModeOffer, { id: 't' }, 'x', {
      completionReason: 'paste-not-rendered',
    });
    expect(analysis.message).toMatch(/startup dialog/i);
    // The idle-out prose would be wrong here — no reaper was involved.
    expect(analysis.suggestedFix).not.toMatch(/idle reaper/i);
  });

  it('registers the spawner-resolved startup verdicts', () => {
    expect(COMPLETION_REASON_ANALYSES['paste-not-rendered'].category).toBe('startup-failure');
    expect(COMPLETION_REASON_ANALYSES['tui-not-ready'].category).toBe('startup-failure');
    // Non-actionable, so the task retries (#12769).
    expect(COMPLETION_REASON_ANALYSES['prompt-not-submitted']).toMatchObject({ category: 'startup-failure', actionable: false });
  });

  // Defense in depth for the case with no completion reason to lean on: the
  // placeholder is the TUI advertising what you COULD ask, and its suggestion
  // rotates — so leaving it in the window lets it trip patterns by coincidence.
  it('ignores the empty-composer placeholder hint when there is no runner verdict', () => {
    const analysis = analyzeAgentFailure(stuckOnAutoModeOffer, { id: 't' }, 'x');
    expect(analysis.category).not.toBe('lint-error');
  });

  it('still classifies a genuine lint failure the agent actually hit', () => {
    const analysis = analyzeAgentFailure(
      withLead('npm run lint\n/src/app.js\n  12:1  error  Unexpected var\n\nlint failed with 1 error'),
      { id: 't' }, 'x'
    );
    expect(analysis.category).toBe('lint-error');
  });
});

describe('analyzeAgentFailure — folder-trust gate verdicts', () => {
  const output = '⎇ main ~/example\nDo you trust the contents of this directory?\nSure, go ahead\nNo, quit\n';

  it('blocks repository-trust failures for explicit user action without allocating an investigation', async () => {
    const reason = 'tui-repository-trust-required';
    const analysis = analyzeAgentFailure('Trust this repository?\n❯ Yes,Itrustthisrepository\nNo, exit',
      { id: 't' }, 'x', { completionReason: reason });
    expect(analysis).toMatchObject({ category: 'startup-failure', origin: 'runner', completionReason: reason,
      actionable: true, permanent: true, requiresFallback: false });
    expect(analysis.message).toContain('one-time approval');
    const task = { id: 't', metadata: {} };
    expect(resolveFailedTaskDecision(task, analysis)).toMatchObject({ status: 'blocked', investigationAnalysis: null });
    addTask.mockClear();
    expect(await resolveFailedTaskUpdate(task, analysis, 'agent-t')).toMatchObject({ status: 'blocked' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([
    { trustChoiceReady: false, trustNavigationExhausted: false },
    { trustChoiceReady: true, trustNavigationExhausted: true },
  ])('names the trust gate instead of scraping the dialog (choice ready: $trustChoiceReady)', (tracker) => {
    const { reason, error } = describeTrustGateFailure(tracker, 'grok');
    const analysis = analyzeAgentFailure(output, { id: 't' }, 'x', { completionReason: reason, completionError: error });
    expect(analysis).toMatchObject({ category: 'startup-failure', origin: 'runner', actionable: false, completionReason: reason, snippet: error });
    expect(analysis.message).toContain('folder-trust prompt');
  });
});

describe('createInvestigationTask body', () => {
  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-1' });
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  const bodyOf = () => addTask.mock.calls[0][0].description;

  it('renders the What happened / What to do / What unblocks template with category-specific prose', async () => {
    await createInvestigationTask('agent-1', { id: 'task-9', description: 'ship the thing' }, {
      category: 'model-not-found',
      message: 'Model "claude-4-ultra" not found',
      configuredModel: 'claude-4-ultra',
      snippet: 'API Error: 404 - model: claude-4-ultra not found',
      escalation: 'Set a valid model id for this task, then approve the retry.',
    });
    const body = bodyOf();
    expect(body).toContain('## What happened');
    // Isolated failure → unattended, so the action section addresses the agent.
    expect(body).toContain('## What to do');
    expect(body).not.toContain('## What to approve');
    expect(body).not.toContain('## Why this is held for you');
    expect(body).toContain('## What unblocks');
    expect(body).toContain('model-not-found');
    expect(body).toContain('claude-4-ultra'); // provider/model attribution
    expect(body).toContain('Set a valid model id'); // category-specific escalation prose
    expect(body).toContain('task-9'); // which task unblocks
  });

  it('falls back to suggestedFix when a category supplies no escalation prose', async () => {
    await createInvestigationTask('agent-2', { id: 'task-10', description: 'do x' }, {
      category: 'unknown',
      message: 'boom',
      suggestedFix: 'Review the details or agent output logs.',
      escalation: null,
    });
    expect(bodyOf()).toContain('Review the details or agent output logs.');
  });

  it('never leaks host/path/PII data from the snippet or task description into the body', async () => {
    await createInvestigationTask('agent-3', {
      id: 'task-11',
      description: 'fix bug for user alice at /Users/alice/app',
    }, {
      category: 'file-not-found',
      message: 'File not found',
      snippet: 'ENOENT: /Users/alice/secret.json — see ops@example.com or node-alpha.ts.net at 192.0.2.10',
    });
    const body = bodyOf();
    expect(body).not.toContain('/Users/alice');
    expect(body).not.toContain('ops@example.com');
    expect(body).not.toContain('node-alpha.ts.net');
    expect(body).not.toContain('192.0.2.10');
  });

  it('redacts the message headline for unmatched output whose raw line carries host/path/IP data', async () => {
    // `unknown` category derives `message` from a raw agent output line, so the
    // headline + classification interpolations must be scrubbed too.
    const dirtyLine = 'Error syncing project to build-box.tailnet.ts.net at 192.0.2.10 under /Users/alice/project';
    const analysis = analyzeAgentFailure(withLead(dirtyLine), { id: 't' }, 'x');
    expect(analysis.category).toBe('unknown');
    expect(analysis.message).toContain('build-box'); // raw line survives into message pre-redaction
    await createInvestigationTask('agent-4', { id: 'task-12', description: 'do y' }, analysis);
    const body = bodyOf();
    expect(body).not.toContain('192.0.2.10');
    expect(body).not.toContain('build-box');
    expect(body).not.toContain('/Users/alice');
  });
});

describe('API_ACCESS_ERROR_CATEGORIES ⊆ ENVIRONMENTAL_ERROR_CATEGORIES (issue #2618)', () => {
  it('every investigation-skip category is also excluded from learning aggregates', () => {
    // The two sets stay separate on purpose: API_ACCESS_ERROR_CATEGORIES gates
    // investigation-task spawning here, while taskLearning's environmental set
    // (a leaf constant — importing this module there would drag the cos.js task
    // graph into every taskLearning consumer) gates the success-rate aggregates.
    // But the subset relation must hold: a category whose failures can't even be
    // investigated by an LLM is certainly not task/model signal.
    for (const category of API_ACCESS_ERROR_CATEGORIES) {
      expect(ENVIRONMENTAL_ERROR_CATEGORIES.has(category)).toBe(true);
    }
  });
});

it.each(['draft', 'leave-open'])('keeps failed %s tasks from spawning an unrestricted investigation', async prCompletion => {
  addTask.mockClear();
  await maybeCreateInvestigationTask('a1', { id: 't1', metadata: { prCompletion } }, { category: 'test-failure', actionable: true });
  expect(addTask).not.toHaveBeenCalled();
});


it.each([
  'Reviewing a source pattern: may be used to benefit or to harm',
  'Quoted JSON: {"codex_error_info":"cyber_policy"}',
  JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: '{"codex_error_info":"cyber_policy"}' } }),
])('does not override the runner verdict with quoted refusal text: %s', output => {
  expect(analyzeAgentFailure(output, {}, 'example-model', { completionReason: 'idle-no-activity' }))
    .toMatchObject({ category: 'startup-failure', origin: 'runner', completionReason: 'idle-no-activity' });
});

it.each([
  { type: 'event_msg', payload: { type: 'task_complete', error: { codex_error_info: 'cyber_policy' } } },
  { type: 'turn.failed', error: { codexErrorInfo: 'cyberPolicy' } },
  { method: 'turn/completed', params: { turn: { error: { codexErrorInfo: 'cyberPolicy' } } } },
])('retains structured policy refusals over a later idle verdict', event => {
  expect(analyzeAgentFailure(JSON.stringify(event), {}, 'example-model', { completionReason: 'idle-no-activity' }))
    .toMatchObject({ category: 'content-refusal', origin: 'provider', permanent: true, requiresFallback: false });
});

it('retains a current provider banner over a later idle verdict', () => {
  expect(analyzeAgentFailure('Work output\u001b[12;1Hⓘ This content can’t be shown', {}, 'example-model', { completionReason: 'idle-no-activity' }))
    .toMatchObject({ category: 'content-refusal', origin: 'provider', permanent: true });
});

it.each(['content-refusal', 'content-filtered'])('blocks %s without automatic retry or investigation', category => {
  expect(resolveFailedTaskDecision({ id: 'example-task', metadata: {} }, { category, actionable: false, message: 'Stopped' }))
    .toMatchObject({ status: 'blocked', investigationAnalysis: null, metadataUpdates: { blockedCategory: category } });
});


describe('TUI prompt provenance at the failure-analysis boundary (#13560)', () => {
  const prompt = 'A failing guard leaves the PR open with its failing test named.\nCheck lint errors and build failed reports before merging.';
  const options = { completionReason: 'shell-exit', completionError: 'Process exited with code 1' };

  it('does not diagnose the legacy unsent draft as executed tests', () => {
    const result = analyzeAgentFailure(`Unsent draft:\n${prompt}`, {}, null, options);
    expect(result).toMatchObject({ category: 'startup-failure', completionReason: 'shell-exit', completionError: options.completionError });
    expect(result.snippet).not.toContain('failing test');
  });

  it('excludes a wrapped supplied prompt and its repaint before submission', () => {
    const wrapped = prompt.replaceAll(' ', ' \r\n');
    const result = analyzeAgentFailure(`${wrapped}\nUnsent draft:\n${prompt}`, {}, null, {
      ...options, promptProvenance: { submitted: false, suppliedPrompt: prompt },
    });
    expect(result.category).toBe('startup-failure');
    expect(result.snippet).not.toContain('failing test');
  });

  it('retains a real startup diagnostic outside the echoed prompt', () => {
    const result = analyzeAgentFailure(withLead(`Error loading config.toml: expected a value\n${prompt}`), {}, null, {
      ...options, promptProvenance: { submitted: false, suppliedPrompt: prompt },
    });
    expect(result).toMatchObject({ category: 'cli-config-invalid', origin: 'runner', completionReason: 'shell-exit' });
  });

  it.each([
    ['test failed: expected true to be false', 'test-failure'],
    ['lint failed with 1 error', 'lint-error'],
    ['build failed with 1 error', 'build-error'],
  ])('retains genuine submitted output: %s', (failure, category) => {
    const result = analyzeAgentFailure(withLead(`Tool fixture quotes Unsent draft: in an assertion.\n${failure}`), {}, null, {
      ...options, promptProvenance: { submitted: true, suppliedPrompt: prompt },
    });
    expect(result).toMatchObject({ category, completionReason: 'shell-exit', completionError: options.completionError });
  });
});


it('keeps submitted tool quotes even when they equal a short task prompt (#13560)', () => {
  const failure = 'test failed';
  const result = analyzeAgentFailure(withLead(`Unsent draft:\nQuoted fixture from a tool: ${failure}`), {}, null, {
    completionReason: 'shell-exit', promptProvenance: { submitted: true, suppliedPrompt: failure },
  });
  expect(result.category).toBe('test-failure');
});

it('does not treat an attempted Enter followed by the exact unsent prompt as execution (#13560)', () => {
  const prompt = 'A failing guard leaves the PR open with its failing test named.';
  expect(analyzeAgentFailure(`Unsent draft:\n${prompt}`, {}, null, {
    completionReason: 'shell-exit', promptProvenance: { submitted: true, suppliedPrompt: prompt },
  }).category).toBe('startup-failure');
});


it('classifies short genuine tool failures without depending on a startup banner (#13560)', () => {
  expect(analyzeAgentFailure('test failed', {}, null, {
    completionReason: 'shell-exit', promptProvenance: { submitted: true, suppliedPrompt: 'Run the tests' },
  })).toMatchObject({ category: 'test-failure', origin: 'output-scan' });
});

describe('nonzero shell-exit reporting and provider/model attribution (#21973)', () => {
  beforeEach(() => {
    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-21973' });
    mockEmptyStore();
    __resetInvestigationCircuit();
  });

  it('uses the numeric shell-exit status for unknown repaint-only failures without promoting timing counters', () => {
    const repaintTail = [
      '\x1b[2K\rWorker 1: running task',
      '\x1b[2K\rWorker 2: waiting on queue',
      '\x1b[2K\r6s',
      '\x1b[2K\r7s',
      '\x1b[2K\r8s',
    ].join('\r');
    const analysis = analyzeAgentFailure(repaintTail, { id: 'task-1' }, 'gemini-4-neon', {
      completionReason: 'shell-exit',
      exitCode: 2,
      providerId: 'antigravity-cli',
      promptProvenance: { submitted: true, suppliedPrompt: 'Run swarm' },
    });

    expect(analysis).toMatchObject({
      category: 'unknown',
      actionable: false,
      origin: 'output-scan',
      message: 'TUI session exited with code 2',
      completionReason: 'shell-exit',
      exitCode: 2,
      providerId: 'antigravity-cli',
      configuredModel: 'gemini-4-neon',
    });
    expect(analysis.message).not.toContain('6s');
    expect(analysis.snippet).toContain('Worker 1');
  });

  it('preserves structured provider error classification and priority on nonzero shell-exit', () => {
    const output = withLead('API Error: 429 Too Many Requests\nRetry-After: 30');
    const analysis = analyzeAgentFailure(output, { id: 'task-2' }, 'gemini-4-neon', {
      completionReason: 'shell-exit',
      completionError: 'TUI session exited with code 2',
      exitCode: 2,
      providerId: 'antigravity-cli',
    });

    expect(analysis).toMatchObject({
      category: 'rate-limit',
      origin: 'provider',
      exitCode: 2,
      providerId: 'antigravity-cli',
      configuredModel: 'gemini-4-neon',
    });
    expect(analysis.message).not.toBe('TUI session exited with code 2');
  });

  it('attributes investigations with recorded provider/model and avoids duplicate provider prefixes', async () => {
    await createInvestigationTask('agent-21973', { id: 'task-3', description: 'claim issue' }, {
      category: 'unknown',
      message: 'Task failed 3 times: TUI session exited with code 2',
      providerId: 'antigravity-cli',
      configuredModel: 'gemini-4-neon',
      snippet: 'Worker 1: running task',
    });
    const firstBody = addTask.mock.calls[0][0].description;
    expect(firstBody).toContain('- **Provider/model**: antigravity-cli/gemini-4-neon');
    expect(firstBody).not.toContain('not attributed');

    addTask.mockReset();
    addTask.mockResolvedValue({ id: 'investigation-21973-2' });
    __resetInvestigationCircuit();
    await createInvestigationTask('agent-21974', { id: 'task-4', description: 'claim issue' }, {
      category: 'model-not-found',
      message: 'Model unavailable',
      providerId: 'example-provider',
      affectedModel: 'example-provider/example-model',
      configuredModel: 'fallback-model',
      snippet: 'model unavailable',
    });
    const secondBody = addTask.mock.calls[0][0].description;
    expect(secondBody).toContain('- **Provider/model**: example-provider/example-model');
    expect(secondBody).not.toContain('example-provider/example-provider/');
  });
});
