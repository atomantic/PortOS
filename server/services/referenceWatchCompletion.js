/**
 * Advance each reference's `lastReviewedSha` when a reference-watch run delivers,
 * so the next run only reads newer commits. Both dispatch paths record what the
 * run was handed on `metadata.referenceWatchPins`; a failed, blocked or
 * unreported run leaves every pin where it was.
 */
import { isTaskDeliveryComplete } from '../lib/agent/agentOutcome.js';
import { cosEvents } from './cos/cosEvents.js';
import { getTaskById } from './cos/cosTaskStore.js';
import { markReferenceRepoReviewed } from './referenceRepos.js';

async function advancePins(taskId) {
  const metadata = (await getTaskById(taskId))?.metadata;
  if (metadata?.analysisType !== 'reference-watch' || !Array.isArray(metadata.referenceWatchPins)) return;
  for (const pin of metadata.referenceWatchPins) {
    await markReferenceRepoReviewed(metadata.app, pin.refId, pin.head, { expected: pin }).then(
      (ref) => console.log(ref
        ? `📌 Reference "${ref.name}" reviewed up to ${pin.head.slice(0, 8)}`
        : `⏭️ Reference ${pin.refId} changed during the run; leaving its review pin`),
      (err) => (err.code === 'REFERENCE_REPO_NOT_FOUND'
        ? console.log(`⏭️ Reference ${pin.refId} was removed during the run; no pin to move`)
        : console.error(`❌ Could not advance review pin for reference ${pin.refId}: ${err.message}`)),
    );
  }
}

/** `agent:completed` handler; only verified delivery moves a pin. */
export function onReferenceWatchAgentCompleted(agent) {
  if (!agent?.taskId || !isTaskDeliveryComplete(agent)) return null;
  return advancePins(agent.taskId)
    .catch((err) => console.error(`❌ Reference-watch follow-up for task ${agent.taskId} failed: ${err.message}`));
}

let listening = false;

/** Arm the completion listener. Called once at boot; starts no agent. */
export function startReferenceWatchCompletionListener() {
  if (listening) return;
  listening = true;
  cosEvents.on('agent:completed', onReferenceWatchAgentCompleted);
}
