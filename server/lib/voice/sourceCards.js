// Project annotated voice tool results into a bounded, validated source-card envelope.

import { z } from '../schema/index.js';
import { goalHorizonEnum } from '../identityValidation.js';
import { askSourceId } from '../askConversationIds.js';
import {
  isVoiceSourceHref, MAX_VOICE_SOURCE_CARDS, mergeVoiceSourceCards, voiceBrainRecordHref, voiceGoalHref, voiceInboxHref,
} from './voiceSourceRoutes.js';

const cardSchema = z.strictObject({
  id: z.string().min(1).max(220),
  kind: z.enum(['brain_inbox', 'brain_record', 'goal', 'note', 'ask_source']),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().min(1).max(100).optional(),
  href: z.string(),
}).refine(({ kind, id, href }) => isVoiceSourceHref(kind, id, href));

export const voiceSourceCardsSchema = z.array(cardSchema).max(MAX_VOICE_SOURCE_CARDS);

const makeCard = (kind, id, title, href, subtitle) => {
  if (typeof title !== 'string') return null;
  const text = title.trim().replace(/\s+/g, ' ');
  const card = cardSchema.safeParse({
    kind, id, href, title: text.length > 120 ? `${text.slice(0, 119)}…` : text,
    ...(subtitle && { subtitle }),
  });
  return card.success ? card.data : null;
};

const inboxCard = ({ id, text, date }) =>
  makeCard('brain_inbox', id, text, voiceInboxHref(id), /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined);

const goalCard = ({ id, title, horizon, progress }) => {
  const parts = [];
  if (goalHorizonEnum.safeParse(horizon).success) parts.push(horizon === 'lifetime' ? 'Lifetime' : `${horizon} goal`);
  if (Number.isFinite(progress) && progress >= 0 && progress <= 100) parts.push(`${progress}% complete`);
  return makeCard('goal', id, title, voiceGoalHref(id), parts.join(' · '));
};

const askCard = ({ id, kind, title, href }) => {
  if (typeof id !== 'string' || typeof href !== 'string') return null;
  if (kind === 'goal' && id.startsWith('goal:')) {
    const goalId = id.slice('goal:'.length);
    if (href === voiceGoalHref(goalId)) return goalCard({ id: goalId, title });
  }
  if (kind === 'brain-note') {
    const [, subkind, recordId] = id.split(':');
    if (id !== askSourceId('brain-note', `${subkind}:${recordId}`)) return null;
    if (subkind === 'inbox' && href === voiceInboxHref(recordId)) return inboxCard({ id: recordId, text: title });
    const type = { idea: 'ideas', project: 'projects' }[subkind];
    if (href === voiceBrainRecordHref(type, recordId)) return makeCard('brain_record', recordId, title, href);
  }
  if (kind === 'catalog' || kind === 'memory') return makeCard('ask_source', id, title, href);
  return null;
};

const cardsFrom = (rows, toCard) => Array.isArray(rows)
  ? mergeVoiceSourceCards([], rows.filter(Boolean).map(toCard)) : [];

export function buildVoiceSourceCards(name, result) {
  if (result?.ok !== true) return [];
  switch (name) {
    case 'brain_search': return cardsFrom(result.hits, inboxCard);
    case 'brain_list_recent': return cardsFrom(result.items, inboxCard);
    case 'brain_capture': return mergeVoiceSourceCards([], [inboxCard(result)]);
    case 'goal_list': return cardsFrom(result.goals, goalCard);
    case 'goal_update_progress': return mergeVoiceSourceCards([], [goalCard({ ...result, progress: result.current })]);
    case 'goal_log_note': return mergeVoiceSourceCards([], [goalCard(result)]);
    case 'ui_ask': return cardsFrom(result.sources, askCard);
    default: return [];
  }
}
