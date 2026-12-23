/**
 * House rules: the owner's reusable prompt lines, which of them reach a shot, and their merge between the owner's machines. Browser-safe.
 *
 * The store holds `{ rules, dismissed, projects }`:
 *   rules      `[{ id, text, appliesTo, tags, enabled, source: { by, reason }, createdAt, updatedAt, deletedAt? }]`
 *   dismissed  `{ [reason]: iso }`, the suggestions not wanted again
 *   projects   `{ 'music-video:<id>' | 'film:<work id>': { off, updatedAt } }`, the videos that render without rules
 */
import { compareNewerWins } from '../lwwTimestamp.js';
import { canonicalStringify, isPlainObject } from '../objects.js';
import { SILENT_TAG } from './takeReasons.js';

/** The id of the one prompt addition every enabled rule goes into. */
export const HOUSE_RULES_ADDITION_ID = 'house-rules';
export const RULE_APPLIES_TO = Object.freeze(['still', 'clip', 'both']);
export const RULE_SOURCES = Object.freeze(['owner', 'agent', 'suggestion']);
export const RULE_TEXT_MAX = 500;
export const HOUSE_RULE_PROJECT_KINDS = Object.freeze(['music-video', 'film']);

export const emptyProductionRules = () => ({ rules: [], dismissed: {}, projects: {} });
export const liveRules = (data) => (data?.rules || []).filter((rule) => !rule.deletedAt);
export const houseRulesOff = (data, project) => data?.projects?.[project]?.off === true;
/** Whether a rule stays out of a shot where somebody sings or speaks. */
export const leavesOutSpeech = (rule) => rule.tags.includes(SILENT_TAG);

/** The enabled rules for one `kind` of render, `'still'` or `'clip'`. */
export const enabledRules = (data, kind) => liveRules(data).filter((rule) => rule.enabled && (rule.appliesTo === 'both' || rule.appliesTo === kind));

/** A sent prompt without the rules PortOS added to it, so a take made from another take gets the rules as they are now. */
export function withoutAddedHouseRules(prompt, promptAdditions) {
  const added = Array.isArray(promptAdditions) ? promptAdditions.find((item) => item?.id === HOUSE_RULES_ADDITION_ID)?.text : null;
  return added && typeof prompt === 'string' ? prompt.replace(`\n\n${added}`, () => '') : prompt;
}

/** The newer of two records by `updatedAt`; equal stamps settle the same way on both machines. */
function newer(local, remote) {
  if (!local) return remote;
  if (compareNewerWins(remote.updatedAt, local.updatedAt)) return remote;
  if (remote.updatedAt !== local.updatedAt) return local;
  return canonicalStringify(remote) > canonicalStringify(local) ? remote : local;
}

/** Another machine's rules merged in: last write wins per rule and per project, and a dismissal is never undone. */
export function mergeProductionRules(local, remote) {
  const theirs = isPlainObject(remote) ? remote : {};
  const rules = new Map((local?.rules || []).map((rule) => [rule.id, rule]));
  for (const rule of Array.isArray(theirs.rules) ? theirs.rules : []) {
    if (typeof rule?.id === 'string' && typeof rule.text === 'string' && Array.isArray(rule.tags)) rules.set(rule.id, newer(rules.get(rule.id), rule));
  }
  const projects = { ...(local?.projects || {}) };
  for (const [key, entry] of Object.entries(isPlainObject(theirs.projects) ? theirs.projects : {})) {
    if (isPlainObject(entry)) projects[key] = newer(projects[key], entry);
  }
  // Dismissed on both machines: the first date stands, so both keep the same one.
  const dismissed = { ...(isPlainObject(theirs.dismissed) ? theirs.dismissed : {}) };
  for (const [reason, at] of Object.entries(local?.dismissed || {})) if (!(dismissed[reason] < at)) dismissed[reason] = at;
  const merged = {
    // A machine that adds a rule keeps its order; ids it never saw go in by age.
    rules: [...rules.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id)),
    dismissed,
    projects,
  };
  return { merged, changed: canonicalStringify(merged) !== canonicalStringify({ ...emptyProductionRules(), ...local }) };
}
