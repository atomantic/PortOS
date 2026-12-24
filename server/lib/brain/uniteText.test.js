import { describe, expect, it } from 'vitest';
import { uniteText } from './uniteText.js';

describe('uniteText', () => {
  it('keeps shared lines once and the additions of both, in paragraphs and in lists', () => {
    expect(uniteText('Walk.\n\nCalled a friend.', 'Walk.\n\nWrote code.')).toBe('Walk.\n\nCalled a friend.\n\nWrote code.');
    expect(uniteText('- walk\n- tea', '- walk\n- code')).toBe('- walk\n- tea\n- code');
  });

  it('puts two texts with nothing in common below each other', () => {
    expect(uniteText('One', 'Two')).toBe('One\n\nTwo');
    expect(uniteText('', 'Two')).toBe('Two');
    expect(uniteText('One', '')).toBe('One');
  });

  it('returns the first text byte for byte when the second adds nothing', () => {
    expect(uniteText('\nOne  \n\n\nTwo\n', 'Two')).toBe('\nOne  \n\n\nTwo\n');
  });

  it('keeps a line removed when the base says so, and both versions of a changed line', () => {
    const base = 'One\nTwo\nThree';
    expect(uniteText('One\nThree\nFour', base, base)).toBe('One\nThree\nFour');
    expect(uniteText(base, 'One\nThree\nFour', base)).toBe('One\nThree\nFour');
    expect(uniteText('One\nTwo a\nThree', 'One\nTwo b\nThree', base)).toBe('One\nTwo a\nTwo b\nThree');
  });

  it('keeps a second copy of a base line that one version added, and one copy of a moved line', () => {
    expect(uniteText('Tea\nWalk\nTea', 'Tea\nWalk', 'Tea\nWalk')).toBe('Tea\nWalk\nTea');
    expect(uniteText('Walk\nTea', 'Tea\nWalk', 'Tea\nWalk')).toBe('Walk\nTea');
  });

  it('loses no line when the texts are too long to compare', () => {
    const many = (name) => Array.from({ length: 2100 }, (_, i) => `${name} ${i}`).join('\n');
    expect(uniteText(many('a'), many('b')).split('\n').filter(Boolean)).toHaveLength(4200);
  });
});
