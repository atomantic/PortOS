/**
 * Promote an "Ask Yourself" assistant turn into a Brain note, CoS task, or
 * Goal progress entry.
 *
 * This is the single source of truth for the promote-a-turn orchestration —
 * extracted out of the `POST /api/ask/:id/turns/:turnId/promote` route so the
 * cross-domain Review Queue can promote an Ask answer in place (picking the
 * latest assistant turn for the caller) without duplicating the brain/task/goal
 * dispatch or the pin-on-promote behaviour.
 *
 * It lives in its own module (rather than `askConversations.js`) so the leaf
 * storage layer keeps its no-upstream-imports property — only this orchestrator
 * reaches across to brain/cos/identity.
 */

import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';
import { ServerError } from '../lib/errorHandler.js';
import * as convs from './askConversations.js';
import * as brainService from './brain/brain.js';
import { addTask } from './cos/cosTaskStore.js';
import * as identityService from './identity.js';
import { userLocalToday } from './userTimezone.js';

// The description is the task's short title (and duplicate key). A longer answer
// travels whole in `context`, which the agent prompt includes.
const TASK_DESCRIPTION_MAX = 280;
const queuePromotion = createKeyCachedQueue();

/**
 * Find the latest assistant turn in a conversation that carries promotable
 * (non-empty) content. Returns null when none exists — distinct from a
 * not-found conversation, so callers can map the two to different statuses.
 */
export function latestAssistantTurn(conversation) {
  const turns = Array.isArray(conversation?.turns) ? conversation.turns : [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn?.role === 'assistant' && (turn.content || '').trim()) return turn;
  }
  return null;
}

/**
 * Promote a single assistant turn into the chosen target.
 *
 * @param {object} args
 * @param {string} args.conversationId
 * @param {object} args.turn            the resolved assistant turn (content validated by caller)
 * @param {'brain'|'task'|'goal'} args.target
 * @param {'LOW'|'MEDIUM'|'HIGH'} [args.priority]  task target only
 * @param {string} [args.goalId]        goal target only
 * @returns {Promise<{ target, ref, conversation }>}
 *
 * Always pins the conversation (`promoted: true`) so anything the user saved
 * elsewhere survives the 30-day auto-expiry sweep.
 */
async function promoteTurnContent({ conversationId, turn, target, priority = 'MEDIUM', goalId }) {
  const content = (turn?.content || '').trim();
  if (!content) {
    throw new ServerError('Turn has no content to promote', { status: 400, code: 'EMPTY_CONTENT' });
  }

  let ref;
  if (target === 'brain') {
    const result = await brainService.captureThought(content);
    ref = { type: 'brain', id: result?.inboxLog?.id };
  } else if (target === 'task') {
    const truncated = content.length > TASK_DESCRIPTION_MAX;
    const description = truncated ? `${content.slice(0, TASK_DESCRIPTION_MAX - 1)}…` : content;
    const reference = `Promoted from Ask Yourself conversation ${conversationId}`;
    const result = await addTask({
      description,
      priority,
      context: truncated ? `${reference}\n\nFull answer:\n\n${content}` : reference,
    }, 'user');
    if (result?.duplicate) {
      throw new ServerError('A task with this description is already pending', { status: 409, code: 'DUPLICATE_TASK' });
    }
    ref = { type: 'task', id: result?.id };
  } else if (target === 'goal') {
    if (!goalId) throw new ServerError('goalId is required for goal target', { status: 400, code: 'VALIDATION_ERROR' });
    const today = await userLocalToday();
    const entry = await identityService.addProgressEntry(goalId, {
      date: today,
      note: content,
      durationMinutes: null,
    });
    if (!entry) throw new ServerError('Goal not found', { status: 404, code: 'NOT_FOUND' });
    ref = { type: 'goal', id: goalId, entryId: entry.id };
  } else {
    throw new ServerError(`Unknown promote target "${target}"`, { status: 400, code: 'VALIDATION_ERROR' });
  }

  const conversation = await convs.recordTurnPromotion(conversationId, turn.id, {
    target,
    targetId: ref.id,
    ...(ref.entryId ? { entryId: ref.entryId } : {}),
  });
  return { target, ref, conversation };
}

// Re-read inside the queue so simultaneous clicks share the recorded result.
function promoteStoredTurn({ conversationId, target, goalId, priority }, findTurn) {
  return queuePromotion(conversationId, async () => {
    const conversation = await convs.getConversation(conversationId);
    if (!conversation) throw new ServerError('Conversation not found', { status: 404, code: 'NOT_FOUND' });
    const turn = findTurn(conversation);
    const saved = turn.promotions?.find((entry) =>
      entry.target === target && (target !== 'goal' || entry.targetId === goalId));
    if (saved) {
      const ref = { type: target, id: saved.targetId, ...(saved.entryId ? { entryId: saved.entryId } : {}) };
      return { target, ref, conversation };
    }
    return promoteTurnContent({ conversationId, turn, target, priority, goalId });
  });
}

export function promoteTurnById(args) {
  return promoteStoredTurn(args, (conversation) => {
    const turn = conversation.turns?.find((entry) => entry.id === args.turnId);
    if (!turn) throw new ServerError('Turn not found', { status: 404, code: 'NOT_FOUND' });
    if (turn.role !== 'assistant') {
      throw new ServerError('Only assistant turns can be promoted', { status: 400, code: 'VALIDATION_ERROR' });
    }
    return turn;
  });
}

// The Review Queue addresses the latest answer without needing a turn id.
export function promoteLatestAssistantTurn(args) {
  return promoteStoredTurn(args, (conversation) => {
    const turn = latestAssistantTurn(conversation);
    if (!turn) {
      throw new ServerError('Conversation has no assistant answer to promote', { status: 404, code: 'NO_ASSISTANT_TURN' });
    }
    return turn;
  });
}
