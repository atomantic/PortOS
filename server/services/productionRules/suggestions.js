/** Rule suggestions: a reason the owner gave often enough, with the rule ready to add. Counting only. */
import { TAKE_REASONS } from '../../lib/productionRules/takeReasons.js';
import { readTakeOutcomes } from './takeOutcomes.js';

const MIN_TAKES = 5;
const MIN_PROJECTS = 2;

/** `{ [reason]: { takes, projects } }`. A new version of a video copies its takes, so each picture or clip counts once. */
export async function countTakeReasons() {
  const projects = await readTakeOutcomes();
  return Object.fromEntries(TAKE_REASONS.map(({ id }) => {
    const seen = new Set();
    const from = projects.filter((takes) => {
      const before = seen.size;
      for (const take of takes) if (take.reasons.includes(id)) seen.add(take.mediaKey);
      return seen.size > before;
    });
    return [id, { takes: seen.size, projects: from.length }];
  }));
}

/** The reasons to suggest a rule for: often enough, not dismissed and never answered with a rule, most takes first. */
export function ruleSuggestions(counts, { rules, dismissed }) {
  const answered = new Set(rules.map((rule) => rule.source?.reason));
  return TAKE_REASONS
    .filter(({ id }) => counts[id].takes >= MIN_TAKES && counts[id].projects >= MIN_PROJECTS && !dismissed[id] && !answered.has(id))
    .map(({ id, label, rule }) => ({ reason: id, label, ...counts[id], rule: { text: rule.text, appliesTo: rule.appliesTo, tags: rule.tags ?? [] } }))
    .sort((a, b) => b.takes - a.takes);
}
