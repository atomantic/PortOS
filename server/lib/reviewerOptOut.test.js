import { describe, expect, it } from 'vitest';
import { reviewDisabledReviewerTokens, withoutReviewDisabled } from './reviewerOptOut.js';
import { resolveReviewerGroup } from './reviewerConfig.js';

const agyCli = { id: 'antigravity-cli', type: 'cli', command: 'agy' };
const agyTui = { id: 'antigravity-tui', type: 'tui', command: 'agy' };
const codex = { id: 'codex', type: 'cli', command: 'codex' };

describe('reviewDisabledReviewerTokens', () => {
  it('removes a switched-off preset, and its bare slug only once every fronting preset is off', () => {
    expect(reviewDisabledReviewerTokens([{ ...agyCli, codeReviewDisabled: true }, agyTui, codex])).toEqual(['provider:antigravity-cli']);
    expect(reviewDisabledReviewerTokens([{ ...agyCli, codeReviewDisabled: true }, { ...agyTui, codeReviewDisabled: true }, codex]))
      .toEqual(['antigravity', 'provider:antigravity-cli', 'provider:antigravity-tui']);
    expect(reviewDisabledReviewerTokens([agyCli, codex])).toEqual([]);
    expect(reviewDisabledReviewerTokens(null)).toEqual([]);
  });

  it('drops disabled tokens, including the gemini alias of a disabled slug', () => {
    expect(withoutReviewDisabled(['gemini', 'codex', 'provider:antigravity-cli'], ['antigravity', 'provider:antigravity-cli'])).toEqual(['codex']);
    expect(withoutReviewDisabled(['codex'], undefined)).toEqual(['codex']);
  });
});

describe('resolveReviewerGroup with switched-off presets', () => {
  const defaults = (extra = {}) => ({ reviewers: ['codex'], reviewDisabledReviewers: ['antigravity', 'provider:antigravity-cli'], ...extra });

  it('skips a disabled reviewer a task pins and keeps the rest in order', () => {
    expect(resolveReviewerGroup({ reviewers: ['provider:antigravity-cli', 'claude'] }, defaults(), ['codex'])).toEqual(['claude']);
  });

  it('falls through to the next configured tier when a pinned group is emptied', () => {
    const config = defaults({ reviewerFallbackGroups: [['antigravity'], ['claude']] });
    expect(resolveReviewerGroup({ reviewers: ['antigravity'] }, config, ['antigravity'])).toEqual(['claude']);
  });

  it('applies to the install defaults a task inherits', () => {
    const config = defaults({ reviewers: ['antigravity'], reviewerFallbackGroups: [['antigravity'], ['codex']] });
    expect(resolveReviewerGroup({}, config, ['antigravity'])).toEqual(['codex']);
  });
});
