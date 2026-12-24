/**
 * Tabletop AI writer: drafts board game components, rulebook sections or a machine-playable rules spec as proposals the designer curates before adding.
 *
 * Runs only on a direct user action with the provider/model the user picked
 * (or the game's saved writer pin). Nothing is written to the game's
 * components or rulebook here — the response carries proposals, and the
 * client adds the ones the designer keeps through the normal create routes.
 * The exact text sent is built once (`buildTabletopWriterRequest`) and
 * returned both by the preview route and alongside the proposals, with every
 * block PortOS added listed as a labelled addition (#11317).
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../lib/navManifest.js';
import { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } from '../../lib/creative/creativeLatitude.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { resolveLlmRoutePin } from '../../lib/llmRoutePin.js';
import {
  isTabletopCardBack, TABLETOP_COMPONENT_KINDS, TABLETOP_COMPONENT_KIND_LABELS, TABLETOP_FORMAT, TABLETOP_ITEM_STATUS,
  TABLETOP_LIMITS as L, TABLETOP_SIZE_MM_MAX, TABLETOP_SIZE_MM_MIN, tabletopKindLabel,
} from '../../lib/tabletop/tabletopTemplates.js';
import { checkTabletopRules, TABLETOP_RULES_GRAMMAR } from '../../lib/tabletop/tabletopRules.js';
import { tabletopRulesSchema } from '../../lib/tabletop/tabletopValidation.js';
import { appendWriterHistory, requireTabletopGame } from './records.js';
import { assertTextFitsKnownWindow } from '../promptRunner/windowCheck.js';

const promptRunner = () => import('../promptRunner.js');

// The game context the model needs to stay consistent with what already
// exists: the pitch, the table facts, and a compact roster of current
// components and rulebook section titles (bodies are omitted to bound size).
// A card game has no board; the writer must not invent one, and its "board"
// kind means the play mat or table layout.
const formatLine = (game) => (game.format === TABLETOP_FORMAT.CARD
  ? 'FORMAT: Card game. There is no game board: the cards are the game. A component of kind "board" is the play mat or table layout that shows where cards go during play; propose one only if the game needs a fixed layout.'
  : 'FORMAT: Board game.');
const rosterKind = (c) => (isTabletopCardBack(c) ? 'card back' : c.kind);

// Component printed text is shortened in the roster; the heading says so, so
// the model never reads a cut sentence as the real card text. Rulebook bodies
// are never shortened (AGENTS.md: send model input as written).
const ROSTER_TEXT_CHARS = 160;
const RULES_COMPONENT_TEXT_CHARS = 300;
const componentsHeading = (count, chars) => `COMPONENTS (${count}; printed text shortened to ${chars} characters)`;

function gameContext(game) {
  const facts = [
    game.theme && `Theme: ${game.theme}`,
    game.players.min || game.players.max ? `Players: ${game.players.min ?? '?'}–${game.players.max ?? '?'}` : '',
    game.playTimeMinutes ? `Play time: ${game.playTimeMinutes} minutes` : '',
    game.minAge ? `Ages: ${game.minAge}+` : '',
    game.artStyle && `Art style: ${game.artStyle}`,
  ].filter(Boolean);
  const roster = game.components.map((c) => `- [${rosterKind(c)}] ${c.name}${c.group ? ` (${c.group})` : ''} ×${c.quantity}${c.text ? `: ${c.text.slice(0, ROSTER_TEXT_CHARS)}` : ''}`);
  const sections = game.rulebook.map((s) => `- ${s.title}`);
  return [
    `GAME: ${game.name}`,
    formatLine(game),
    game.pitch ? `PITCH:\n${game.pitch}` : 'PITCH: (none yet)',
    facts.length ? `FACTS:\n${facts.join('\n')}` : '',
    `EXISTING ${componentsHeading(game.components.length, ROSTER_TEXT_CHARS)}:\n${roster.join('\n') || '(none yet)'}`,
    `EXISTING RULEBOOK SECTIONS (${game.rulebook.length}):\n${sections.join('\n') || '(none yet)'}`,
  ].filter(Boolean).join('\n\n');
}

// Rulebook bodies are what a rules spec is translated from, so the rules
// target carries every section body whole, plus every component's id so card
// rules and fills can reference them.
function rulesContext(game) {
  const components = game.components.map((c) => `- id "${c.id}" [${rosterKind(c)}] ${c.name}${c.group ? ` group "${c.group}"` : ''} ×${c.quantity}${c.text ? `: ${c.text.slice(0, RULES_COMPONENT_TEXT_CHARS)}` : ''}`);
  const rulebook = game.rulebook.map((s) => `## ${s.title}\n${s.body}`).join('\n\n');
  return [
    `GAME: ${game.name}`,
    formatLine(game),
    game.pitch ? `PITCH:\n${game.pitch}` : '',
    game.players.min || game.players.max ? `PLAYERS: ${game.players.min ?? '?'}–${game.players.max ?? '?'}` : '',
    `${componentsHeading(game.components.length, RULES_COMPONENT_TEXT_CHARS)}:\n${components.join('\n') || '(none yet)'}`,
    `RULEBOOK:\n${rulebook || '(none yet)'}`,
    game.rules ? `CURRENT RULES SPEC (revise it rather than starting over unless asked):\n${JSON.stringify(game.rules)}` : '',
  ].filter(Boolean).join('\n\n');
}

function outputContract(target, kind) {
  if (target === 'rules') {
    return `${TABLETOP_RULES_GRAMMAR}

Return ONLY valid JSON of the shape {"rules": <spec>}. Every field shown in the grammar is required (use [] and null where empty). Model the rulebook as closely as the grammar allows; where a rule cannot be expressed, approximate it and keep the game playable.`;
  }
  if (target === 'rulebook') {
    return `Return ONLY valid JSON of the shape {"sections":[{"title":"...","body":"..."}]}.
Each body is the full rulebook text for that section in Markdown, written for players. Do not repeat sections that already exist unless the request asks you to rewrite them. At most ${L.SECTIONS_MAX} sections.`;
  }
  const kinds = kind ? `"${kind}"` : TABLETOP_COMPONENT_KINDS.map((k) => `"${k}"`).join(' | ');
  return `Return ONLY valid JSON of the shape {"components":[{"kind":${kinds},"name":"...","group":"...","quantity":1,"text":"...","prompt":"...","widthMm":63,"heightMm":88}]}.
- "group" names the deck or set the component belongs to (for example "Event deck"), or "".
- "text" is the exact text printed on the component (card rules text, flavor, labels), or "".
- "prompt" describes the ARTWORK only, for an image model: subject, composition, mood. Never put printed text in it.
- widthMm/heightMm are the physical trim in millimetres (${TABLETOP_SIZE_MM_MIN}–${TABLETOP_SIZE_MM_MAX}); omit them to use the kind's standard size.
- Distinct components get distinct entries; identical copies use "quantity". At most ${L.COMPONENTS_PER_REQUEST_MAX} entries.${kind ? `\n- Every entry is a ${TABLETOP_COMPONENT_KIND_LABELS[kind].toLowerCase()} (kind "${kind}").` : ''}`;
}

function writerInstructions(target, kind, format) {
  const card = format === TABLETOP_FORMAT.CARD;
  const gameKind = card ? 'card game' : 'board game';
  if (target === 'rules') {
    return `You are turning a tabletop ${gameKind}'s rulebook into a machine-playable rules spec, so the game can be played on a computer and balance-tested by bots.`;
  }
  const allKinds = card
    ? 'physical components (cards first; a play mat, tokens, dice, box faces or other bits only where the game needs them)'
    : 'physical components (board, cards, pieces, tokens, dice, box faces, other bits)';
  const what = target === 'rulebook'
    ? 'rulebook sections'
    : kind ? `${tabletopKindLabel(kind, format).toLowerCase()} components` : allKinds;
  return `You are co-designing a tabletop ${gameKind}. Draft new ${what} for the game below, consistent with its pitch and with the components and rules that already exist.`;
}

/**
 * The exact text the writer sends, plus the labelled blocks PortOS added
 * around the user's request. Shared by the preview route and the run.
 */
export function buildTabletopWriterRequest(game, { target, kind = null, request }) {
  const instructions = writerInstructions(target, kind, game.format);
  const context = target === 'rules' ? rulesContext(game) : gameContext(game);
  const contract = outputContract(target, kind);
  const sentPrompt = withCreativeLatitude(`${instructions}

${context}

DESIGNER REQUEST:
${request}

${contract}`);
  const promptAdditions = [
    CREATIVE_LATITUDE_ADDITION,
    { id: 'tabletop-writer-instructions', label: 'Writer instructions', text: instructions },
    { id: 'tabletop-game-context', label: 'Game context', text: context },
    { id: 'tabletop-output-contract', label: 'Output format', text: contract },
  ];
  return { sentPrompt, promptAdditions };
}

const clampText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const sizeEdge = (v) => (Number.isFinite(v) && v >= TABLETOP_SIZE_MM_MIN && v <= TABLETOP_SIZE_MM_MAX ? v : null);

/** Shape the model's components into create-route inputs; entries without a valid kind or name are dropped. */
export function normalizeProposedComponents(raw, kind = null) {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const entryKind = kind || entry?.kind;
    const name = clampText(entry?.name, L.COMPONENT_NAME_MAX);
    if (!TABLETOP_COMPONENT_KINDS.includes(entryKind) || !name) return [];
    const widthMm = sizeEdge(Number(entry?.widthMm));
    const heightMm = sizeEdge(Number(entry?.heightMm));
    const quantity = Number(entry?.quantity);
    return [{
      kind: entryKind,
      name,
      group: clampText(entry?.group, L.COMPONENT_GROUP_MAX),
      quantity: Number.isInteger(quantity) && quantity >= 1 ? Math.min(quantity, L.COMPONENT_QUANTITY_MAX) : 1,
      text: clampText(entry?.text, L.COMPONENT_TEXT_MAX),
      prompt: clampText(entry?.prompt, L.COMPONENT_PROMPT_MAX),
      size: widthMm && heightMm ? { widthMm, heightMm } : null,
      status: TABLETOP_ITEM_STATUS.DRAFT,
    }];
  }).slice(0, L.COMPONENTS_PER_REQUEST_MAX);
}

/** Shape the model's sections into create-route inputs; untitled entries are dropped. */
export function normalizeProposedSections(raw) {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const title = clampText(entry?.title, L.SECTION_TITLE_MAX);
    if (!title) return [];
    return [{ title, body: clampText(entry?.body, L.SECTION_BODY_MAX), status: TABLETOP_ITEM_STATUS.DRAFT }];
  }).slice(0, L.SECTIONS_MAX);
}

/**
 * A proposed spec plus everything wrong with it. A spec that fails the shape
 * check is still returned (as the model wrote it) so the designer can fix it
 * in the editor instead of losing the draft.
 */
export function proposeRules(raw, game) {
  const parsed = tabletopRulesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 40).map((i) => ({ path: (i.path || []).join('.'), message: i.message, severity: 'error' }));
    return { rules: raw, valid: false, issues };
  }
  return { rules: parsed.data, valid: true, issues: checkTabletopRules(parsed.data, game) };
}

export async function previewTabletopWriter(gameId, input) {
  const game = await requireTabletopGame(gameId);
  return buildTabletopWriterRequest(game, input);
}

/**
 * @returns {Promise<{ components?: object[], sections?: object[], rules?: object, valid?: boolean, issues?: object[], sentPrompt: string, promptAdditions: object[], llm: { providerId: string, model: string|null } }>}
 */
export async function runTabletopWriter(gameId, { target, kind = null, request, providerId, model, effort }) {
  const game = await requireTabletopGame(gameId);
  const route = resolveLlmRoutePin(game.writerLlm, { providerId, model, effort });
  const { resolveProviderAndModel, assertProvider, runPromptThroughProvider } = await promptRunner();
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId: route.providerId, model: route.model });
  assertProvider(provider, { message: `No AI provider is available — add or enable one under ${PROVIDERS_PAGE_BREADCRUMB}`, code: 'NO_PROVIDER' });

  const { sentPrompt, promptAdditions } = buildTabletopWriterRequest(game, { target, kind, request });
  // Refuse rather than cut: the model gets exactly the text the designer sees in the preview.
  await assertTextFitsKnownWindow(provider, selectedModel, sentPrompt, 'Tabletop writer prompt');
  const shapePredicate = {
    rulebook: (o) => o && Array.isArray(o.sections),
    rules: (o) => o && o.rules && typeof o.rules === 'object' && !Array.isArray(o.rules),
    components: (o) => o && Array.isArray(o.components),
  }[target];
  const result = await runPromptThroughProvider({
    provider,
    model: selectedModel ?? undefined,
    effort: route.effort || undefined,
    prompt: sentPrompt,
    source: `tabletop-${{ rulebook: 'rulebook', rules: 'rules', components: 'component' }[target]}-writer`,
    responseSchema: shapePredicate,
  });
  const extracted = extractJson(result.text || '', { shapePredicate });
  if (extracted.value === undefined) {
    throw new ServerError('The model did not return the expected JSON — try again or pick another model', { status: 502, code: 'TABLETOP_WRITER_BAD_JSON' });
  }
  const llm = { providerId: result.provider?.id || provider.id, model: result.model || selectedModel || null };
  const proposals = target === 'rules'
    ? proposeRules(extracted.value.rules, game)
    : target === 'rulebook'
      ? { sections: normalizeProposedSections(extracted.value.sections) }
      : { components: normalizeProposedComponents(extracted.value.components, kind) };
  const proposed = target === 'rules' ? 1 : (proposals.sections || proposals.components).length;
  await appendWriterHistory(gameId, {
    id: `write-${randomUUID()}`,
    target,
    kind,
    request,
    sentPrompt,
    providerId: llm.providerId,
    model: llm.model,
    proposed,
    createdAt: new Date().toISOString(),
  });
  console.log(`🎲 tabletop writer "${game.name}": ${proposed} ${target} proposal(s) via ${llm.providerId}`);
  return { ...proposals, sentPrompt, promptAdditions, llm };
}
