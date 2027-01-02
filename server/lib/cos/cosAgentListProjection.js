// What a CoS agent LIST response may carry.
//
// CoS HTTP list responses and websocket agent rows carry bounded previews.
// Descriptions can contain pasted prompts; legacy task/simplify summaries can
// contain entire transcripts. Details remain available from GET /agents/:id
// when the reader expands a card or opens Resume/Relaunch. Project only at the
// transport boundary: reports and other service callers need the full records.
import { win32 } from 'node:path';
import { isPlainObject, openFields } from '../objects.js';
import { clampToCharLimit } from '../textUtils.js';

export const AGENT_LIST_DESCRIPTION_CHARS = 2000;

/**
 * Project one agent record into its list shape: no transcript, and a bounded
 * description and summaries that say when they were clipped.
 * Applied at the route layer only: getAgents and getAgentsByDate also feed CoS reports, which need the whole task text.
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
 * An agent record without the host paths and the launch line in it, for a verified peer. It goes by the name of a key
 * at any depth, because spawn, claims, cleanup and recovery each stamp their own path fields. A map keyed by checkout
 * path (`cleanupOutcomes`) loses those entries: win32.isAbsolute covers POSIX, drive-letter and UNC forms.
 */
export function withoutHostDetails(value) {
  if (Array.isArray(value)) return value.map(withoutHostDetails);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !HOST_DETAIL_KEY.test(key) && !win32.isAbsolute(key))
    .map(([key, entry]) => [key, withoutHostDetails(entry)]));
}

const openThrough = (access) => (value) => (isPlainObject(value) ? openFields(value, access) : null);

/**
 * What anyone without host control or a peer credential may read of an agent record. The list is an open read, so on an
 * install with no password any device on the network gets it: task text, summaries, memory excerpts, tracker tickets
 * and failure text stay private (#26338). A field with no row is left out, so a new field starts private.
 */
const AGENT_READ_ACCESS = Object.freeze({
  id: 'open',
  taskId: 'open',
  status: 'open',
  startedAt: 'open',
  completedAt: 'open',
  deliveryPending: 'open',
  metadata: openThrough(Object.freeze({
    taskType: 'open',
    taskApp: 'open',
    taskAppName: 'open',
    workspaceName: 'open',
    phase: 'open',
    provider: 'open',
    providerId: 'open',
    providerName: 'open',
    providerType: 'open',
    model: 'open',
    modelTier: 'open',
    effort: 'open',
    executionMode: 'open',
  })),
  result: openThrough(Object.freeze({ success: 'open', duration: 'open', validationPassed: 'open', awaitingGithubCi: 'open' })),
});

export const openAgent = (agent) => openFields(agent, AGENT_READ_ACCESS);
