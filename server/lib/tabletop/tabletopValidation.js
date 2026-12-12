/**
 * Zod schemas for the `/api/tabletop` routes: game records, components, rulebook sections, renders and the AI writer.
 *
 * Limits and the kind/status alphabets come from `tabletopTemplates.js`, so the
 * door check, the sanitizer and the client form share one set of numbers.
 */

import { z } from '../schema/index.js';
import { DECK_KINDS } from '../deckTemplates.js';
import { llmRoutePinSchema } from '../llmRoutePin.js';
import {
  TABLETOP_COMPONENT_KINDS, TABLETOP_FORMATS, TABLETOP_ITEM_STATUSES, TABLETOP_LIMITS as L,
  TABLETOP_SIZE_MM_MAX, TABLETOP_SIZE_MM_MIN,
} from './tabletopTemplates.js';
import {
  TABLETOP_CMPS, TABLETOP_RULES_LIMITS as R, TABLETOP_RULES_VERSION, TABLETOP_WHO, TABLETOP_WINNER_RULES,
  TABLETOP_ZONE_OWNERS, TABLETOP_ZONE_VISIBILITIES,
} from './tabletopRules.js';

const text = (max) => z.string().trim().max(max);
const nullableInt = (max) => z.number().int().min(1).max(max).nullable();

const playersSchema = z.object({
  min: nullableInt(L.PLAYERS_MAX),
  max: nullableInt(L.PLAYERS_MAX),
}).strict().refine((p) => p.min == null || p.max == null || p.min <= p.max, {
  message: 'minimum players must not exceed maximum players',
});

const sizeEdge = z.number().min(TABLETOP_SIZE_MM_MIN).max(TABLETOP_SIZE_MM_MAX);
const sizeSchema = z.object({ widthMm: sizeEdge, heightMm: sizeEdge }).strict();

const renderPinValue = z.string().trim().max(64).nullable();

export const tabletopCreateSchema = z.object({
  name: text(L.NAME_MAX).min(1),
  pitch: text(L.PITCH_MAX).optional(),
  format: z.enum(TABLETOP_FORMATS).optional(),
}).strict();

export const tabletopUpdateSchema = z.object({
  name: text(L.NAME_MAX).min(1).optional(),
  format: z.enum(TABLETOP_FORMATS).optional(),
  pitch: text(L.PITCH_MAX).optional(),
  theme: text(L.STYLE_MAX).optional(),
  artStyle: text(L.STYLE_MAX).optional(),
  players: playersSchema.optional(),
  playTimeMinutes: nullableInt(L.PLAY_TIME_MAX).optional(),
  minAge: nullableInt(L.AGE_MAX).optional(),
  imageMode: renderPinValue.optional(),
  imageModelId: renderPinValue.optional(),
  writerLlm: llmRoutePinSchema.nullable().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, {
  message: 'at least one field is required',
});

const componentFields = {
  kind: z.enum(TABLETOP_COMPONENT_KINDS),
  name: text(L.COMPONENT_NAME_MAX).min(1),
  group: text(L.COMPONENT_GROUP_MAX),
  quantity: z.number().int().min(1).max(L.COMPONENT_QUANTITY_MAX),
  text: text(L.COMPONENT_TEXT_MAX),
  notes: text(L.COMPONENT_NOTES_MAX),
  prompt: text(L.COMPONENT_PROMPT_MAX),
  size: sizeSchema.nullable(),
  status: z.enum(TABLETOP_ITEM_STATUSES),
  // Card kind only: this card is the back of its group's cards (see tabletopCardBackFor).
  cardBack: z.boolean(),
};

const componentCreateSchema = z.object({
  ...componentFields,
  group: componentFields.group.optional(),
  quantity: componentFields.quantity.optional(),
  text: componentFields.text.optional(),
  notes: componentFields.notes.optional(),
  prompt: componentFields.prompt.optional(),
  size: componentFields.size.optional(),
  status: componentFields.status.optional(),
  cardBack: componentFields.cardBack.optional(),
}).strict();

export const tabletopComponentsCreateSchema = z.object({
  components: z.array(componentCreateSchema).min(1).max(L.COMPONENTS_PER_REQUEST_MAX),
}).strict();

export const tabletopComponentUpdateSchema = z.object(componentFields).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: 'at least one field is required' });

const sectionCreateSchema = z.object({
  title: text(L.SECTION_TITLE_MAX).min(1),
  body: text(L.SECTION_BODY_MAX).optional(),
  status: z.enum(TABLETOP_ITEM_STATUSES).optional(),
}).strict();

export const tabletopSectionsCreateSchema = z.object({
  sections: z.array(sectionCreateSchema).min(1).max(L.SECTIONS_MAX),
}).strict();

export const tabletopSectionUpdateSchema = z.object({
  title: text(L.SECTION_TITLE_MAX).min(1),
  body: text(L.SECTION_BODY_MAX),
  status: z.enum(TABLETOP_ITEM_STATUSES),
  // Move the section to this zero-based position in the rulebook.
  position: z.number().int().min(0).max(L.SECTIONS_MAX),
}).partial().strict().refine((patch) => Object.keys(patch).length > 0, {
  message: 'at least one field is required',
});

const itemIdSchema = z.string().trim().min(1).max(80);

export const tabletopRenderSchema = z.object({
  componentIds: z.array(itemIdSchema).max(L.COMPONENTS_MAX).optional(),
  onlyMissing: z.boolean().optional(),
  mode: z.string().trim().max(32).optional(),
  model: z.string().trim().max(200).optional(),
}).strict();

// ── Rules spec (the grammar is documented in tabletopRules.js) ─────────────

const ruleId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const ruleName = z.string().trim().min(1).max(R.NAME_MAX);
const ruleNumber = z.number().min(-R.VALUE_MAX).max(R.VALUE_MAX);
const who = z.enum(TABLETOP_WHO);
const times = ruleNumber.optional();

const ruleValueSchema = z.union([
  ruleNumber,
  z.object({ var: z.enum(['roll', 'round']), times }).strict(),
  z.object({ resource: ruleId, who: who.optional(), times }).strict(),
  z.object({ count: ruleId, who: who.optional(), times }).strict(),
]);

const ruleConditionSchema = z.lazy(() => z.union([
  z.object({ left: ruleValueSchema, cmp: z.enum(TABLETOP_CMPS), right: ruleValueSchema }).strict(),
  z.object({ all: z.array(ruleConditionSchema).min(1).max(R.CONDITIONS_MAX) }).strict(),
  z.object({ any: z.array(ruleConditionSchema).min(1).max(R.CONDITIONS_MAX) }).strict(),
  z.object({ not: ruleConditionSchema }).strict(),
]));

const effects = () => z.array(ruleEffectSchema).max(R.EFFECTS_MAX);
const effectBase = { who: who.optional() };
const ruleEffectSchema = z.lazy(() => z.discriminatedUnion('op', [
  z.object({ ...effectBase, op: z.literal('move'), from: ruleId, to: ruleId, count: ruleValueSchema.optional(), toWho: who.optional() }).strict(),
  z.object({ ...effectBase, op: z.literal('shuffle'), zone: ruleId }).strict(),
  z.object({ ...effectBase, op: z.literal('fill'), zone: ruleId, group: z.string().trim().min(1).max(L.COMPONENT_GROUP_MAX).optional(), componentIds: z.array(z.string().min(1).max(80)).min(1).max(R.CARDS_MAX).optional() })
    .strict().refine((e) => Boolean(e.group) !== Boolean(e.componentIds), { message: 'fill takes either group or componentIds' }),
  z.object({ ...effectBase, op: z.literal('gain'), resource: ruleId, amount: ruleValueSchema }).strict(),
  z.object({ ...effectBase, op: z.literal('set'), resource: ruleId, amount: ruleValueSchema }).strict(),
  z.object({ ...effectBase, op: z.literal('roll'), sides: z.number().int().min(2).max(R.DICE_SIDES_MAX).optional(), count: z.number().int().min(1).max(R.DICE_COUNT_MAX).optional() }).strict(),
  z.object({ ...effectBase, op: z.literal('if'), when: ruleConditionSchema, then: effects().optional(), else: effects().optional() }).strict(),
  z.object({ ...effectBase, op: z.literal('endTurn') }).strict(),
  z.object({ ...effectBase, op: z.literal('endGame'), winner: z.enum(TABLETOP_WINNER_RULES).optional() }).strict(),
]));

const ruleCostSchema = z.array(z.object({ resource: ruleId, amount: z.number().min(0).max(R.VALUE_MAX) }).strict()).max(R.RESOURCES_MAX);

export const tabletopRulesSchema = z.object({
  version: z.literal(TABLETOP_RULES_VERSION),
  resources: z.array(z.object({
    id: ruleId, name: ruleName, initial: ruleNumber, min: ruleNumber.nullable(), max: ruleNumber.nullable(),
  }).strict()).max(R.RESOURCES_MAX),
  zones: z.array(z.object({
    id: ruleId,
    name: ruleName,
    owner: z.enum(TABLETOP_ZONE_OWNERS),
    visibility: z.enum(TABLETOP_ZONE_VISIBILITIES),
    refillFrom: ruleId.nullable(),
  }).strict()).max(R.ZONES_MAX),
  setup: effects(),
  turn: z.object({
    phases: z.array(z.object({
      id: ruleId,
      name: ruleName,
      start: effects(),
      // Action ids, plus "pass" to let the player end the phase early.
      actions: z.array(ruleId).max(R.ACTIONS_MAX + 1),
      limit: z.number().int().min(1).max(R.COUNT_MAX).nullable(),
    }).strict()).min(1).max(R.PHASES_MAX),
  }).strict(),
  actions: z.array(z.object({
    id: ruleId,
    name: ruleName,
    play: z.object({ from: ruleId, to: ruleId }).strict().nullable(),
    cost: ruleCostSchema,
    requires: ruleConditionSchema.nullable(),
    effects: effects(),
    limitPerTurn: z.number().int().min(1).max(R.COUNT_MAX).nullable(),
  }).strict().refine((action) => action.id !== 'pass', { message: '"pass" is reserved for ending a phase' })).max(R.ACTIONS_MAX),
  cards: z.array(z.object({
    componentId: z.string().min(1).max(80),
    cost: ruleCostSchema,
    requires: ruleConditionSchema.nullable(),
    effects: effects(),
  }).strict()).max(R.CARDS_MAX),
  end: z.object({
    maxRounds: z.number().int().min(1).max(R.MAX_ROUNDS_MAX),
    scoreResource: ruleId.nullable(),
    lowestWins: z.boolean(),
    triggers: z.array(z.object({ when: ruleConditionSchema, winner: z.enum(TABLETOP_WINNER_RULES), finishRound: z.boolean().optional() }).strict()).max(R.CONDITIONS_MAX),
  }).strict(),
}).strict().refine((rules) => JSON.stringify(rules).length <= R.SPEC_CHARS_MAX, {
  message: `the rules spec is larger than ${R.SPEC_CHARS_MAX} characters`,
});

// `rules: null` clears the spec.
export const tabletopRulesUpdateSchema = z.object({ rules: tabletopRulesSchema.nullable() }).strict();

// What the AI writer drafts: new components (optionally of one kind), new
// rulebook sections, or a whole rules spec. Drafts come back as proposals for the designer to curate;
// nothing is written to the game until they add the ones they want.
export const TABLETOP_WRITER_TARGETS = Object.freeze(['components', 'rulebook', 'rules']);

export const tabletopWriterSchema = z.object({
  target: z.enum(TABLETOP_WRITER_TARGETS),
  kind: z.enum(TABLETOP_COMPONENT_KINDS).optional(),
  request: text(L.WRITER_REQUEST_MAX).min(1),
  ...llmRoutePinSchema.shape,
}).strict();

// Seed cards from a deck: a Decks record (`deckId`, art and backs carried
// over) or a standard roster with no art yet (`roster`). Re-importing a deck
// refreshes the cards it imported before.
export const tabletopImportDeckSchema = z.object({
  deckId: z.string().trim().min(1).max(80).optional(),
  roster: z.enum(DECK_KINDS).optional(),
  approvedOnly: z.boolean().optional(),
}).strict().refine((b) => Boolean(b.deckId) !== Boolean(b.roster), { message: 'give either deckId or roster' });

export const tabletopParams = z.object({ id: itemIdSchema }).strict();
export const tabletopComponentParams = z.object({ id: itemIdSchema, componentId: itemIdSchema }).strict();
export const tabletopSectionParams = z.object({ id: itemIdSchema, sectionId: itemIdSchema }).strict();
