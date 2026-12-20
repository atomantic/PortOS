/**
 * Series Autopilot — deterministic step resolution (#2842 split of
 * seriesAutopilot.js). Pure: given the series, its issues and the run state,
 * decides the single next step. No I/O, so it is exhaustively unit-testable.
 */

import { compareIssuesInSeries } from '../../../lib/pipeline/pipelineIssueOrder.js';

import { parseComicScript } from '../../../lib/comicScriptParser.js';
import { isStageReady } from '../issues.js';
import { hasDuplicateSeasonNumbers } from '../arcPlanner.js';
import { wantsTeaser, wantsVisual } from './config.js';
import { VISUAL_DRAFT_ENABLED } from './convergence.js';

// ---------------------------------------------------------------------------
// Pure next-step resolver — the heart of the conductor (no I/O; unit-tested).
// ---------------------------------------------------------------------------

const setHas = (s, v) => (s instanceof Set ? s.has(v) : Array.isArray(s) ? s.includes(v) : false);

export const byNumber = (a, b) => (a?.number ?? 9999) - (b?.number ?? 9999);

// Production can stop at the opening issue while the foundation and continuity
// passes still see the whole series plan. A pilot should prove the story works
// before an author commits to drafting and drawing every planned issue.
export function productionIssues(issues, options = {}) {
  const ordered = orderedIssues(issues);
  return options.productionScope === 'first-issue' ? ordered.slice(0, 1) : ordered;
}

// The script stages a series must have drafted to be "story-ready", derived
// from its targetFormat. prose is the intermediate source the scripts adapt
// from — we gate on the final scripts so a script-first import (prose empty,
// script authored) is already considered ready and never regenerated.
export function requiredScriptStages(series, options = {}) {
  const fmt = series?.targetFormat || 'comic+tv';
  // Per-run format restriction: a multi-format (comic+tv) series can be driven
  // to just one format's scripts in a single autopilot run — e.g. "produce the
  // comic draft only, skip the 24 teleplays." `options.targetFormats` is a
  // subset of ['comic','tv']; absent/empty means "all formats the series wants".
  const restrict = Array.isArray(options?.targetFormats) && options.targetFormats.length
    ? options.targetFormats
    : null;
  const wantComic = fmt.includes('comic') && (!restrict || restrict.includes('comic'));
  const wantTv = fmt.includes('tv') && (!restrict || restrict.includes('tv'));
  const stages = [];
  if (wantComic) stages.push('comicScript');
  if (wantTv) stages.push('teleplay');
  // Never strand the run with zero required script stages (which would mark every
  // issue text-ready with no script authored). If the restriction excludes
  // everything this series supports, ignore it and fall back to the series' own
  // formats.
  if (stages.length === 0) return requiredScriptStages(series);
  return stages;
}

export function isComicTarget(series) {
  return (series?.targetFormat || 'comic+tv').includes('comic');
}

// Does THIS run want the comic format? `isComicTarget` alone keys off the
// series' declared format, but a per-run `options.targetFormats` restriction can
// scope a comic+tv series to TV only — in which case the comic-only steps
// (scriptVerify, visual draft) must NOT run, or a TV-only pass would enter
// comic-script verification with no comicScript and pause on an unparseable
// script. Mirrors the restriction logic in requiredScriptStages: an empty/absent
// restriction (or one that excludes everything the series supports) means "all
// formats the series wants", so this stays true for the default whole-series run.
export function wantsComic(series, options = {}) {
  if (!isComicTarget(series)) return false;
  const restrict = Array.isArray(options?.targetFormats) && options.targetFormats.length
    ? options.targetFormats
    : null;
  if (!restrict) return true;
  // If the restriction excludes every format the series supports, requiredScriptStages
  // ignores it (never strand the run) — match that here so the gates agree.
  const wantComic = restrict.includes('comic');
  const wantTv = restrict.includes('tv') && (series?.targetFormat || '').includes('tv');
  if (!wantComic && !wantTv) return true; // restriction is a no-op → whole series
  return wantComic;
}


export function orderedIssues(issues) {
  return [...(Array.isArray(issues) ? issues : [])].sort(compareIssuesInSeries);
}

export function textReady(issue, series, options = {}) {
  return requiredScriptStages(series, options).every((stageId) => isStageReady(issue.stages?.[stageId]));
}

// An issue "has beats" once its idea stage carries expanded beat text
// (idea.output) — the unit the whole-manuscript beat-continuity pass (#1510)
// reads. isStageReady(idea) is exactly that: status ready/edited AND non-empty
// output.
export function issueHasBeats(issue) {
  return isStageReady(issue?.stages?.idea);
}

// Validate the same unfiltered parse during verification and again at
// seeding, since editorial changes can land between the two steps.
export function comicPageProblem(pages) {
  let previousEnd = null;
  let previousSpread = false;
  for (const [index, page] of pages.entries()) {
    if (!page.panels?.length) return `Page ${index + 1} has no panels.`;
    // Bare imports are sequentially numbered by the parser. Leave Roman
    // numerals and implicit pages alone and respect explicit two-page spreads.
    const heading = page.rawText?.split('\n', 1)[0] || '';
    const header = heading.match(/^##\s+Page\s+(\d+)\b(?:\s*[-–—]\s*(\d+)\b(?![- ]panels?\b))?/i);
    const start = header ? Number(header[1]) : null;
    if (start !== null && previousEnd !== null && start !== previousEnd + 1
      && !(previousSpread && start === previousEnd + 2)) {
      return `Expected page ${previousEnd + 1}, found page ${start}.`;
    }
    const range = header && Number(header[2]) === start + 1;
    previousEnd = range ? start + 1 : start;
    previousSpread = !range && (/\b(?:DPS|double[- ]page spread)\b/i.test(heading)
      || /^(?:(?:###\s+)?Panel\s+1\s*\(DPS\)|double[- ]page spread\b)/im.test(page.rawText || ''));
  }
  return null;
}

export function scriptStructurallyReady(issue) {
  const output = issue.stages?.comicScript?.output || '';
  if (!output.trim()) return false;
  const { pages } = parseComicScript(output, { keepEmptyPages: true });
  return pages.length > 0 && !comicPageProblem(pages);
}

// A render slot counts as "enqueued" once it carries a jobId or a stamped
// filename (proof or final). Draft rendering only kicks off proof renders, but
// we accept either so a re-run never re-renders a slot the user already
// finalized manually.
// Include the legacy pre-proof/final fields (`imageJobId`/`filename`) the
// sanitizer still preserves on upgraded projects — otherwise an
// already-rendered legacy slot reads as un-enqueued and gets re-rendered.
export const slotEnqueued = (slot) => !!(
  slot && (slot.proofImage?.jobId || slot.proofImage?.filename
    || slot.finalImage?.jobId || slot.finalImage?.filename
    || slot.imageJobId || slot.filename)
);
export const pageEnqueued = slotEnqueued;

// A pre-rendered page can lack panels. A missing page image with no panels
// needs intervention, otherwise the draft silently drops a page.
export function visualReady(issue) {
  const cp = issue.stages?.comicPages;
  const pages = Array.isArray(cp?.pages) ? cp.pages : [];
  if (pages.length === 0) return false;
  if (!slotEnqueued(cp?.cover)) return false;
  if (!slotEnqueued(cp?.backCover)) return false; // always drafted (renderer has a fallback)
  return pages.every(pageEnqueued);
}

/**
 * Return the first unmet step for a series given its canonical records and the
 * in-run accumulator (`runState`). Pure — caller supplies fresh state.
 *
 * runState fields consulted (all optional): arcVerified, editorialReviewed,
 * reverseOutlineRefreshed (booleans); beatsAttempted, textAttempted, scriptChecked (Set|array of ids).
 * The *attempted* sets stop a perpetually-failing step (an issue whose LLM run
 * keeps erroring) from looping forever — the conductor records an attempt even
 * on failure, so the resolver moves past it within one run.
 */
export function resolveNextStep(series, issues, runState = {}, options = {}) {
  const seasons = Array.isArray(series?.seasons) ? [...series.seasons].sort(byNumber) : [];
  const ordered = orderedIssues(issues);
  const production = productionIssues(issues, options);

  // STEP 0 — unlock everything this series owns (opt-in, see unlockPass.js).
  // Must run BEFORE any generation step: a locked arc makes generateArc /
  // resolveVerifyIssues throw, a locked stage makes text generation skip, and a
  // locked canon entry makes the describe/refine fixes no-op — so unlocking
  // after the fact would leave the run pausing on findings it could have fixed.
  // Latched by `runState.locksUnlocked` so it runs at most once per run.
  if (options.unlockForRun === true && !runState.locksUnlocked) {
    return { kind: 'unlockLocks', reason: 'unlock series-owned records before the run' };
  }

  // STEP 1 — character foundation, then arc. When the macro arc does not exist
  // yet, establish the causal core cast first so the expensive arc call grows
  // external events from character wants/needs/relationships instead of asking
  // a late repair pass to retrofit people around a settled plot. The later
  // whole-foundation gate still reconciles story-specific discoveries.
  const noArc = !series?.arc?.logline && !series?.arc?.summary;
  const needsArc = !runState.arcAttempted && (noArc || seasons.length === 0);
  if (needsArc
    && !runState.characterFoundationEstablished
    && options.foundationGate !== false
    && options.maxFoundationRounds !== 0) {
    return { kind: 'characterFoundation', reason: 'establish the core cast before generating the plot arc' };
  }

  // STEP 1.5 — arc. Also (re)generate when there are no seasons at all: an
  // arc-only series (arc text present, seasons: []) has nothing for the
  // episode/issue steps to expand, and would otherwise sail through verify/
  // review of an empty issue list and be marked done with no volumes. The
  // attempted-guard stops a re-loop if arc generation yields no seasons (the
  // dispatch pauses in that case).
  if (needsArc) {
    return { kind: 'generateArc', reason: seasons.length === 0 && !noArc ? 'series has no volumes' : 'series has no arc' };
  }

  // STEP 1.75 — deterministic structural preflight. A prior arc rewrite could
  // leave two records with the same volume number; some of those duplicates are
  // commonly empty. Seeding their episodes first would manufacture throwaway
  // issues before arc verification eventually reports the duplicate. Normalize
  // the records before ANY empty-volume generation instead. The dispatcher uses
  // commitSeasonsWithRemap, whose duplicate collapse keeps the issue-bearing
  // survivor and re-points any children from absorbed records.
  if (hasDuplicateSeasonNumbers(seasons)) {
    return { kind: 'repairArcStructure', reason: 'duplicate volume numbers must be normalized before issue generation' };
  }

  // STEP 1.9 — verify the expensive macro spine before manufacturing episode
  // plans from it. This gate deliberately ignores issue placeholders and checks
  // protected intent, active cast, volume structure, and the whole-series arc.
  // `arcVerified:true` from an in-flight pre-upgrade run already proves the
  // stronger post-episode gate, so it implies the spine checkpoint too.
  if (!runState.arcSpineVerified && !runState.arcVerified) {
    return { kind: 'verifyArcSpine', reason: 'arc spine must pass before issue generation' };
  }

  // STEP 2 — a season with zero issues (in season order). Skip volumes already
  // attempted this run so an empty episode generation can't re-loop (the
  // dispatch pauses when it produces no issues).
  for (const season of seasons) {
    if (setHas(runState.episodesAttempted, season.id)) continue;
    const inSeason = ordered.filter((i) => i.seasonId === season.id);
    if (inSeason.length === 0) {
      return { kind: 'generateEpisodes', seasonId: season.id, reason: `volume ${season.number ?? '?'} has no issues` };
    }
  }

  // STEP 3 — foundation-quality gate (#2176). Once the complete synopsis-level
  // plan exists, establish the world / core cast / structure / voice foundation
  // BEFORE arc verification and any expensive beat/text work. A foundation fix
  // can invalidate arc verification; an arc repair can invalidate this verdict,
  // so the child drivers deliberately unlatch their peer after a mutation.
  if (!runState.foundationGated
    && options.foundationGate !== false
    && options.maxFoundationRounds !== 0) {
    return { kind: 'foundationGate', reason: 'foundation not yet judged this run' };
  }

  // STEP 3.5 — arc + per-volume verification. This runs after the initial
  // foundation gate, then may hand control back to it if synopsis repairs alter
  // the judged plan.
  if (!runState.arcVerified) {
    return { kind: 'verifyArc', reason: 'arc not yet verified this run' };
  }

  // STEP 4a — per-volume beat sheets (skip volumes already attempted this run).
  for (const season of seasons) {
    if (setHas(runState.beatsAttempted, season.id)) continue;
    const inSeason = production.filter((i) => i.seasonId === season.id);
    if (inSeason.some((i) => !isStageReady(i.stages?.idea))) {
      return { kind: 'beatSheet', seasonId: season.id, reason: `beats missing in volume ${season.number ?? '?'}` };
    }
  }

  // STEP 4a.5 — whole-manuscript beat continuity (#1510). Once every volume's
  // beats exist (the 4a loop above is exhausted), run ONE cross-issue beat-level
  // pass BEFORE the expensive text/script generation — catching dropped
  // cliffhangers, finale drift, unlanded through-lines, and duplicated "firsts"
  // at the cheap beat altitude instead of after 24 full scripts exist. Only
  // meaningful when at least one issue actually carries beats; a synopsis-only
  // run has nothing beat-level to check (and would just duplicate arc verify),
  // so it's skipped without ever marking the gate.
  if (!runState.beatContinuityChecked && ordered.some(issueHasBeats)) {
    return { kind: 'beatContinuity', reason: 'whole-manuscript beat continuity not yet checked this run' };
  }

  // Review the opening before multiplying its problems into later scripts.
  // The same developmental editor used at the end runs against the manuscript
  // drafted so far; later drafting invalidates that final editorial checkpoint.
  const opening = production[0];
  if (opening && !textReady(opening, series, options) && !setHas(runState.textAttempted, opening.id)) {
    return { kind: 'pilotDraft', issueId: opening.id, reason: 'draft the opening for developmental review' };
  }
  if (opening && textReady(opening, series, options) && !runState.pilotReviewed
    && options.maxEditorialRounds !== 0) {
    return { kind: 'pilotReview', issueId: opening.id, reason: 'review the opening before drafting later issues' };
  }

  // STEP 4b — per-issue text stages (prose + required scripts).
  for (const issue of production) {
    if (setHas(runState.textAttempted, issue.id)) continue;
    if (!textReady(issue, series, options)) {
      return { kind: 'textStages', issueId: issue.id, reason: 'prose / scripts not ready' };
    }
  }

  // STEP 4c — structural script gate (comic targets only). Gate on wantsComic,
  // not bare isComicTarget, so a TV-only run of a comic+tv series doesn't enter
  // comic-script verification with no comicScript (which would pause on an
  // unparseable script).
  if (wantsComic(series, options)) {
    for (const issue of production) {
      if (setHas(runState.scriptChecked, issue.id)) continue;
      return { kind: 'scriptVerify', issueId: issue.id, reason: 'comic script not yet structurally verified' };
    }
  }

  // STEP 5 — series-level editorial review via the manuscript editor (once).
  if (!runState.editorialReviewed) {
    return { kind: 'editorialReview', reason: 'editorial review not yet run this run' };
  }

  // STEP 5.1 — refresh the reverse-outline scene segmentation (#1349). Runs AFTER
  // the editorial completeness pass (STEP 5, which may edit the manuscript) and
  // BEFORE the registry checks (5.2) so the scene-consuming checks read fresh
  // scenes. The handler self-gates: a no-op (no budget) when no enabled check
  // reads the outline or the stored outline is already fresh.
  if (!runState.reverseOutlineRefreshed) {
    return { kind: 'reverseOutline', reason: 'reverse-outline segmentation not yet refreshed this run' };
  }

  // STEP 5.2 — registry-driven editorial checks (#1284). Runs the enabled
  // editorial checks once per run and seeds their findings into the same
  // manuscript-review comment set. A no-op when no checks are enabled.
  if (!runState.editorialChecksReviewed) {
    return { kind: 'editorialChecks', reason: 'editorial checks not yet run this run' };
  }

  // STEP 5.3 — editorial health convergence gate (#1316). After BOTH editorial
  // passes have seeded their findings, read the aggregate "ready" signal (no open
  // findings above the configured readiness gate). The completeness loop only
  // gates on its OWN high findings; the registry checks (5.2) can surface fresh
  // blockers after it converged, so this final gate reconciles the whole review
  // before visuals. Pauses with the residual blockers when not clean.
  if (!runState.editorialHealthReady) {
    return { kind: 'editorialHealthGate', reason: 'editorial health not yet confirmed clean this run' };
  }

  // STEP 5.4 — iterate-to-quality revision loop (CWQE Phase 7, #2171). Opt-in.
  // Runs AFTER the editorial health gate is clean (so the manuscript is
  // structurally sound) and BEFORE canon/visuals — each cycle judges every
  // drafted issue, revises the weakest through adversarial cuts under a
  // keep/revert score gate, and stops on plateau / hedged-convergence / maxCycles.
  // Pure-function-of-state like every other step: cycle counters + convergence
  // live in runState (revisionCyclesRun / revisionConverged), so a resume picks up
  // mid-loop with no stored cursor. `revisionConverged` is set by the dispatch
  // once a stop condition fires; until then we route back here while cycles remain.
  if (options.revisionEnabled
    && !runState.revisionConverged
    && (runState.revisionCyclesRun || 0) < (options.revisionMaxCycles ?? 1)) {
    return { kind: 'revisionCycle', reason: `iterate-to-quality revision cycle ${(runState.revisionCyclesRun || 0) + 1}` };
  }

  // STEP 5.5 — canon descriptive integrity. Before ANY visual production, every
  // canon noun that appears where it'd be drawn must be described (an artist
  // can't render a name). Runs once per run; the gate blocks (pauses) on
  // undescribed drawn nouns. Only relevant when visuals will be produced.
  if (VISUAL_DRAFT_ENABLED && wantsVisual(options) && wantsComic(series, options) && !runState.canonVerified) {
    return {
      kind: 'canonVerify', reason: 'canon descriptive integrity not yet verified this run',
      ...(options.productionScope === 'first-issue' && production.length ? { issueId: production[0].id } : {}),
    };
  }

  // STEP 6 — draft visuals (cover + back + all interior pages).
  if (VISUAL_DRAFT_ENABLED && wantsVisual(options) && wantsComic(series, options)) {
    for (const issue of production) {
      if (setHas(runState.visualDrafted, issue.id)) continue;
      if (visualReady(issue)) continue;
      return { kind: 'visualDraft', issueId: issue.id, reason: 'comic pages not yet drafted' };
    }
  }

  // STEP 7 — teaser video deliverable (CDO Phase 3, #2185, opt-in, default off).
  // After every issue is text-ready + drafted, OPTIONALLY mint + start a Creative
  // Director video project seeded from each issue. Gated on wantsTeaser (which
  // itself requires visuals). Attempted-once per issue this run so a started (or
  // failed) teaser can't re-loop the resolver back here.
  if (VISUAL_DRAFT_ENABLED && wantsTeaser(options) && wantsComic(series, options)) {
    for (const issue of production) {
      if (setHas(runState.teaserProduced, issue.id)) continue;
      return { kind: 'produceTeaser', issueId: issue.id, reason: 'teaser video not yet produced' };
    }
  }

  return { kind: 'done' };
}
