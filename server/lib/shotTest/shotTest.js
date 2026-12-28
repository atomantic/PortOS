/**
 * "Test this shot first" (#25125): the shared core of Film and Music Video shot tests.
 *
 * A test names one observable condition for the riskiest beat of a batch, is rendered the cheapest way that
 * can show it, and ends as pass, fail or inconclusive on what was actually seen. A finished job proves no
 * creative condition: the outcome is computed here from the director's observations and what they watched
 * (`coverage`), never accepted from the caller. Both editors adapt their shots to these pure functions.
 */
import { canonicalSnapshotChecksum } from '../snapshotChecksum.js';

export const REQUIREMENT_KINDS = Object.freeze(['start-position', 'angle', 'prop-side', 'motion', 'reaction', 'audio']);
/** Kinds only a watched clip can settle: a still shows where things start, never that they move. */
const MOTION_KINDS = new Set(['motion', 'reaction', 'audio']);
export const COVERAGE = Object.freeze(['final-pose', 'still', 'clip']);
export const OBSERVATION_RESULTS = Object.freeze(['met', 'violated', 'unseen']);
export const ROUTES = Object.freeze(['still', 'clip']);

export const SHOT_TEST_LIMITS = Object.freeze({ condition: 400, constraint: 300, constraints: 8, requirements: 8, note: 500 });

// Cues in a condition or a shot's description. Each yields one requirement the director can edit.
const CUES = Object.freeze([
  { id: 'approach', kind: 'motion', weight: 2, re: /\b(approach(?:es|ing)?|walks? (?:up )?to(?:ward)?s?|moves? toward|closes? in)\b/i, text: 'The approach is visible from start to finish.' },
  { id: 'handoff', kind: 'motion', weight: 3, re: /\b((?<!(?:'s|\b(?:left|right|a|an|the|his|her|their|its)) )hand(?:s|ed|ing)? ?(?:off|over)?|handoff|passes|passing|swaps?|exchanges?|gives?|takes?)\b.*\b(bag|prop|object|letter|key|cup|phone|envelope|package|parcel|box|folder|it)\b|\bhand-?off\b/i, text: 'The handoff is visible, including the moment the prop changes hands.' },
  { id: 'reaction', kind: 'reaction', weight: 2, re: /\b(reacts?|reaction|flinch(?:es)?|startled?|reply|responds?)\b/i, text: 'The reaction is visible and follows the event that causes it.' },
  { id: 'angle', kind: 'angle', weight: 2, re: /\b(rear three-quarter|three-quarter|rear view|from behind|over-the-shoulder|profile|low angle|high angle|top-down|dutch)\b/i, text: 'The requested camera angle is the one shown.' },
  { id: 'prop-side', kind: 'prop-side', weight: 2, re: /\b(left|right) (?:shoulder|hand|side|arm)\b|\bslung\b|\bcarr(?:ies|ying)\b/i, text: 'The prop is on the requested side.' },
  { id: 'audio', kind: 'audio', weight: 1, re: /\b(says?|speaks?|sings?|whispers?|shouts?|hear(?:s|d)?)\b/i, text: 'The line or sound is audible when it should be.' },
]);
const OBSCURED = /\b(behind|obscur\w*|blocked by|hidden|occlud\w*|crosses? in front)\b/i;

const norm = (value) => (typeof value === 'string' ? value.trim() : '');

/** The editable requirements a condition implies. A condition with no known cue becomes one requirement. */
export function deriveRequirements(condition, { timed = false } = {}) {
  const text = norm(condition);
  const found = CUES.filter((cue) => cue.re.test(text)).map(({ id, kind, text: label }) => ({ id, kind, text: label }));
  if (found.length) return found;
  return [{ id: 'condition', kind: timed ? 'motion' : 'start-position', text: text || 'The condition is visible.' }];
}

/**
 * Validate and normalize a director's test: one sentence about what must be visible or audible, an optional
 * time window inside the shot and short constraints. Returns `{ spec }` or `{ problem }`.
 */
export function buildShotTestSpec(input, { shotSeconds = null } = {}) {
  const condition = norm(input?.condition);
  if (!condition) return { problem: 'Say in one sentence what must be visible or audible.' };
  if (condition.length > SHOT_TEST_LIMITS.condition) return { problem: `The condition is longer than ${SHOT_TEST_LIMITS.condition} characters.` };
  const constraints = (input.constraints ?? []).map(norm).filter(Boolean);
  if (constraints.length > SHOT_TEST_LIMITS.constraints || constraints.some((c) => c.length > SHOT_TEST_LIMITS.constraint)) {
    return { problem: 'Constraints are too many or too long.' };
  }
  let window = null;
  if (input.window != null) {
    const { startSec, endSec } = input.window;
    if (!(Number.isFinite(startSec) && Number.isFinite(endSec) && startSec >= 0 && endSec > startSec)) return { problem: 'The time window needs a start before its end.' };
    if (shotSeconds !== null && endSec > shotSeconds + 1e-6) return { problem: `The time window must fit inside the shot's ${shotSeconds} s.` };
    window = { startSec, endSec };
  }
  const requirements = input.requirements?.length
    ? input.requirements.map((req, index) => ({ id: norm(req.id) || `r${index + 1}`, kind: req.kind, text: norm(req.text) || condition }))
    : deriveRequirements(condition, { timed: window !== null });
  if (requirements.length > SHOT_TEST_LIMITS.requirements || new Set(requirements.map((r) => r.id)).size !== requirements.length) {
    return { problem: 'Requirements need unique ids and at most 8 entries.' };
  }
  if (requirements.some((req) => !REQUIREMENT_KINDS.includes(req.kind))) return { problem: 'A requirement has an unknown kind.' };
  return { spec: { condition, window, constraints, requirements } };
}

/**
 * The cheapest render that can exercise the uncertainty: a still settles starting positions, angle and
 * prop side; anything that moves, reacts or sounds needs a clip.
 */
export function planShotTestRoute(requirements) {
  const motion = requirements.filter((req) => MOTION_KINDS.has(req.kind));
  if (motion.length) return { route: 'clip', why: `${motion.map((req) => req.kind).filter((k, i, all) => all.indexOf(k) === i).join(' and ')} can only be judged in motion.` };
  return { route: 'still', why: 'Positions, angle and prop side can be judged on a still; no clip is needed.' };
}

/** A different model's blocking rehearsal is evidence about the layout, not about the production model. */
export function shotTestEvidenceFor({ model, productionModel }) {
  return productionModel && productionModel !== model ? 'rehearsal' : 'production-model';
}

/**
 * Pick the shot whose test would teach the most, with the evidence from the shots themselves.
 * Each shot: `{ shotId, text, actions?, reactions?, cameraConstraints?, acceptanceCriteria? }`.
 * Returns null when no shot shows a risk; `alternatives` lists the other shots that did, best first.
 */
export function suggestShotTest(shots) {
  const scored = [];
  for (const shot of shots) {
    const text = [shot.text, ...(shot.actions || []).map((a) => a.description), ...(shot.reactions || []).map((r) => r.description),
      ...(shot.cameraConstraints || []), ...(shot.acceptanceCriteria || [])].filter(Boolean).join(' . ');
    const cues = CUES.filter((cue) => cue.re.test(text));
    let score = cues.reduce((sum, cue) => sum + cue.weight, 0);
    const reasons = cues.map((cue) => ({ approach: 'an approach', handoff: 'a prop changing hands', reaction: 'a reaction that depends on an earlier event',
      angle: 'a required camera angle', 'prop-side': 'a prop that must be on one side', audio: 'a line that must be heard' }[cue.id]));
    if (cues.length && OBSCURED.test(text)) { score += 1; reasons.push('a body that may hide the detail'); }
    if (shot.reactions?.length) { score += 1; if (!cues.some((cue) => cue.id === 'reaction')) reasons.push('a reaction that depends on an earlier event'); }
    if (score > 0) scored.push({ shotId: shot.shotId, score, reasons, condition: sentenceFor(cues, text),
      requirements: cues.map(({ id, kind, text: label }) => ({ id, kind, text: label })) });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const [best, ...rest] = scored;
  return { shotId: best.shotId, condition: best.condition, reasons: best.reasons, requirements: best.requirements,
    alternatives: rest.map(({ shotId, reasons }) => ({ shotId, reasons })) };
}

const CUE_NOUN = { approach: 'the approach', handoff: 'the handoff', reaction: 'the reaction', angle: 'the requested angle', 'prop-side': 'the prop side', audio: 'the line' };
function sentenceFor(cues, text) {
  if (!cues.length) return text.slice(0, SHOT_TEST_LIMITS.condition);
  const parts = cues.map((cue) => CUE_NOUN[cue.id]);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return `${list[0].toUpperCase()}${list.slice(1)} must be visible.`;
}

const basisInputs = (input) => ({ camera: input.camera ?? null, references: [...(input.references || [])].sort(), motion: input.motion ?? null,
  model: input.model ?? null, lane: input.lane ?? null, seconds: input.seconds ?? null,
  // Keyed only when given, so a caller without them keeps the fingerprints it has on disk.
  ...(input.still ? { still: input.still } : {}), ...(input.continuity ? { continuity: input.continuity } : {}),
  ...(input.speedFps ? { speedFps: input.speedFps } : {}), ...(input.reverse ? { reverse: true } : {}),
  ...(input.reference ? { reference: input.reference } : {}) });
/** Fingerprint of the inputs a result depends on: camera, references, motion, model, timing, speed and reverse, start still, continuity facts and a motion reference's own inputs. */
export const shotTestBasis = (input) => canonicalSnapshotChecksum(basisInputs(input));

const SETTLED = new Set(['pass', 'fail', 'inconclusive']);
export const isSettledShotTest = (test) => SETTLED.has(test.outcome);
/** The newest settled result for `shotId` whose basis still matches, or null: the one to reuse. */
export function currentShotTestResult(tests, shotId, basis) {
  return [...tests].filter((test) => test.shotId === shotId && isSettledShotTest(test) && test.basis === basis)
    .sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)))[0] ?? null;
}

const CAUSE = { angle: 'unsupported-angle', 'prop-side': 'wrong-side' };

/**
 * Pass, fail or inconclusive from what was observed. A motion, reaction or audio requirement is judged only
 * when the clip itself was watched; a final pose or a still leaves it unseen. Angle and prop side are
 * separate requirements, so an unsupported angle is never blamed on the prop (or the reverse).
 */
export function evaluateShotTest({ requirements, observations = [], coverage, refused = false }) {
  if (refused) return { outcome: 'refused', findings: [], remedy: 'The provider refused this render. Reword the action or pick another route; this is not evidence about the shot.' };
  const latest = new Map(observations.map((obs) => [obs.requirementId, obs]));
  const findings = requirements.map((req) => {
    const obs = latest.get(req.id);
    const movesOnly = MOTION_KINDS.has(req.kind) && coverage !== 'clip';
    if (!obs || obs.result === 'unseen') return { requirementId: req.id, kind: req.kind, status: 'unseen', cause: 'not-shown', note: obs?.note || null };
    if (movesOnly) return { requirementId: req.id, kind: req.kind, status: 'unseen', cause: 'needs-motion', note: obs.note || null };
    if (obs.result === 'met') return { requirementId: req.id, kind: req.kind, status: 'met', cause: null, note: obs.note || null };
    return { requirementId: req.id, kind: req.kind, status: 'violated', cause: CAUSE[req.kind] || 'not-as-described', note: obs.note || null };
  });
  const outcome = findings.some((f) => f.status === 'violated') ? 'fail'
    : findings.length && findings.every((f) => f.status === 'met') ? 'pass' : 'inconclusive';
  return { outcome, findings, remedy: remedyFor(outcome, findings) };
}

function remedyFor(outcome, findings) {
  if (outcome === 'pass') return 'The condition was seen. Queue the batch.';
  const bad = findings.filter((f) => f.status === 'violated');
  if (bad.some((f) => f.cause === 'unsupported-angle')) return 'The angle was not produced. Reword the camera, add an angle reference or try a model that supports it before the batch.';
  if (bad.some((f) => f.cause === 'wrong-side')) return 'The prop is on the wrong side. State the side in the prompt or a reference before the batch.';
  if (bad.length) return 'The action was not as described. Correct the action wording or select a take that meets it before paying for another.';
  if (findings.some((f) => f.cause === 'needs-motion')) return 'A still or final pose cannot show motion. Test with a clip, or watch the whole clip, before judging.';
  return 'The detail was not visible. Change the framing or pose so it can be seen, then test again.';
}

/** Every test that no longer matches its shot's current inputs, with the shot it concerns. */
export const staleShotTests = (tests, basisByShot) => tests
  .filter((test) => isSettledShotTest(test) && basisByShot[test.shotId] !== undefined && basisByShot[test.shotId] !== test.basis)
  .map((test) => ({ testId: test.id, shotId: test.shotId }));
