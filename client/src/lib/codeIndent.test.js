import { describe, expect, it } from 'vitest';
import { newlineWithIndent } from './codeIndent.js';

describe('newlineWithIndent', () => {
  it('keeps the indent of the line it breaks, and replaces the selection', () => {
    expect(newlineWithIndent('  one two', 5, 6)).toEqual({ text: '  one\n  two', caret: 8 });
    expect(newlineWithIndent('one', 3, 3)).toEqual({ text: 'one\n', caret: 4 });
  });

  it('steps deeper after a colon in Python only', () => {
    expect(newlineWithIndent('def draw():', 11, 11, { python: true })).toEqual({ text: 'def draw():\n    ', caret: 16 });
    expect(newlineWithIndent('case 1:', 7, 7)).toEqual({ text: 'case 1:\n', caret: 8 });
  });
});
