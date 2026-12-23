/** Request schemas for take reasons and house rules. */
import { z } from '../schema/index.js';
import { HOUSE_RULE_PROJECT_KINDS, RULE_APPLIES_TO, RULE_SOURCES, RULE_TEXT_MAX } from './houseRules.js';
import { TAKE_REASONS, normalizeTakeReasons } from './takeReasons.js';

export const takeReasonIdSchema = z.enum(TAKE_REASONS.map(({ id }) => id));
export const takeReasonsSchema = z.array(takeReasonIdSchema).max(TAKE_REASONS.length).transform(normalizeTakeReasons);

const ruleFields = {
  text: z.string().trim().min(1).max(RULE_TEXT_MAX),
  appliesTo: z.enum(RULE_APPLIES_TO),
  // Free labels, except `silent`: leave the rule out of a shot where somebody sings or speaks.
  tags: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(8).transform((tags) => [...new Set(tags)]),
  enabled: z.boolean(),
};
export const productionRuleCreateSchema = z.object({
  text: ruleFields.text,
  appliesTo: ruleFields.appliesTo.default('both'),
  tags: ruleFields.tags.default([]),
  enabled: ruleFields.enabled.default(true),
  // The settings page says `owner`; a caller that says nothing is an agent.
  source: z.object({ by: z.enum(RULE_SOURCES), reason: takeReasonIdSchema.nullable().default(null) }).strict().default({ by: 'agent', reason: null }),
}).strict();
export const productionRuleUpdateSchema = z.object(ruleFields).partial().strict().refine((patch) => Object.keys(patch).length > 0, 'Nothing to change');
export const productionRuleIdSchema = z.object({ id: z.string().uuid() });
export const ruleSuggestionReasonSchema = z.object({ reason: takeReasonIdSchema });
export const houseRuleProjectSchema = z.object({ kind: z.enum(HOUSE_RULE_PROJECT_KINDS), id: z.string().regex(/^[\w-]{1,200}$/) });
export const houseRuleProjectSwitchSchema = z.object({ off: z.boolean() }).strict();
