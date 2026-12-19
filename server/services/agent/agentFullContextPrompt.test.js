import { describe, it, expect } from 'vitest';
import { formatPlanningExcerpt } from './agentFullContextPrompt.js';

describe('formatPlanningExcerpt', () => {
  it('renders content within the cap verbatim with a triple-tilde fence and no truncation notice', () => {
    const content = 'Line one\nLine two';
    const result = formatPlanningExcerpt('Current State', 'STATE.md', content, 1000);
    expect(result).toBe(`### Current State\n~~~\n${content}\n~~~`);
    expect(result).not.toContain('truncated');
  });

  it('appends an explicit truncation notice when content exceeds the cap', () => {
    const content = 'a'.repeat(1200);
    const result = formatPlanningExcerpt('Roadmap', 'ROADMAP.md', content, 1000);
    expect(result).toBe(
      `### Roadmap\n~~~\n${'a'.repeat(1000)}\n... [truncated from 1200 to 1000 chars — read .planning/ROADMAP.md for full contents]\n~~~`
    );
  });

  it('keeps embedded triple-backtick code blocks safely enclosed in tilde fences', () => {
    const content = 'Before\n```js\nconst x = 1;\n```\nAfter';
    const result = formatPlanningExcerpt('Known Concerns', 'CONCERNS.md', content, 1500);
    expect(result).toBe(`### Known Concerns\n~~~\n${content}\n~~~`);
  });

  it('widens the tilde fence beyond any tilde run in the excerpt', () => {
    const content = 'Example:\n~~~\ninner\n~~~';
    const result = formatPlanningExcerpt('Current State', 'STATE.md', content, 1000);
    expect(result).toBe(`### Current State\n~~~~\n${content}\n~~~~`);
  });
});
