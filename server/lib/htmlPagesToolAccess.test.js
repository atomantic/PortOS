import { describe, expect, it } from 'vitest';
import { htmlPagesAllowToolsByDefault, htmlPagesToolAccessForced, htmlPagesToolLabel } from './htmlPagesToolAccess.js';

describe('htmlPages tool access', () => {
  it('gives known agent CLIs full access and keeps local runners, gateways, and unknown providers restricted', () => {
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'grok', id: 'grok' })).toBe(true);
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'claude', id: 'claude-code' })).toBe(true);
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'codex', id: 'codex' })).toBe(true);
    expect(htmlPagesAllowToolsByDefault({ type: 'api', id: 'anthropic' })).toBe(true);
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'claude', id: 'claude-ollama', ollamaBacked: true })).toBe(false);
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'opencode', id: 'opencode-mtplx', mtplxBacked: true })).toBe(false);
    expect(htmlPagesAllowToolsByDefault({ type: 'api', id: 'openrouter' })).toBe(false);
    expect(htmlPagesAllowToolsByDefault({ type: 'cli', command: 'opencode', id: 'opencode-openrouter', gatewayBacked: 'openrouter' })).toBe(false);
    expect(htmlPagesAllowToolsByDefault({ type: 'api', id: 'orcarouter', orcarouterBacked: true })).toBe(false);
    expect(htmlPagesAllowToolsByDefault({ type: 'api', id: 'example-api' })).toBe(false);
    expect(htmlPagesAllowToolsByDefault(null, { backend: 'ollama' })).toBe(false);
    expect(htmlPagesAllowToolsByDefault(null, { backend: 'lmstudio' })).toBe(false);
  });

  it('forces OpenCode on MTPLX and names the stored choice', () => {
    expect(htmlPagesToolAccessForced({ command: 'opencode', mtplxBacked: true })).toBe(true);
    expect(htmlPagesToolAccessForced({ command: 'claude', id: 'claude-code' })).toBe(false);
    expect(htmlPagesToolLabel({ toolAccess: 'forced', allowTools: false })).toBe('Tool-free (OpenCode MTPLX)');
    expect(htmlPagesToolLabel({ toolAccess: 'restricted' })).toBe('Restricted (HTML only)');
    expect(htmlPagesToolLabel({ toolAccess: 'full' })).toBe('Full access');
    expect(htmlPagesToolLabel({})).toBeNull();
  });
});