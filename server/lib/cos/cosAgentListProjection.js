// What a CoS agent LIST response may carry.
//
// CoS HTTP list responses and websocket agent rows carry bounded previews.
// Descriptions can contain pasted prompts; legacy task/simplify summaries can
// contain entire transcripts. Details remain available from GET /agents/:id
// when the reader expands a card or opens Resume/Relaunch. Project only at the
// transport boundary: reports and other service callers need the full records.
import { isPlainObject } from '../objects.js';
import { clampToCharLimit } from '../textUtils.js';

export const AGENT_LIST_DESCRIPTION_CHARS = 2000;

/**
 * Project one agent record into its list shape: no transcript, and a bounded
 * description and summaries that say when they were clipped.
  * Applied at the route layer only: getAgents and getAgentsByDate also feed the weekly digest and CoS reports, which need the whole task text.
 */
export function toAgentListItem(agent) {
  const { output, ...rest } = agent;
  if (!rest.metadata) return rest;
  const metadata = { ...rest.metadata };
  for (const field of ['taskDescription', 'taskSummary', 'simplifySummary']) {
    const { text, truncated } = clampToCharLimit(metadata[field], AGENT_LIST_DESCRIPTION_CHARS);
    if (truncated) {
      metadata[field] = text;
      metadata[`${field}Truncated`] = true;
    }
  }
  return { ...rest, metadata };
}

// Match full stored fields before clipping the transport preview.
export function agentMatchesHistorySearch(agent, query) {
  const { metadata, result } = agent;
  return [agent.id, agent.status, metadata?.taskDescription, metadata?.provider,
    metadata?.providerId, metadata?.providerName, metadata?.model, result?.error]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(query));
}

export const toAgentListItems = (agents) => agents.map(toAgentListItem);

const HOST_DETAIL_KEY = /(path|cwd|workspace|gitdir)$|^tuiCommand$/i;

/**
 * An agent record without the host paths and the launch line in it, for a caller without host control. It goes by the
 * name of a key at any depth, because spawn, claims, cleanup and recovery each stamp their own path fields.
 */
export function withoutHostDetails(value) {
  if (Array.isArray(value)) return value.map(withoutHostDetails);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !HOST_DETAIL_KEY.test(key))
    .map(([key, entry]) => [key, withoutHostDetails(entry)]));
}
