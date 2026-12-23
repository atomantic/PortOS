/**
 * FableLoom editorial context: dependency/snapshot fingerprints, prompt
 * budgeting and the cast-integrity digest. Split from editorial.js.
 */

import { asArray } from '../../lib/arrayUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { describeGraphForPrompt } from '../../lib/fableLoom/fableLoomGraph.js';
import { describeStoryOutlineForPrompt } from '../../lib/fableLoom/fableLoomOutline.js';
import { buildLoomPlaythroughPromptDigest } from '../../lib/fableLoom/fableLoomPlaytest.js';
import { CHARS_PER_TOKEN, usableInputTokens } from '../../lib/contextBudget.js';
import { buildCastIntegrityReport } from '../../lib/characterIntegrity.js';
import { renderCastIntegrity } from '../../lib/castIntegrityPrompt.js';
import { renderStoryCanonDigest } from '../../lib/universe/universePromptRenderers.js';
import { renderSeriesDesign } from '../../lib/story/storyArc.js';
import { buildPrompt } from '../promptService.js';
import { resolveStageContext } from '../stageRunner.js';
import { findLinkedUniverse } from './linkedRecords.js';
import { listVoiceProfiles } from '../voice/profiles.js';
import { isNonBlankStr } from '../../lib/textUtils.js';

const EDITORIAL_PROMPT_HARD_MAX_CHARS = 1_000_000;
const EDITORIAL_OUTPUT_RESERVE_TOKENS = 8_000;
// The cast-integrity block is CARVED OUT of the editorial prompt budget, never
// added beside it (#6415): whatever it uses is subtracted from what the
// playthrough digest is offered, so the total rendered prompt is bounded
// exactly as it was before. One short line per cast member is all it needs.
const EDITORIAL_CAST_INTEGRITY_BUDGET_SHARE = 0.02;
const EDITORIAL_CAST_INTEGRITY_MIN_CHARS = 400;

export const llmOptions = ({ providerId, model, effort } = {}, source) => ({
  source,
  returnsJson: true,
  // The complete path trace is budgeted against this exact resolved route.
  // A smaller proactive/runtime fallback could silently exceed its context.
  allowFallback: false,
  ...(providerId ? { providerOverride: providerId } : {}),
  ...(model ? { modelOverride: model } : {}),
  ...(effort ? { effortOverride: effort } : {}),
});


export const storyContext = (loom) => [
  `Story: ${loom.name}`,
  loom.logline ? `Logline: ${loom.logline}` : '',
  loom.premise ? `Premise: ${loom.premise}` : '',
  loom.styleNotes ? `Style: ${loom.styleNotes}` : '',
  `Audience participation mode: ${loom.participationMode || 'protagonist'}`,
  loom.audienceCommunicationMedium
    ? `Audience communication medium: ${loom.audienceCommunicationMedium}`
    : '',
  loom.protagonistCharacterId
    ? `Canonical protagonist id: ${loom.protagonistCharacterId}`
    : '',
  loom.protagonistWardrobeId
    ? `Canonical protagonist wardrobe id: ${loom.protagonistWardrobeId}`
    : '',
  renderSeriesDesign(loom.seriesPlan?.seriesDesign),
].filter(Boolean).join('\n');

const withoutTemporalMetadata = (value) => {
  if (Array.isArray(value)) return value.map(withoutTemporalMetadata);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['createdAt', 'updatedAt'].includes(key))
    .map(([key, item]) => [key, withoutTemporalMetadata(item)]));
};

export const editorialDependencyFingerprint = ({ universe, voiceProfiles, canonDigest }) => JSON.stringify({
  canonDigest,
  continuityUniverse: universe ? withoutTemporalMetadata({
    characters: universe.characters,
    places: universe.places,
    objects: universe.objects,
  }) : null,
  voiceProfiles: asArray(voiceProfiles).map((profile) => ({
    id: profile.id,
    version: profile.version,
    binding: profile.binding,
    approval: profile.approval,
    engine: profile.engine,
    modelRevision: profile.modelRevision,
  })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
});

export const loadEditorialDependencies = async (loom, {
  getUniverseFn,
  listVoiceProfilesFn = listVoiceProfiles,
} = {}) => {
  const [universe, voiceProfiles] = await Promise.all([
    loom.universeId ? findLinkedUniverse(loom.universeId, getUniverseFn) : null,
    listVoiceProfilesFn(),
  ]);
  return {
    universe,
    voiceProfiles,
    // Same composer the generation stages use, so the editor reviews a story
    // against the SAME authored psychology the writer was given — a reviewer
    // that can't see the Lie can't tell a broken arc from an intended one.
    //
    // The reveal gate is OFF here on purpose (#6426). The editorial pass is a
    // read-only author-side critique whose whole job includes catching a
    // premature reveal; a reviewer handed the masked view cannot tell concealed
    // history from history the story never had. storyBible.js makes the same
    // call for its editorial checks ("NOT by the editorial checks — they get
    // full canon"). Generation stages keep the gate on via the default.
    canonDigest: universe
      ? renderStoryCanonDigest(universe, {
        protagonistCharacterId: loom.protagonistCharacterId,
        respectRevealGates: false,
      })
      : '',
  };
};

export const assertEditorialDependenciesUnchanged = (current, fingerprint, { code, message }) => {
  if (editorialDependencyFingerprint(current) !== fingerprint) {
    throw new ServerError(message, { status: 409, code });
  }
};

export const seriesPlanDigest = (loom) => JSON.stringify({
  ...(Object.hasOwn(loom.seriesPlan || {}, 'seriesDesign')
    ? { seriesDesign: loom.seriesPlan.seriesDesign }
    : {}),
  storyArc: loom.seriesPlan?.storyArc || '',
  plotPoints: asArray(loom.seriesPlan?.plotPoints),
  sideQuests: asArray(loom.seriesPlan?.sideQuests),
  deliveryOptions: loom.seriesPlan?.deliveryOptions || null,
  interEpisodeVoicemails: asArray(loom.seriesPlan?.interEpisodeVoicemails),
  nextSeasonTeaser: loom.seriesPlan?.nextSeasonTeaser || null,
  episodes: asArray(loom.episodes).map((episode) => ({
    id: episode.id,
    number: episode.number,
    title: episode.title,
    synopsis: episode.synopsis || '',
    storyOutline: episode.storyOutline
      ? describeStoryOutlineForPrompt(episode.storyOutline)
      : '(missing)',
  })),
}, null, 2);

export const exactGraphIdContract = (episode) => asArray(episode.nodes).flatMap((node) => (
  asArray(node.transitions).map((transition) => (
    `transition=${transition.id} sourceNode=${node.id} targetNode=${transition.targetNodeId}`
  ))
)).join('\n');

export const teleplayDigest = (loom) => asArray(loom.episodes).map((episode) => [
  `## Episode ${episode.number}: ${episode.title || 'Untitled'}`,
  `Episode id: ${episode.id}`,
  episode.synopsis ? `Synopsis: ${episode.synopsis}` : '',
  episode.storyOutline
    ? `Beat outline:\n${describeStoryOutlineForPrompt(episode.storyOutline)}`
    : 'Beat outline: (missing)',
  episode.nodes.length
    // Whole-series editing and approval need each scene's payoff, not just its
    // opening. The rendered-prompt budget below rejects oversized inputs.
    ? describeGraphForPrompt(episode, { proseLimit: Infinity, participationMode: loom.participationMode })
    : '(no expanded teleplay scenes)',
  episode.nodes.length
    ? `Exact graph ids for patches (copy verbatim):\n${exactGraphIdContract(episode) || '(no transitions)'}`
    : '',
].filter(Boolean).join('\n')).join('\n\n');

// Whole-record writes must conflict on every semantic persisted field. Only
// timestamps are excluded: they can change without changing the story input.
export const editorialFingerprint = (loom) => {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...semantic } = loom || {};
  return JSON.stringify(semantic);
};

export const assertEditorialSnapshotUnchanged = (current, fingerprint, { code, message }) => {
  if (editorialFingerprint(current) !== fingerprint) {
    throw new ServerError(message, { status: 409, code });
  }
};

export const editorialPromptBudgetChars = (contextWindow) => Math.min(
  EDITORIAL_PROMPT_HARD_MAX_CHARS,
  usableInputTokens({
    contextWindow,
    outputReserveTokens: EDITORIAL_OUTPUT_RESERVE_TOKENS,
  }) * CHARS_PER_TOKEN,
);

export const editorialPromptCharacterCount = (variables) => Object.values(variables).reduce((total, value) => (
    total + (typeof value === 'string' ? value.length : 0)
  ), 0);

export const assertEditorialPromptBudget = (variables, maxChars = EDITORIAL_PROMPT_HARD_MAX_CHARS) => {
  const characterCount = editorialPromptCharacterCount(variables);
  if (characterCount > maxChars) {
    throw new ServerError(
      `This story needs ${characterCount.toLocaleString()} prompt characters, above the selected model's ${maxChars.toLocaleString()}-character single-editor limit. Shorten the series, choose a larger-context model, or review it in smaller sections.`,
      { status: 413, code: 'FABLELOOM_EDITORIAL_CONTEXT_TOO_LARGE' },
    );
  }
  return variables;
};

export const withCompletePlaythroughDigest = ({ loom, report, variables, maxPromptChars }) => {
  const digest = buildLoomPlaythroughPromptDigest(loom, report, { maxChars: maxPromptChars });
  if (!digest.complete) {
    throw new ServerError(
      `The selected model can hold ${digest.includedVariationCount}/${digest.totalVariationCount} complete playthrough variations after the story context. No paths were silently omitted. Choose a larger-context model or review a smaller series.`,
      { status: 413, code: 'FABLELOOM_PLAYTHROUGH_CONTEXT_TOO_LARGE' },
    );
  }
  return { ...variables, playthroughDigest: digest.text };
};

export const renderEditorialPrompt = async (
  stage,
  variables,
  maxPromptChars,
  { buildPromptFn = buildPrompt } = {},
) => {
  const prompt = await buildPromptFn(stage, variables);
  assertEditorialPromptBudget({ renderedPrompt: prompt }, maxPromptChars);
  return prompt;
};

export const resolveEditorialPromptBudgetChars = async (stage, route, source) => {
  const { contextWindow } = await resolveStageContext(stage, llmOptions(route, source));
  return editorialPromptBudgetChars(contextWindow);
};

// ---------- cast integrity (#6415) ----------

/**
 * The characters this story actually stages: the canonical protagonist, every
 * scene visual binding, and every interaction-window speaker.
 *
 * Scoping matters because the integrity block is BINDING on the editor. A
 * universe holds every character its author ever wrote; measuring all of them
 * would hand the editor rulings about people this loom never puts on screen,
 * and spend the block's budget saying so.
 */
export const loomCastCharacterIds = (loom) => {
  const ids = new Set();
  if (isNonBlankStr(loom?.protagonistCharacterId)) ids.add(loom.protagonistCharacterId);
  for (const episode of asArray(loom?.episodes)) {
    for (const node of asArray(episode.nodes)) {
      for (const appearance of asArray(node.visualCanon?.characterAppearances)) {
        if (isNonBlankStr(appearance?.characterId)) ids.add(appearance.characterId);
      }
      if (isNonBlankStr(node.interactionWindow?.protagonistCharacterId)) {
        ids.add(node.interactionWindow.protagonistCharacterId);
      }
    }
  }
  return ids;
};

/**
 * The deterministic cast-integrity report for this loom. ZERO provider calls —
 * it runs wherever the other deterministic diagnostics do.
 *
 * A loom with no visual bindings yet stages nobody, and reporting "(no cast)"
 * there would silently exempt exactly the early stories that most need the
 * ruling. So an unbound loom falls back to the linked universe's cast: it is
 * the only cast the story can be about, and the editor already receives that
 * same canon in full.
 */
export const loomCastIntegrityReport = (loom, universe) => {
  const cast = asArray(universe?.characters);
  const staged = loomCastCharacterIds(loom);
  const scoped = cast.filter((character) => staged.has(character?.id));
  return buildCastIntegrityReport(scoped.length ? scoped : cast);
};

export const castIntegrityBudgetChars = (maxPromptChars) => Math.min(
  maxPromptChars,
  Math.max(
    EDITORIAL_CAST_INTEGRITY_MIN_CHARS,
    Math.floor(maxPromptChars * EDITORIAL_CAST_INTEGRITY_BUDGET_SHARE),
  ),
);

/** The prompt block, in the editor's own budget terms. */
export const renderLoomCastIntegrity = (report, maxPromptChars) => renderCastIntegrity(report, {
  maxChars: castIntegrityBudgetChars(maxPromptChars),
  castLabel: 'story-linked',
  budgetLabel: 'editorial prompt budget',
});

