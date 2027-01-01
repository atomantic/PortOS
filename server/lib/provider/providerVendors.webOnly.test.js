// #28167: a research run reads untrusted web pages, so it may search and read
// pages and nothing else, whatever the user saved on the provider record.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCliArgs } from '../cliProviderArgs.js';
import { denyWebOnlyHosts } from './providerOneShotRecipes.js';
import { isWebOnlyOneShotProvider, webOnlyOneShotArgs } from './providerVendors.js';

const SHIPPED_PROVIDERS = Object.values(
  JSON.parse(readFileSync(new URL('../../../data.reference/providers.json', import.meta.url), 'utf8')).providers,
);
const OFFERED = SHIPPED_PROVIDERS.filter(isWebOnlyOneShotProvider);

// Every saved option that could hand a tool, a directory or a config file back.
const SAVED_OPTIONS = [
  ['--permission-mode', 'bypassPermissions'],
  ['--tools', 'Bash,Edit,Write'],
  ['--allowedTools', 'Bash(*)'],
  ['--allowed-tools', 'mcp__example__run'],
  ['--mcp-config', '/example/mcp.json'],
  ['--add-dir', '/example/outside'],
  ['--settings', '/example/settings.json'],
  ['--setting-sources', 'user,project,local'],
  ['--plugin-dir', '/example/plugin'],
  ['--agents', '{"example":{}}'],
  ['--agent', 'example-agent'],
  ['--append-system-prompt-file', '/example/prompt.txt'],
  ['--permission-prompt-tool', 'mcp__example__approve'],
  ['--resume', 'example-session'],
];
const SAVED_SWITCHES = ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--chrome', '--ide', '--continue', '--yolo'];

const valuesOf = (args, flag) => {
  const start = args.indexOf(flag) + 1;
  const end = args.findIndex((arg, i) => i >= start && arg.startsWith('-'));
  return args.slice(start, end === -1 ? undefined : end);
};

describe('web-only one-shot posture', () => {
  it('offers only the shipped record whose CLI enforces it and can search', () => {
    expect(OFFERED.map((provider) => provider.id)).toEqual(['claude-code']);
  });

  it.each([
    ['an API provider', { type: 'api', endpoint: 'https://example.com' }],
    ['a TUI record', { type: 'tui', command: 'claude' }],
    ['a blank command', { type: 'cli', command: '' }],
    ['an unknown command', { type: 'cli', command: 'example-agent' }],
    ['a local runtime', { type: 'cli', command: 'claude', ollamaBacked: true }],
    ['a hosted gateway', { type: 'cli', command: 'claude', gatewayBacked: 'example' }],
    ['Amazon Bedrock', { type: 'cli', command: 'claude', envVars: { CLAUDE_CODE_USE_BEDROCK: '1' } }],
    ...['codex', 'grok', 'gemini', 'agy', 'cursor-agent', 'opencode', 'kimi', 'kilo', 'pi', 'hermes'].map((command) => [command, { type: 'cli', command }]),
  ])('has no posture for %s, and building its argv throws', (_name, provider) => {
    expect(webOnlyOneShotArgs(provider)).toBeNull();
    expect(() => buildCliArgs({ id: 'example', ...provider }, { webOnly: true })).toThrow(/no enforced web-only mode/);
  });

  describe.each(OFFERED.map((provider) => [provider.id, provider]))('%s', (_id, provider) => {
    const clean = buildCliArgs(provider, { webOnly: true });

    it.each([
      ['--flag value', SAVED_OPTIONS.flat()],
      ['--flag=value', SAVED_OPTIONS.map(([flag, value]) => `${flag}=${value}`)],
    ])('ignores every saved option written as %s', (_form, options) => {
      const saved = { ...provider, args: [...SAVED_SWITCHES, ...options] };
      expect(buildCliArgs(saved, { webOnly: true })).toEqual(clean);
    });

    it('allows web search and page reading, and no shell, file, MCP or agent tool', () => {
      expect(valuesOf(clean, '--tools')).toEqual(['WebSearch,WebFetch']);
      expect(valuesOf(clean, '--allowedTools')).toEqual(['WebSearch', 'WebFetch']);
      expect(valuesOf(clean, '--permission-mode')).toEqual(['dontAsk']);
      expect(valuesOf(clean, '--mcp-config')).toEqual(['{"mcpServers":{}}']);
      expect(clean).toEqual(expect.arrayContaining(['--restricted', '--safe-mode', '--strict-mcp-config', '--no-chrome', '--disable-slash-commands']));
      expect(valuesOf(clean, '--disallowedTools')).toEqual(expect.arrayContaining(['Agent', 'Agent(web-fetch)', 'mcp__*']));
      for (const token of ['Bash', 'Edit', 'Write', 'Read', ...SAVED_SWITCHES, '--add-dir', '--settings']) expect(clean).not.toContain(token);
    });

    it('denies page reads of loopback, private, link-local and tailnet hosts', () => {
      const denied = valuesOf(clean, '--disallowedTools');
      for (const host of ['localhost', '*.local', '*.ts.net', '127.*.*.*', '10.*.*.*', '172.16.*.*', '172.31.*.*', '192.168.*.*', '169.254.*.*', '100.64.*.*', '100.127.*.*']) {
        expect(denied).toContain(`WebFetch(domain:${host})`);
      }
      expect(denied).not.toContain('WebFetch(domain:172.32.*.*)');
      expect(denied).not.toContain('WebFetch');
    });

    it('can deny more hosts without touching the rest of the argv', () => {
      const args = denyWebOnlyHosts(clean, ['gateway.example.com']);
      expect(valuesOf(args, '--disallowedTools')).toContain('WebFetch(domain:gateway.example.com)');
      expect(args.filter((arg) => arg !== 'WebFetch(domain:gateway.example.com)')).toEqual(clean);
      expect(() => denyWebOnlyHosts(['-p'], [])).toThrow(/web-only/);
    });

    it('keeps the chosen model and effort, and the prompt on stdin', () => {
      const args = buildCliArgs({ ...provider, defaultModel: 'claude-example-1', effort: 'high' }, { webOnly: true });
      expect(valuesOf(args, '--model')).toEqual(['claude-example-1']);
      expect(valuesOf(args, '--effort')).toEqual(['high']);
      expect(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2)).toEqual(['-p', '-']);
    });
  });
});
