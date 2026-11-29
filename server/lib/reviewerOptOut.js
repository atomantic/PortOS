/**
 * Resolve which reviewer tokens a provider preset's "never use for code review" switch removes, and drop them from reviewer lists.
 *
 * A preset with `codeReviewDisabled: true` never reviews code: its own
 * `provider:<id>` token is removed from every resolved reviewer list, and a bare
 * reviewer slug (`antigravity`, `codex`, `ollama`, …) is removed once every
 * preset fronting it (`REVIEWER_PROVIDER_MATCHERS`) has the switch on. The user's saved lists are left
 * as they are, so turning the switch off brings the reviewer back.
 */

import { REVIEWER_PROVIDER_MATCHERS, providersForReviewer } from './reviewerProviderMatchers.js';
import { normalizeReviewerSlug } from './reviewerVocabulary.js';

const isReviewOff = (provider) => provider?.codeReviewDisabled === true;

/**
 * @param {Array<{id?:string,codeReviewDisabled?:boolean}>} providers
 * @returns {string[]} sorted reviewer tokens the switch removes
 */
export function reviewDisabledReviewerTokens(providers) {
  const records = Array.isArray(providers) ? providers.filter(Boolean) : [];
  const tokens = new Set(records.filter(isReviewOff).filter(p => typeof p.id === 'string' && p.id).map(p => `provider:${p.id}`));
  for (const slug of Object.keys(REVIEWER_PROVIDER_MATCHERS)) {
    const fronting = providersForReviewer(slug, records);
    if (fronting.length && fronting.every(isReviewOff)) tokens.add(slug);
  }
  return [...tokens].sort();
}

/** Drop the reviewers whose preset has code review switched off, keeping order. */
export function withoutReviewDisabled(reviewers, disabledTokens) {
  const list = Array.isArray(reviewers) ? reviewers : [];
  if (!Array.isArray(disabledTokens) || !disabledTokens.length) return list;
  const disabled = new Set(disabledTokens);
  return list.filter(token => !disabled.has(token) && !disabled.has(normalizeReviewerSlug(token)));
}
