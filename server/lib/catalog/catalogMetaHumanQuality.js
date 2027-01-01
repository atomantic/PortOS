/**
 * The quality report of a Cast MetaHuman candidate: one gate per concern, each either measured by PortOS or reported by the agent.
 *
 * A gate is 'passed', 'failed' or 'not-evaluated'. An agent's answer never
 * fills in for a measurement, a measurement never fills in for looking at a
 * render, and a gate nobody evaluated blocks acceptance like a failed one.
 */

const REGION_NAMES = Object.freeze({
  eyelids: 'eyelids', 'nasal-bridge': 'nasal bridge', 'nasal-wings': 'nasal wings', 'lip-rim': 'lip rim', cheeks: 'cheeks', chin: 'chin',
});
const CHECKS = Object.freeze({
  gradientJump: ({ value, limit }) => `neighboring points pull apart (${value ?? 'not finite'}, limit ${limit})`,
  foldChangeDegrees: ({ value, limit }) => `folds turned ${value} degrees (limit ${limit})`,
  flippedTriangles: ({ value }) => `${value} inverted triangle${value === 1 ? '' : 's'}`,
  collapsedTriangles: ({ value }) => `${value} collapsed triangle${value === 1 ? '' : 's'}`,
  minimumControlTravel: ({ value }) => `the control moves ${Math.round(value * 100)}% as far as in the baseline`,
});
export const CAST_QUALITY_GATES = Object.freeze({
  likeness: 'Likeness', surface: 'Face surface', 'relief-renders': 'Clay and grazing-light renders', 'texture-maps': 'Normal and roughness maps', texture: 'Texture',
  'animation-controls': 'Face controls', blink: 'Blink', 'lip-contact': 'Lip contact', 'facial-animation': 'Facial animation',
});
const AGENT_CHECKS = Object.freeze({ 'relief-renders': 'reliefRenders', texture: 'texture', blink: 'blink', 'lip-contact': 'lipContact', 'facial-animation': 'facialAnimation' });
const LIKENESS_STATUS = { 'reported-met': 'passed', 'not-met': 'failed', plateau: 'failed', 'resource-limit': 'failed' };

const place = ({ region }) => region ? REGION_NAMES[region] : 'outside the named regions';

/** Measured failures as one sentence part: "lip rim: folds turned 57 degrees (limit 30); ...". */
export function describeSurfaceFailures(failures, most = 6) {
  const parts = failures.slice(0, most).map(failure => `${failure.pose === 'neutral' ? '' : `${failure.pose} expression, `}${place(failure)}: ${CHECKS[failure.check](failure)}`);
  return parts.join('; ') + (failures.length > most ? `; and ${failures.length - most} more` : '');
}

/**
 * Against the previous model only, a clean result says nothing about damage
 * that model already had, so it is not a pass. Damage found is still damage.
 */
export function settleSurface(measured, role) {
  if (role !== 'previous-model' || measured.status !== 'accepted') return measured;
  return { ...measured, status: 'not-evaluated', reason: 'missing-baseline', detail: 'The original model is not available, so only changes since the previous model were measured. They added no damage.' };
}

function measuredGates(surface, maps) {
  const unmeasured = surface.status === 'not-evaluated' ? { status: 'not-evaluated', reason: surface.detail } : null;
  const gate = (failures, passed) => failures.length ? { status: 'failed', reason: describeSurfaceFailures(failures) } : unmeasured ?? passed;
  const failures = surface.failures ?? [];
  const unnamed = Object.keys(REGION_NAMES).filter(id => surface.neutral?.regions[id].status === 'not-identified');
  const untested = (surface.expressions ?? []).filter(row => row.status === 'not-evaluated').map(row => row.id);
  const lost = Object.entries(maps).filter(([, state]) => state === 'removed').map(([kind]) => kind);
  const changed = Object.entries(maps).filter(([, state]) => state === 'changed').map(([kind]) => kind);
  return {
    surface: gate(failures.filter(row => row.pose === 'neutral'), { status: 'passed',
      ...(unnamed.length && { reason: `Measured over the whole face mesh. The file does not say where these are: ${unnamed.map(id => REGION_NAMES[id]).join(', ')}.` }) }),
    'animation-controls': gate(failures.filter(row => row.pose !== 'neutral'), untested.length
      ? { status: 'not-evaluated', reason: `The baseline has no working control for: ${untested.join(', ')}.` } : { status: 'passed' }),
    'texture-maps': lost.length ? { status: 'failed', reason: `Removed from the model: ${lost.join(', ')} map.` }
      : changed.length ? { status: 'not-evaluated', reason: `Changed: ${changed.join(', ')} map. Only a render shows whether that is an improvement.` } : { status: 'passed' },
  };
}

/** The saved report: every gate in display order, the measurements behind them, and which gates prevented acceptance. */
export function castQualityReport({ baseline, surface, maps, likeness, checks }) {
  const measured = measuredGates(surface, maps);
  const gates = Object.keys(CAST_QUALITY_GATES).map((id) => {
    if (measured[id]) return { id, source: 'portos-measured', ...measured[id] };
    if (id === 'likeness') return { id, source: 'agent-reported', status: LIKENESS_STATUS[likeness?.status] ?? 'not-evaluated', reason: likeness?.reason ?? 'No likeness target was set.' };
    const answer = checks?.[AGENT_CHECKS[id]];
    return { id, source: 'agent-reported', status: answer && answer.result !== 'not-run' ? answer.result : 'not-evaluated', reason: answer?.note ?? (answer ? 'The agent did not run this check.' : 'The agent did not report this check.') };
  });
  const blockedBy = gates.filter(gate => gate.status !== 'passed').map(gate => gate.id);
  return {
    status: !blockedBy.length ? 'accepted' : gates.some(gate => gate.status === 'failed') ? 'not-accepted' : 'incomplete',
    blockedBy, gates, baseline, surface, maps, ...(checks?.startedFrom && { startedFrom: checks.startedFrom }),
  };
}

/** One plain sentence on the measured surface of a saved model; `quality` is absent on models made before this check. */
export function castSurfaceSummary(quality) {
  const surface = quality?.surface;
  if (surface?.status === 'accepted') return { tone: 'success', text: 'Surface check passed: no new pinches, folds or inverted faces against the original.' };
  if (surface?.status === 'rejected') {
    return { tone: 'error', text: `Surface check failed: ${[...new Set(surface.failures.map(place))].join(', ')}.` };
  }
  return { tone: 'warning', text: surface ? `Surface not checked. ${surface.detail}` : 'Surface not checked: this model was made before PortOS measured it.' };
}
