export const CONTENT_TYPE_LABELS = {
  'short-story': 'Short Story',
  'novel': 'Novel',
  'screenplay': 'Screenplay',
  'comic-script': 'Comic Script',
};

// Mirrors the server's CONTENT_TYPE_SEED_STAGE (server/services/importer.js):
// a script-form content type seeds its matching script stage (ready) instead
// of prose. Drives the Review-panel copy + per-issue excerpt label so they
// name the stage the verbatim excerpt actually lands in.
const SEED_STAGE_DISPLAY = {
  'comic-script': { stagePath: 'stages.comicScript.output', excerptLabel: 'Comic script excerpt' },
  'screenplay': { stagePath: 'stages.teleplay.output', excerptLabel: 'Screenplay excerpt' },
};
const DEFAULT_SEED_STAGE_DISPLAY = { stagePath: 'stages.prose.output', excerptLabel: 'Prose excerpt' };
export const seedStageDisplayFor = (contentType) => SEED_STAGE_DISPLAY[contentType] || DEFAULT_SEED_STAGE_DISPLAY;

// Whitelist of arc fields forwarded to the commit endpoint. The wire schema
// (`importerArcShape`) is `.passthrough()` today and `sanitizeArc` ignores
// unknowns, but `arcDraft` starts as a shallow clone of the LLM's arc
// output — which still has the LLM-returned `seasons` field at the top
// level. Without this strip the seasons would smuggle through to
// `series.arc` if the schema ever tightens to `.strict()`.
const ARC_FIELDS_TO_COMMIT = ['logline', 'summary', 'protagonistArc', 'themes', 'shape'];
export const pickArcFields = (arc) => {
  if (!arc) return null;
  const out = {};
  for (const k of ARC_FIELDS_TO_COMMIT) {
    if (arc[k] !== undefined) out[k] = arc[k];
  }
  return out;
};

// importerIssueEntry caps synopsis at 4000 chars (server schema) — clamp the
// zipped season text so the structural remap can't 400 on commit.
const IMPORT_ISSUE_SYNOPSIS_MAX = 4000;

// Pick the arc summary to send when retrying the issue split. Follows the
// absent-vs-intentionally-empty rule: an ABSENT summary (null/undefined) falls
// back to the logline, but a present-but-EMPTY summary ('') is an intentional
// clear in the Review panel — return it as-is so the caller sends no
// arcSummary and the server fills its own synthetic fallback. A bare
// `summary || logline` would conflate the two and silently resend the logline
// as the summary the user just cleared.
export function resolveRetryArcSummary(arc) {
  return arc?.summary == null ? arc?.logline : arc.summary;
}

// Collapse the LLM's multi-season proposal into a SINGLE graphic-novel volume.
// Every issue is pinned to volume 1; each season's logline/synopsis is folded
// into the matching issue's synopsis (zipped by order) so the user's "the
// volume descriptions read better as issue descriptions" intuition is the
// default for a single book. Issues that already carry a synopsis keep it.
export function collapseToSingleVolume({ seasonsPreview, issues, seriesName, arc }) {
  const list = Array.isArray(issues) ? issues : [];
  const seasons = [{
    number: 1,
    title: seriesName || seasonsPreview?.[0]?.title || 'Volume 1',
    logline: arc?.logline || seasonsPreview?.[0]?.logline || '',
    synopsis: arc?.summary || '',
    episodeCountTarget: list.length,
  }];
  const mappedIssues = list.map((iss, i) => {
    if (iss.synopsis && iss.synopsis.trim()) return { ...iss, seasonNumber: 1 };
    const season = (seasonsPreview || [])[i];
    const synopsis = season
      ? [season.logline, season.synopsis].filter(Boolean).join('\n\n').slice(0, IMPORT_ISSUE_SYNOPSIS_MAX)
      : (iss.synopsis || '');
    return { ...iss, seasonNumber: 1, synopsis };
  });
  return { seasons, issues: mappedIssues };
}

export const emptyIntake = () => ({
  universeName: '',
  seriesName: '',
  contentType: 'short-story',
  source: '',
  targetIssueCount: '',
});

// Functional updater keeps unchanged map entries referentially identical,
// so React.memo on the per-item card lets siblings bail out of render when
// one card is edited. ~50 issues with 500K-char prose previews were laggy
// without this.
export const makePatcher = (setList) => (idx, patch) => {
  setList((prev) => prev.map((e, i) => (i === idx ? { ...e, ...patch } : e)));
};

export function formatRemappedIssuesWarning(remappedIssues) {
  const n = remappedIssues.length;
  const noun = `${n} issue${n === 1 ? '' : 's'}`;
  if (remappedIssues.every((r) => r.actualSeasonId == null)) {
    return `${noun} created ungrouped — no seasons exist on this series to land them in.`;
  }
  const sample = remappedIssues[0];
  const seasonLabel = sample.actualSeasonNumber != null
    ? `S${sample.actualSeasonNumber}${sample.actualSeasonTitle ? ` — ${sample.actualSeasonTitle}` : ''}`
    : 'the available season';
  return `${noun} landed in ${seasonLabel} — the requested season number didn't exist.`;
}
