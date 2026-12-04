import { describe, expect, it } from 'vitest';
import { MAX_UI_TEXT_CHARS, truncateOnWordBoundary } from './uiTextLimits.js';

describe('uiTextLimits', () => {
  it('exports the shared 8000-char UI text cap', () => {
    expect(MAX_UI_TEXT_CHARS).toBe(8000);
  });

  it('returns strings at or below the cap unchanged', () => {
    expect(truncateOnWordBoundary('hello world', 20)).toBe('hello world');
    expect(truncateOnWordBoundary('exact', 5)).toBe('exact');
  });

  it('truncates at the last whitespace boundary and appends an ellipsis', () => {
    expect(truncateOnWordBoundary('alpha beta gamma', 12)).toBe('alpha beta…');
    expect(truncateOnWordBoundary('block one\n\nblock two', 14)).toBe('block one\n…');
    expect(truncateOnWordBoundary('col1\tcol2\tlongvalue', 12)).toBe('col1\tcol2…');
  });

  it('hard-cuts when no whitespace precedes the cap or whitespace is only at index 0', () => {
    expect(truncateOnWordBoundary('superlongtoken', 5)).toBe('super…');
    expect(truncateOnWordBoundary(' superlongtoken', 5)).toBe(' supe…');
  });
});
