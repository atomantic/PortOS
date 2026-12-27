import { describe, expect, it } from 'vitest';
import { indentSelection, lineRange, newlineWithIndent } from './codeIndent.js';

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

describe('indentSelection', () => {
  it('inserts an indent unit at a collapsed caret on Tab', () => {
    expect(indentSelection('seed = 1', 0, 0, { unit: '    ' })).toEqual({
      text: '    seed = 1', start: 4, end: 4, changed: true,
    });
  });

  it('indents every touched line when a multi-line range is selected', () => {
    const src = 'a = 1\nb = 2\nc = 3';
    expect(indentSelection(src, 2, 10, { unit: '  ' })).toEqual({
      text: '  a = 1\n  b = 2\nc = 3', start: 4, end: 14, changed: true,
    });
  });

  it('outdents a single line or multi-line selection on Shift+Tab without going negative', () => {
    expect(indentSelection('    seed = 1', 6, 6, { outdent: true, unit: '    ' })).toEqual({
      text: 'seed = 1', start: 2, end: 2, changed: true,
    });
    expect(indentSelection('  a\n\tb\nc', 1, 7, { outdent: true, unit: '  ' })).toEqual({
      text: 'a\nb\nc', start: 0, end: 4, changed: true,
    });
    expect(indentSelection('plain', 2, 2, { outdent: true, unit: '  ' })).toEqual({
      text: 'plain', start: 2, end: 2, changed: false,
    });
  });
});

describe('lineRange', () => {
  it('returns 1-based clamped character offsets for a line', () => {
    const src = 'one\ntwo\nthree';
    expect(lineRange(src, 2)).toEqual({ line: 2, start: 4, end: 7, total: 3 });
    expect(lineRange(src, 99)).toEqual({ line: 3, start: 8, end: 13, total: 3 });
    expect(lineRange(src, 0)).toEqual({ line: 1, start: 0, end: 3, total: 3 });
  });
});
