// Build and validate exact, same-instance routes for Voice source cards.
import { askSourceId } from '../askConversationIds.js';

export const MAX_VOICE_SOURCE_CARDS = 3;
const ID = '[a-zA-Z0-9_-]{1,160}';
const recordId = new RegExp(`^${ID}$`);
const catalogType = '[a-z][a-z0-9-]{0,31}';
const catalogTypeId = new RegExp(`^${catalogType}$`);

export const isVoiceSourceId = (id) => typeof id === 'string' && id === id.trim() && recordId.test(id);

export const voiceGoalHref = (id) =>
  isVoiceSourceId(id) ? `/goals/list/${encodeURIComponent(id)}` : undefined;

export const voiceInboxHref = (id) =>
  isVoiceSourceId(id) ? `/brain/inbox?item=${encodeURIComponent(id)}` : undefined;

export const voiceMemoryHref = (id) =>
  isVoiceSourceId(id) ? `/cos/memory/${encodeURIComponent(id)}` : undefined;

export function voiceBrainRecordHref(type, id) {
  if (!isVoiceSourceId(id)) return undefined;
  if (type === 'ideas') return `/brain/memory/ideas/${encodeURIComponent(id)}`;
  if (type === 'projects') return `/brain/memory/projects/${encodeURIComponent(id)}`;
  return undefined;
}

export const voiceCatalogHref = (type, id) =>
  typeof type === 'string' && type === type.trim() && catalogTypeId.test(type) && isVoiceSourceId(id) ? `/catalog/${type}/${encodeURIComponent(id)}` : undefined;

const brainRecordRoute = new RegExp(`^/brain/memory/(?:ideas|projects)/${ID}$`);
const catalogRoute = new RegExp(`^/catalog/${catalogType}/${ID}$`);

export function isVoiceSourceHref(kind, id, href) {
  if (typeof href !== 'string' || !href || /\s/.test(href)) return false;
  switch (kind) {
    case 'goal': return href === voiceGoalHref(id);
    case 'brain_inbox': return href === voiceInboxHref(id);
    case 'brain_record':
    case 'note': return brainRecordRoute.test(href) && href.endsWith(`/${id}`);
    case 'ask_source':
      if (typeof id === 'string' && id.startsWith('memory:')) return href === voiceMemoryHref(id.slice('memory:'.length));
      return catalogRoute.test(href) && id === askSourceId('catalog', href.slice('/catalog/'.length).replace('/', ':'));
    default: return false;
  }
}

export function mergeVoiceSourceCards(existing, incoming) {
  const byHref = new Map(existing.map(card => [card.href, card]));
  for (const card of incoming) {
    if (byHref.size === MAX_VOICE_SOURCE_CARDS) break;
    if (card && !byHref.has(card.href)) byHref.set(card.href, card);
  }
  return [...byHref.values()];
}
