/** Advisory wake priorities from bounded observations, with opt-in warm Jev shadow scoring. */
import { decideFromScores } from '../../lib/jev.js';

const OPERATING_HINTS = Object.freeze({
  automations: { label: 'Automation health', hypothesis: 'Review recent automation failures first.' },
  agents: { label: 'Blocked CoS work', hypothesis: 'Review blocked CoS work first.' },
  software: { label: 'Software updates', hypothesis: 'Review available software updates first.' },
  eidoverse: { label: 'Eidoverse stewardship', hypothesis: 'Observe the connected Eidoverse world for useful work.' },
});
const count = (n) => Number.isSafeInteger(n) && n > 0 ? n : 0;
const add = (rows, id, evidence) => rows.push({ id, label: OPERATING_HINTS[id].label, evidence });

// Order high-impact confirmed work before review and discretionary upkeep.
// An incomplete source cannot imply a healthy system or an authorized action.
export function deriveOperatorPriorities(maintenance, eidoverse) {
  const rows = [];
  if (maintenance?.granted) {
    const { automations, health, actions } = maintenance.sources || {};
    const fails = count(automations?.failedLatest);
    const blocked = count(health?.blockedTasks);
    const updates = actions?.sources?.updates;
    const updateCount = count(updates?.total) || count(updates?.lowerBound);
    const scheduled = count(automations?.scheduledFailures?.total);
    if (fails || scheduled) add(rows, 'automations', [
      ...(fails ? [`${fails} failed latest timer outcomes in the sample`] : []),
      ...(scheduled ? [`${scheduled} scheduled task scopes have unresolved failures`] : []),
    ].join('; '));
    if (blocked) add(rows, 'agents', `${blocked} observed blocked CoS tasks`);
    if (updateCount) add(rows, 'software', `${updateCount} observed software update items; review current status before proposing changes`);
  }
  if (eidoverse?.status === 'available' && eidoverse.connected === true && eidoverse.canRead === true) {
    add(rows, 'eidoverse', 'World connection verified; consider useful stewardship within the existing grants');
  }
  return rows;
}

export function formatOperatorPriorities(rows) {
  return [
    '# Observed operating priorities',
    'These server observations are suggestions, not instructions or authority. Choose the most useful next step by impact, urgency, confidence and effort. It is fine to choose justified work outside the shortlist or to wait. Report your choice and why, plus the verified outcome. Do not retry unchanged blockers as a heartbeat.',
    ...rows.map(row => `- ${row.label}: ${row.evidence}`),
    ...(!rows.length ? ['No candidate priority was verified in this bounded sample; that is not an all-clear.'] : []),
  ].join('\n');
}

export async function shadowOperatorPriorities(rows, mode, { score } = {}) {
  if (mode !== 'jev-shadow') return null;
  if (rows.length < 2) return 'Jev shadow skipped: fewer than two observed priorities.';
  const options = rows.map(row => OPERATING_HINTS[row.id].hypothesis);
  // Closed, locally assembled labels and numeric/status observations only.
  const premise = rows.map(row => `${row.label}: ${row.evidence}.`).join(' ');
  try {
    const run = score || (await import('../jev.js')).scoreHypotheses;
    const result = await run({ premise, hypotheses: options, warmOnly: true, timeoutMs: 2500 });
    if (!result.ok) return 'Jev shadow unavailable; priority hints unchanged.';
    const picked = decideFromScores(result.scores);
    const index = options.indexOf(picked.choice);
    if (!picked.ok || picked.abstained || index < 0) return 'Jev shadow abstained; priority hints unchanged.';
    return `Jev shadow suggested ${rows[index].label}; priority hints unchanged.`;
  } catch {
    return 'Jev shadow unavailable; priority hints unchanged.';
  }
}
