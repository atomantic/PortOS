import { describe, expect, it } from 'vitest';
import { htmlPagesAgentArgs, htmlPagesAgentProvider } from './htmlPagesAgentMode.js';
import { GROK_NO_TOOL_ARGS } from '../grok.js';

const cli = (command, args = []) => ({ type: 'cli', command, args });

describe('htmlPagesAgentArgs', () => {
  it('lets Grok write and use subagents instead of staying in plan mode', () => {
    const args = htmlPagesAgentArgs(cli('grok'), [
      ...GROK_NO_TOOL_ARGS,
      '--no-subagents',
      '--model', 'grok-4.7',
    ]);
    expect(args).toEqual(['--model', 'grok-4.7']);
    expect(args).not.toContain('plan');
    expect(args).not.toContain('--no-subagents');
    expect(args.join(' ')).not.toContain('task');
    // A person's own allowlist is not part of the no-tool posture.
    expect(htmlPagesAgentArgs(cli('grok'), ['--tools', 'read_file,write'])).toEqual(['--tools', 'read_file,write']);
  });

  it('drops Claude plan mode, empty tool lists, and subagent bans, and allows the edit tools', () => {
    const args = htmlPagesAgentArgs(cli('claude'), [
      '--print', '--permission-mode', 'plan', '--tools', '', '--disallowedTools', 'Agent', '--no-subagents',
    ]);
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--tools');
    expect(args).not.toContain('--no-subagents');
    expect(args.join(' ')).not.toContain('plan');
  });

  it('does not stack a second Claude bypass when one is already pinned', () => {
    const args = htmlPagesAgentArgs(cli('claude'), ['--dangerously-skip-permissions', '--print']);
    expect(args.filter((arg) => arg === '--dangerously-skip-permissions')).toEqual(['--dangerously-skip-permissions']);
  });

  it('takes Codex out of its read-only sandbox without disabling multi-agent', () => {
    const args = htmlPagesAgentArgs(cli('codex'), [
      'exec', '--sandbox', 'read-only', '--disable', 'multi_agent', '-c', 'features.multi_agent=false', '-',
    ]);
    expect(args.indexOf('exec')).toBeLessThan(args.indexOf('--dangerously-bypass-approvals-and-sandbox'));
    expect(htmlPagesAgentArgs(cli('codex'), [])).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox']);
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('read-only');
    expect(args).not.toContain('multi_agent');
    expect(args.join(' ')).not.toContain('features.multi_agent=false');
  });

  it('keeps Pi, OpenCode, Cursor, and Antigravity able to edit', () => {
    expect(htmlPagesAgentArgs(cli('pi'), ['--print', '--no-tools', '--no-approve'])).toEqual(['--print']);
    expect(htmlPagesAgentArgs(cli('opencode'), ['run', '--agent', 'plan'])).toEqual(['run', '--agent', 'build']);
    expect(htmlPagesAgentArgs(cli('kilo'), ['--agent=plan'])).toEqual(['--agent', 'build']);
    expect(htmlPagesAgentArgs(cli('cursor-agent'), ['--print', '--trust'])).toEqual(['--print']);
    expect(htmlPagesAgentArgs(cli('agy'), ['--sandbox', '--mode', 'plan', '--print'])).toEqual(['--print']);
  });

  it('keeps the hidden key of a gateway service on the copy, still hidden', () => {
    const provider = Object.defineProperty(cli('opencode', ['run']), 'apiKey', { value: 'example-key', enumerable: false });
    const copy = htmlPagesAgentProvider(provider);
    expect(copy).not.toBe(provider);
    expect(copy.apiKey).toBe('example-key');
    expect(Object.keys(copy)).not.toContain('apiKey');
  });

  it('leaves an API provider record untouched', () => {
    const provider = { type: 'api', command: 'claude', args: ['--tools', ''] };
    expect(htmlPagesAgentProvider(provider)).toBe(provider);
  });
});
