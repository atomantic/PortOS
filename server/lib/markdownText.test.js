import { describe, it, expect } from 'vitest';
import { snippetOf, stripMarkdownEmphasis } from './markdownText.js';

describe('stripMarkdownEmphasis', () => {
  it('unwraps the common inline markers, keeping the words', () => {
    expect(stripMarkdownEmphasis('a **bold** claim')).toBe('a bold claim');
    expect(stripMarkdownEmphasis('a ~~struck~~ claim')).toBe('a struck claim');
    expect(stripMarkdownEmphasis('a `code` claim')).toBe('a code claim');
    expect(stripMarkdownEmphasis('see [the docs](https://example.com)')).toBe('see the docs');
  });

  it('drops HTML comments entirely', () => {
    expect(stripMarkdownEmphasis('keep<!-- drop me -->this').trim()).toBe('keep this');
  });

  it('turns an unbalanced marker into a space so words cannot fuse', () => {
    // `a*b` must not become `ab` — that invents a word the author never wrote.
    expect(stripMarkdownEmphasis('a*b')).toBe('a b');
    expect(stripMarkdownEmphasis('snake_case_name')).toBe('snake case name');
  });

  it('leaves plain text and its whitespace untouched', () => {
    const prose = 'Genre: acoustic pop.\nBPM: 96.\n  Warm and intimate.';
    expect(stripMarkdownEmphasis(prose)).toBe(prose);
  });

  it('coerces non-strings instead of throwing', () => {
    for (const input of [undefined, null, 0, false]) {
      expect(() => stripMarkdownEmphasis(input)).not.toThrow();
    }
    expect(stripMarkdownEmphasis(undefined)).toBe('');
    expect(stripMarkdownEmphasis(null)).toBe('');
    expect(stripMarkdownEmphasis(42)).toBe('42');
  });
});

describe('snippetOf', () => {
  it('flattens markdown chrome and collapses whitespace', () => {
    expect(snippetOf('# Heading\n\n- did a [thing](https://example.com)\n> quote')).toBe('Heading did a thing quote');
    expect(snippetOf('**Big day** — shipped `it` with ![pic](img.png)')).toBe('Big day — shipped it with pic');
  });

  it('drops fenced code blocks and truncates with an ellipsis', () => {
    const long = `intro ${'word '.repeat(60)}`;
    expect(snippetOf('```js\nsecret()\n```\nafter')).toBe('after');
    const out = snippetOf(long, 40);
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out.endsWith('…')).toBe(true);
  });

  it('returns empty for non-strings and whitespace-only bodies', () => {
    expect(snippetOf(null)).toBe('');
    expect(snippetOf('   \n  ')).toBe('');
  });
});
