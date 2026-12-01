/** Match procedural skills to an app and task with literal, case-insensitive phrase checks. */

import { escapeRegExp } from '../textUtils.js';

const normalize = (text) => text.toLowerCase().replace(/\s+/gu, ' ').trim();
const findTerms = (terms, text) => (terms ?? []).filter((term) => {
  const phrase = escapeRegExp(normalize(term));
  return new RegExp(`(?<![\\p{L}\\p{N}_])${phrase}(?![\\p{L}\\p{N}_])`, 'u').test(text);
});

export const skillMatchesApp = (skill, appId) => !skill.appIds?.length || skill.appIds.includes(appId);

export function evaluateSkillApplicability(skill, { appId, prompt = '' } = {}) {
  if (!skillMatchesApp(skill, appId)) return { matches: false, reason: 'App is outside the skill scope', matchedTerms: [] };
  const text = normalize(prompt);
  const excluded = findTerms(skill.excludeKeywords, text);
  if (excluded.length) return { matches: false, reason: 'An exclusion matched', matchedTerms: excluded };
  const matchedTerms = findTerms(skill.matchKeywords, text);
  if (skill.matchKeywords?.length && !matchedTerms.length) {
    return { matches: false, reason: 'No trigger phrase matched', matchedTerms };
  }
  return { matches: true, reason: matchedTerms.length ? 'A trigger phrase matched' : 'No trigger phrase required', matchedTerms };
}
