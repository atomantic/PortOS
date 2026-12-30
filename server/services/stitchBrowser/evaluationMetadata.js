/** Parse a complete official assessment generation for each active Stitch insight. */
import { createHash } from 'node:crypto';
import { DEFAULT_STITCH_EVALUATION_POLICY, STITCH_EVALUATION_MAX_INSIGHTS, STITCH_EVALUATION_MAX_COHORT_BYTES, stitchRiskAllowed } from '../../lib/stitchEvaluationPolicy.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const fail = () => { throw Object.assign(new Error('recommendations-unverified'), { stitchReason: 'recommendations-unverified' }); };
const idOf = name => typeof name === 'string' && ID.test(name.split('/').at(-1)) ? name.split('/').at(-1) : fail();
const exact = (item, name) => item?.name === name && (!item.id || item.id === idOf(name));
const text = (value, max, optional = false) => {
  if (optional && value == null) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail();
  return value;
};
// Keep exact full specification identity without multiplying the model's input
// by every generated implementation plan. The complete summary, insight and
// comparison axes remain decision evidence; the markdown is not excerpted or
// silently represented as content the evaluator read.
const specFingerprint = value => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) fail();
  return createHash('sha256').update(value, 'utf8').digest('hex');
};
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fail();

function parseAxes(value) {
  const axes = value?.axes;
  if (!Array.isArray(axes) || axes.length !== 3) fail();
  const output = {};
  for (const row of axes) {
    const keys = Object.keys(row || {});
    if (keys.length !== 1 || !['value', 'scope', 'risk'].includes(keys[0]) || Object.hasOwn(output, keys[0])) fail();
    const key = keys[0];
    output[key] = { level: text(row[key]?.level, 40), justification: text(row[key]?.justification, 4000) };
  }
  return output;
}

/** Only call after the CLI has bound workspace/repository/loop and returned
 * complete paginated ACTIVE insights and their assessments. Unlike direct
 * mode, rank B and later remain visible to the decision agent. Every insight
 * must have one unambiguous generation and one unique rank A; a started option
 * makes the entire insight ineligible for another Start. */
export function parseEvaluationAssessments(entry, insights, assessments, policy = DEFAULT_STITCH_EVALUATION_POLICY) {
  const root = `workspaces/${entry.workspaceId}`;
  const goal = `${root}/goals/${entry.loopId}`;
  if (!Array.isArray(insights) || !Array.isArray(assessments) || insights.length > STITCH_EVALUATION_MAX_INSIGHTS) fail();
  const items = new Map();
  for (const insight of insights) {
    const insightId = idOf(insight.name);
    if (!exact(insight, `${root}/insights/${insightId}`) || insight.state !== 'ACTIVE' || items.has(insightId)
      || !Array.isArray(insight.goals) || !insight.goals.includes(goal)) fail();
    const segments = insight.description?.segments;
    if (!Array.isArray(segments) || segments.length > 100) fail();
    const description = segments.map(segment => text(segment?.text, 8000)).join('\n');
    items.set(insightId, { workspaceId: entry.workspaceId, loopId: entry.loopId, loopName: entry.loopName, insightId,
      insightTitle: text(insight.title, 500), description, updatedAt: date(insight.updateTime), assessments: [] });
  }
  const ids = new Set();
  for (const assessment of assessments) {
    const itemId = idOf(assessment.name);
    const rank = assessment.solutionSetInfo?.recommendedRank;
    const generation = text(assessment.solutionSetInfo?.generationId, 200);
    if (!exact(assessment, `${root}/assessments/${itemId}`) || ids.has(itemId)
      || !Number.isInteger(rank) || rank < 1 || rank > 26 || ![undefined, true, false].includes(assessment.taskCreated)
      || !Array.isArray(assessment.insights) || assessment.insights.length !== 1) fail();
    ids.add(itemId);
    const insightId = idOf(assessment.insights[0]);
    const item = items.get(insightId);
    if (!item || assessment.insights[0] !== `${root}/insights/${insightId}`) fail();
    const axes = parseAxes(assessment.comparisonData);
    item.assessments.push({ itemId, rank, generation, solutionTitle: text(assessment.title, 500),
      summary: text(assessment.spec?.summary, 8000), specSha256: specFingerprint(assessment.spec?.specMarkdown), axes,
      createdAt: date(assessment.createTime), updatedAt: date(assessment.updateTime), taskCreated: assessment.taskCreated === true,
      selectable: stitchRiskAllowed(policy, axes.risk.level) });
  }
  const cohort = [...items.values()].sort((a, b) => a.insightId.localeCompare(b.insightId));
  for (const item of cohort) {
    item.assessments.sort((a, b) => a.rank - b.rank);
    const first = item.assessments[0];
    // An ACTIVE insight may not yet have generated any options. Record it,
    // requiring a skip, rather than silently truncating the complete cohort.
    if (!first) continue;
    if (first.rank !== 1 || item.assessments.some((candidate, i) => candidate.rank !== i + 1 || candidate.generation !== first.generation)
      || new Set(item.assessments.map(candidate => candidate.solutionTitle)).size !== item.assessments.length) fail();
    if (item.assessments.some(candidate => candidate.taskCreated)) for (const candidate of item.assessments) candidate.selectable = false;
  }
  if (Buffer.byteLength(JSON.stringify(cohort)) > STITCH_EVALUATION_MAX_COHORT_BYTES) fail();
  return cohort;
}
