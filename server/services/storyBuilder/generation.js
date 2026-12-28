/**
 * Story Builder — LLM step generation, refinement, and arc-to-issues seeding.
 *
 * Extracted from `storyBuilder.js` (#21780). Each step delegates to the owning
 * universe/series/arcPlanner service and persists the merged output.
 */

import { isDeepStrictEqual } from 'node:util';
import { runStagedLLM } from '../stageRunner.js';
import { getUniverse, mergeInfluencesWithLocks, updateUniverse } from '../universeBuilder.js';
import { expandWorldTemplate } from '../universeBuilderExpand.js';
import { extractPreservedFromDraft, mergeExpandIntoDraft } from '../../lib/universe/universeExpandMerge.js';
import { refineWorldPrompts } from '../universeBuilderRefine.js';
import { refineUniverseCharacter } from '../universeCanon.js';
import { getSeries, updateSeries } from '../pipeline/series.js';
import {
  generateArcOverview, generateArcFromSource, generateReaderMap, refineReaderMap, refineArc,
  commitSeasonsWithRemap, mergeAuthoredArc, collectIssueSourceText, generateSeasonEpisodes,
  commitEpisodesToIssues, ERR_VALIDATION as ARC_ERR_VALIDATION,
} from '../pipeline/arcPlanner.js';
import { isStr, trimTo } from '../../lib/textUtils.js';
import { LOGLINE_MAX, PREMISE_MAX, STYLE_NOTES_MAX } from '../../lib/universe/universeBibleLimits.js';
import { codedError } from '../../lib/codedError.js';
import { getStorySession, ERR_VALIDATION, storyError } from './crud.js';

// ── Seed issues from the arc (issues step) ─────────────────────────────────

/**
 * Generate the per-episode breakdown for the linked series' seasons and
 * persist one issue per episode — so the user doesn't have to leave the
 * builder for the Pipeline. Delegates to arcPlanner.generateSeasonEpisodes
 * (per season) + commitEpisodesToIssues, the same path the Pipeline's
 * season-episodes route uses.
 *
 * Provider/model resolution mirrors generateStep: an explicit override wins,
 * else the session's saved picker choice (session.llm).
 *
 * Batch semantics: generateSeasonEpisodes throws on a locked season or one
 * with no synopsis/logline. In a multi-season run one bad season must not
 * abort the rest, so each season is caught independently — the eligible
 * seasons still produce issues. A caught season reports `skipped: true` when
 * it was genuinely ineligible (ARC_ERR_VALIDATION) and `failed: true` for any
 * other (transient provider/LLM) error, so the client never frames an infra
 * failure as a config skip. Successful seasons carry `skipped: false,
 * failed: false`.
 *
 * `options.seasonId` scopes generation to a single season; omit to cover every
 * season on the arc.
 *
 * Deliberately does NOT run the Pipeline route's post-create continuity canon
 * extraction (extractCanonFromProse). In the builder, canon is owned by the
 * dedicated `characters` step where the user curates it against the universe;
 * episode synopses here are thin idea-stage seeds, so auto-extracting canon
 * from them would push low-signal entries the user then has to clean up. Issue
 * creation is the focused job of this action — the characters step handles
 * canon.
 */
export async function generateIssuesFromArc(id, options = {}) {
  const session = await getStorySession(id);
  if (!session.seriesId) throw storyError('No series linked', ERR_VALIDATION);
  const series = await getSeries(session.seriesId);
  const seasons = Array.isArray(series?.seasons) ? series.seasons : [];
  if (seasons.length === 0) {
    throw storyError('No seasons on the arc yet — generate the plot arc first', ERR_VALIDATION);
  }

  const targetSeasons = options.seasonId
    ? seasons.filter((s) => s.id === options.seasonId)
    : seasons;
  if (options.seasonId && targetSeasons.length === 0) {
    throw storyError(`Season not found on series: ${options.seasonId}`, ERR_VALIDATION);
  }

  const reqProviderId = options.providerId || session.llm?.provider || undefined;
  const reqModel = options.model || session.llm?.model || undefined;

  const createdIssues = [];
  const seasonResults = [];
  for (const season of targetSeasons) {
    const label = season.title || `Volume ${season.number ?? '?'}`;
    const res = await generateSeasonEpisodes(session.seriesId, season.id, {
      providerOverride: reqProviderId,
      modelOverride: reqModel,
    }).catch((err) => ({ error: err }));
    if (res.error) {
      // generateSeasonEpisodes throws ARC_ERR_VALIDATION for genuinely
      // ineligible seasons (locked, or no synopsis/logline) — those are
      // `skipped` (expected config state). Any OTHER throw is a transient
      // failure (provider down, timeout, non-JSON) and is reported as
      // `failed` so the client never frames an infra error as "ineligible".
      // We still don't abort the batch — a blip on one season must not
      // discard issues already created for the others.
      const ineligible = res.error?.code === ARC_ERR_VALIDATION;
      const reason = res.error?.message || 'Failed to generate episodes';
      seasonResults.push({
        seasonId: season.id, title: label, created: 0,
        skipped: ineligible, failed: !ineligible, reason,
      });
      continue;
    }
    const issues = await commitEpisodesToIssues(session.seriesId, season.id, res.episodes, { preloadedSeries: series });
    createdIssues.push(...issues);
    seasonResults.push({ seasonId: season.id, title: label, created: issues.length, skipped: false, failed: false, runId: res.runId });
  }

  return { createdIssues, seasons: seasonResults };
}

// ── Generate / refine delegation ──────────────────────────────────────────

// Each step's generate delegates to the existing service that owns its content,
// then persists into the universe/series record. Returns the LLM result so the
// route can surface runId / changes / rationale.
//
// `options.fromDownstream` flips a step from forward-generation to backfill:
// idea / plotArc synthesize themselves from the series' existing issue content
// instead of from their (possibly empty) conventional upstream.
export async function generateStep(id, stepId, options = {}) {
  const session = await getStorySession(id);
  // Provider/model resolution: an explicit per-call override wins, else fall
  // back to the session's saved picker choice (session.llm) so a single
  // selection at the top of the Story Builder drives every operation.
  const reqProviderId = options.providerId || session.llm?.provider || undefined;
  const reqModel = options.model || session.llm?.model || undefined;
  // Best-effort phase emitter for the SSE runner; a no-op on the synchronous
  // path (no onProgress passed) so this call stays byte-for-byte unchanged there.
  const emit = (label, phase) => options.onProgress?.({ label, phase });
  if (stepId === 'idea') {
    // Backfill: reverse-engineer the idea from existing issue content when the
    // user started downstream. Rendered only when present, so the forward path
    // (seed-only) is byte-for-byte unchanged.
    if (options.fromDownstream) emit('Reading existing issues…', 'collect');
    const sourceMaterial = options.fromDownstream ? await collectIssueSourceText(session.seriesId) : '';
    if (options.fromDownstream && !sourceMaterial) {
      throw storyError(
        'No issue content to backfill the idea from — write a comic script, teleplay, or prose on at least one issue first',
        ERR_VALIDATION,
      );
    }
    emit('Expanding the idea…', 'generate');
    const { content, runId, providerId, model } = await runStagedLLM(
      'story-builder-idea-expand',
      { universeName: session.title, seedIdea: session.seedIdea || '', sourceMaterial },
      { providerOverride: reqProviderId, modelOverride: reqModel, returnsJson: true, source: 'story-builder-idea-expand' },
    );
    const expandedIdea = isStr(content?.expandedIdea) ? content.expandedIdea.trim() : '';
    const logline = isStr(content?.logline) ? content.logline.trim() : '';
    emit('Saving…', 'persist');
    if (session.universeId && expandedIdea) {
      await updateUniverse(session.universeId, (latest) => {
        const patch = {};
        if (!latest.locked?.starterPrompt) patch.starterPrompt = expandedIdea;
        if (logline && !latest.locked?.logline) patch.logline = logline;
        return Object.keys(patch).length ? patch : null;
      }, { touchesCanon: false });
    }
    if (session.seriesId && (logline || expandedIdea)) {
      await updateSeries(session.seriesId, { ...(logline ? { logline } : {}), ...(expandedIdea ? { premise: expandedIdea } : {}) });
    }
    return { result: content, runId, providerId, model };
  }
  if (stepId === 'universeAesthetic') {
    if (!session.universeId) throw storyError('No universe linked', ERR_VALIDATION);
    const universe = await getUniverse(session.universeId);
    emit('Expanding the aesthetic…', 'generate');
    const { preservedVariations, preservedCompositeSheets } = extractPreservedFromDraft(universe);
    const expanded = await expandWorldTemplate({
      starterPrompt: universe.starterPrompt || session.seedIdea || universe.name,
      influences: universe.influences,
      logline: universe.logline,
      premise: universe.premise,
      styleNotes: universe.styleNotes,
      locked: universe.locked,
      preservedVariations,
      preservedCompositeSheets,
      providerId: reqProviderId,
      model: reqModel,
    });
    emit('Saving…', 'persist');
    // Persist the WHOLE expansion (categories, composite sheets, canon) through
    // the same merge the Universe Builder page uses — never a wholesale write:
    // updateUniverse replaces compositeSheets + canon arrays, so a re-run on a
    // curated universe must merge against the LATEST record (the mutator form
    // runs inside the record's write queue, after the multi-minute LLM call)
    // to keep locked fields, pinned variations/sheets, and existing canon.
    const updated = await updateUniverse(session.universeId, (cur) => {
      const { expandedDraft } = mergeExpandIntoDraft(cur, expanded, { mergeInfluences: mergeInfluencesWithLocks });
      return {
        logline: expandedDraft.logline,
        premise: expandedDraft.premise,
        styleNotes: expandedDraft.styleNotes,
        influences: expandedDraft.influences,
        categories: expandedDraft.categories,
        compositeSheets: expandedDraft.compositeSheets,
        characters: expandedDraft.characters,
        places: expandedDraft.places,
        objects: expandedDraft.objects,
      };
    });
    return { result: updated, providerId: expanded.providerId, model: expanded.model };
  }
  if (stepId === 'plotArc') {
    if (!session.seriesId) throw storyError('No series linked', ERR_VALIDATION);
    let arcGenResult;
    if (options.fromDownstream) {
      // Backfill: extract the arc + seasons from the issues that already exist
      // (the user drafted scripts/prose first). Reuses the importer's
      // arc-extraction prompt via arcPlanner.generateArcFromSource.
      emit('Reading existing issues…', 'collect');
      const sourceText = await collectIssueSourceText(session.seriesId);
      if (!sourceText) {
        throw storyError(
          'No issue content to backfill the arc from — write a comic script, teleplay, or prose on at least one issue first',
          ERR_VALIDATION,
        );
      }
      emit('Extracting the plot arc…', 'generate');
      arcGenResult = await generateArcFromSource(session.seriesId, {
        sourceText, providerOverride: reqProviderId, modelOverride: reqModel,
      });
    } else {
      emit('Planning the plot arc…', 'generate');
      arcGenResult = await generateArcOverview(session.seriesId, {
        providerOverride: reqProviderId, modelOverride: reqModel,
      });
    }
    const { arc, arcFields, seasons, runId, providerId, model } = arcGenResult;
    // A null arc means the LLM returned nothing identifying — refuse rather
    // than wiping a previously-generated arc with `updateSeries({ arc: null })`.
    if (!arc) throw storyError('LLM returned an empty arc — try regenerating', ERR_VALIDATION);
    // Route through commitSeasonsWithRemap so per-field arc locks, per-season
    // locks, and orphaned child issues are all honored — same path the Arc
    // Canvas's regenerate uses. A plain updateSeries({ arc, seasons }) would
    // bypass mergeArcWithLocks / mergeSeasonsWithLocks / buildSeasonRemap and
    // silently wipe locked seasons and orphan their issues.
    emit('Saving seasons…', 'persist');
    const series = await getSeries(session.seriesId);
    const { series: updated } = await commitSeasonsWithRemap(series, { arc, arcFields, seasons });
    return { result: updated, runId, providerId, model };
  }
  if (stepId === 'readerMap') {
    if (!session.seriesId) throw storyError('No series linked', ERR_VALIDATION);
    emit('Mapping reader emotion…', 'generate');
    const { readerMap, runId, providerId, model } = await generateReaderMap(session.seriesId, {
      providerOverride: reqProviderId, modelOverride: reqModel,
    });
    emit('Saving…', 'persist');
    const series = await getSeries(session.seriesId);
    const updated = await updateSeries(session.seriesId, { arc: { ...(series.arc || {}), readerMap } });
    return { result: updated, runId, providerId, model };
  }
  throw storyError(`Generate is not supported for step "${stepId}"`, ERR_VALIDATION);
}

export async function refineStep(id, stepId, { feedback, entryId, providerId, model, onProgress } = {}) {
  const session = await getStorySession(id);
  // Same fallback as generateStep: explicit override → session picker choice.
  const reqProviderId = providerId || session.llm?.provider || undefined;
  const reqModel = model || session.llm?.model || undefined;
  const emit = (label, phase) => onProgress?.({ label, phase });
  if (stepId === 'universeAesthetic') {
    if (!session.universeId) throw storyError('No universe linked', ERR_VALIDATION);
    const universe = await getUniverse(session.universeId);
    emit('Refining the aesthetic…', 'generate');
    const originals = {
      logline: trimTo(universe.logline, LOGLINE_MAX),
      premise: trimTo(universe.premise, PREMISE_MAX),
      styleNotes: trimTo(universe.styleNotes, STYLE_NOTES_MAX),
    };
    const refined = await refineWorldPrompts({
      starterPrompt: universe.starterPrompt || universe.name,
      ...originals,
      influences: universe.influences,
      locked: universe.locked,
      feedback,
      providerId: reqProviderId,
      model: reqModel,
    });
    emit('Saving…', 'persist');
    const updated = await updateUniverse(session.universeId, (latest) => {
      const patch = {};
      // An echoed input carries no new edit. Leave the current value in place.
      for (const field of Object.keys(originals)) {
        if (!latest.locked?.[field] && isStr(refined[field]) && refined[field] !== originals[field]) {
          patch[field] = refined[field];
        }
      }
      for (const [list, lock] of [['embrace', 'influencesEmbrace'], ['avoid', 'influencesAvoid']]) {
        const proposed = refined.influences?.[list];
        if (!latest.locked?.[lock] && Array.isArray(proposed) && !isDeepStrictEqual(proposed, universe.influences[list])) {
          patch.influences ??= { ...latest.influences };
          patch.influences[list] = proposed;
        }
      }
      return Object.keys(patch).length ? patch : null;
    }, { touchesCanon: false });
    return { result: updated, changes: refined.changes || [], rationale: refined.rationale || '' };
  }
  if (stepId === 'plotArc') {
    if (!session.seriesId) throw storyError('No series linked', ERR_VALIDATION);
    emit('Refining the plot arc…', 'generate');
    const { arc, arcFields, changes, rationale, runId, providerId: usedProviderId, model: usedModel } = await refineArc(session.seriesId, feedback, { providerId: reqProviderId, model: reqModel });
    emit('Saving…', 'persist');
    const updated = await updateSeries(session.seriesId, (latest) => {
      if (latest.locked?.arc === true) {
        throw codedError('Arc is locked — unlock it on the Arc Canvas before refining', ARC_ERR_VALIDATION);
      }
      return { arc: mergeAuthoredArc(latest, arc, arcFields) };
    });
    return { result: updated, changes, rationale, runId, providerId: usedProviderId, model: usedModel };
  }
  if (stepId === 'readerMap') {
    if (!session.seriesId) throw storyError('No series linked', ERR_VALIDATION);
    emit('Refining the reader map…', 'generate');
    const { readerMap, changes, rationale, runId, providerId: usedProviderId, model: usedModel } = await refineReaderMap(session.seriesId, feedback, { providerId: reqProviderId, model: reqModel });
    emit('Saving…', 'persist');
    const series = await getSeries(session.seriesId);
    const updated = await updateSeries(session.seriesId, { arc: { ...(series.arc || {}), readerMap } });
    return { result: updated, changes, rationale, runId, providerId: usedProviderId, model: usedModel };
  }
  if (stepId === 'characters') {
    if (!session.universeId) throw storyError('No universe linked', ERR_VALIDATION);
    if (!isStr(entryId)) throw storyError('entryId is required to refine a character', ERR_VALIDATION);
    emit('Refining the character…', 'generate');
    const out = await refineUniverseCharacter(session.universeId, entryId, { providerId: reqProviderId, model: reqModel });
    return { result: out.universe, changes: out.changes || [], rationale: out.rationale || '' };
  }
  throw storyError(`Refine is not supported for step "${stepId}"`, ERR_VALIDATION);
}
