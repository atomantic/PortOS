import { describe, it, expect } from 'vitest';
import { stripNoteFrontmatter } from './noteFrontmatter.js';

describe('stripNoteFrontmatter', () => {
  it('removes a leading YAML block', () => {
    expect(stripNoteFrontmatter('---\ntitle: X\n---\n\n# Hi\n')).toBe('# Hi');
  });
  it('returns notes without frontmatter unchanged', () => {
    expect(stripNoteFrontmatter('# Hi\n')).toBe('# Hi\n');
  });
  it('returns an unterminated block unchanged and non-strings as empty', () => {
    expect(stripNoteFrontmatter('---\nx')).toBe('---\nx');
    expect(stripNoteFrontmatter(undefined)).toBe('');
  });
});
