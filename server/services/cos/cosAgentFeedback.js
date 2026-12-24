/**
 * CoS Agent Feedback Module
 *
 * Optional per-agent run rating. Nothing asks for one, counts it or lists it as due.
 * Extracted from the former monolithic cosAgents.js (issue #2530).
 *
 * The `cosAgents.js` barrel that used to re-export this module is retired
 * (#3450) — callers import from here directly.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cosEvents, emitLog } from './cosEvents.js';
import { loadState, saveState, withStateLock } from './cosState.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { loadAgentIndex, getAgentDir, writeArchivedAgentMetadata } from './cosAgentIndex.js';
import { ServerError } from '../../lib/errorHandler.js';
import { extractTaskType } from '../../lib/taskTypeBucket.js';
import { recordUserAction } from '../userActions.js';
import {
  FEEDBACK_RATINGS,
  feedbackArchiveDate,
  isAgentFeedbackUpdateTarget,
  isFeedbackRating,
} from '../../lib/cos/cosAgentFeedback.js';

/** The archived record and its path, or null when it is absent or unreadable. */
async function readArchivedAgent(agentId, dateBucket) {
  const metadataPath = join(getAgentDir(agentId, dateBucket), 'metadata.json');
  const content = await readFile(metadataPath, 'utf8').catch(() => null);
  const raw = content === null ? null : safeJSONParse(content, null, { allowArray: false });
  if (!raw || typeof raw !== 'object') return null;
  return { metadataPath, agent: { ...raw, id: raw.id || raw.agentId || agentId } };
}

// Submit feedback for a completed agent.
//
// The operator-action ledger write (#5594) happens AFTER the state lock releases,
// not inside it: a rating is a human verdict every caller should record, so it
// belongs at this one boundary rather than in the HTTP route — but nesting a DB
// write inside the CoS state lock would hold the lock across an I/O round trip
// for a log line. The lock's own failures still reject before anything is logged.
export async function submitAgentFeedback(agentId, feedback) {
  if (!isFeedbackRating(feedback?.rating)) {
    throw new ServerError(`rating must be one of: ${FEEDBACK_RATINGS.join(', ')}`, {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  // Lazy index migration takes backup admission. Resolve it before the state
  // lock so a cut cannot invert admission/state-lock order during first access.
  const idx = await loadAgentIndex();

  const result = await withStateLock(async () => {
    const state = await loadState();
    const feedbackData = {
      rating: feedback.rating,
      comment: feedback.comment || null,
      submittedAt: new Date().toISOString()
    };

    // Try state first (recently completed agents still in state)
    if (state.agents[agentId]) {
      const agent = state.agents[agentId];
      if (!isAgentFeedbackUpdateTarget(agent)) {
        throw new ServerError('Can only submit feedback for completed agents', { status: 400, code: 'INVALID_STATE' });
      }
      state.agents[agentId] = { ...agent, feedback: feedbackData };
      await saveState(state);

      // Also update on-disk metadata, so the rating survives state eviction.
      const dateBucket = feedbackArchiveDate(agent);
      const archived = await readArchivedAgent(agentId, dateBucket);
      if (archived) {
        await writeArchivedAgentMetadata(dirname(archived.metadataPath), { ...archived.agent, feedback: feedbackData });
      }

      emitLog('info', `Feedback received for agent ${agentId}: ${feedback.rating}`, { agentId, rating: feedback.rating });
      return { success: true, agent: state.agents[agentId], feedbackData };
    }

    // Agent not in state — look up from disk via the preloaded index
    const dateStr = idx.get(agentId);
    if (!dateStr) throw new ServerError('Agent not found', { status: 404, code: 'NOT_FOUND' });

    const archived = await readArchivedAgent(agentId, dateStr);
    if (!archived) throw new ServerError('Agent not found', { status: 404, code: 'NOT_FOUND' });
    if (!isAgentFeedbackUpdateTarget(archived.agent)) {
      throw new ServerError('Can only submit feedback for completed agents', { status: 400, code: 'INVALID_STATE' });
    }

    const updated = { ...archived.agent, feedback: feedbackData };
    await writeArchivedAgentMetadata(dirname(archived.metadataPath), updated);

    emitLog('info', `Feedback received for agent ${agentId}: ${feedback.rating}`, { agentId, rating: feedback.rating });
    return { success: true, agent: { ...updated, id: agentId }, feedbackData };
  }, 'submitAgentFeedback');

  const { feedbackData, ...response } = result;
  cosEvents.emit('agent:feedback', { agentId, feedback: feedbackData });
  await recordUserAction({
    type: 'cos.agent.feedback',
    target: agentId,
    targetName: response.agent?.metadata?.taskDescription,
    summary: `Rated agent ${agentId} ${feedbackData.rating}`,
    payload: {
      agentId,
      taskId: response.agent?.taskId ?? null,
      rating: feedbackData.rating,
      comment: feedbackData.comment,
      taskType: extractTaskType({
        description: response.agent?.metadata?.taskDescription,
        metadata: response.agent?.metadata,
        taskType: response.agent?.metadata?.taskType,
      }),
    },
    source: { service: 'cosAgentFeedback', fn: 'submitAgentFeedback' },
    happenedAt: feedbackData.submittedAt,
    dedupeKey: `cos.agent.feedback:${agentId}:${feedbackData.submittedAt}`,
  });
  return response;
}
