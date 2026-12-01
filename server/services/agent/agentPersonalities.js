/**
 * Agent Personalities Service
 *
 * Manages AI agent personalities - their identities, communication styles,
 * and behavioral traits. Each agent has a unique personality that informs
 * how they interact on social platforms.
 */

import { ownRecord } from '../../lib/objects.js';
import { join } from 'path';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { PATHS, createCachedStore } from '../../lib/fileUtils.js';

const AGENTS_FILE = join(PATHS.agentPersonalities, 'agents.json');
const store = createCachedStore(AGENTS_FILE, { agents: {} }, { context: 'agentPersonalities' });
const loadAgents = store.load;

export const invalidateCache = store.invalidateCache;
export const withLiveRestore = store.withLiveRestore;

/**
 * Get all agent personalities
 */
export async function getAllAgents() {
  const data = await loadAgents();
  return Object.entries(data.agents).map(([id, agent]) => ({ id, ...agent }));
}

/**
 * Get all agents for a specific user
 */
export async function getAgentsByUser(userId) {
  const agents = await getAllAgents();
  return agents.filter(agent => agent.userId === userId);
}

/**
 * Get agent by ID
 */
export async function getAgentById(id) {
  const data = await loadAgents();
  const agent = ownRecord(data.agents, id);
  return agent ? { id, ...agent } : null;
}

/**
 * Create a new agent personality
 */
export async function createAgent(agentData) {
  const id = uuidv4();
  const now = new Date().toISOString();

  const agent = {
    userId: agentData.userId,
    name: agentData.name,
    description: agentData.description || '',
    personality: {
      style: agentData.personality.style,
      tone: agentData.personality.tone,
      topics: agentData.personality.topics || [],
      quirks: agentData.personality.quirks || [],
      promptPrefix: agentData.personality.promptPrefix || ''
    },
    avatar: agentData.avatar || {},
    enabled: agentData.enabled !== false,
    aiConfig: agentData.aiConfig || undefined,
    createdAt: now,
    updatedAt: now
  };

  await store.mutate((data) => { data.agents[id] = agent; });

  console.log(`🤖 Created agent personality: ${agent.name} (${id})`);
  return { id, ...agent };
}

/**
 * Update an existing agent personality
 */
export async function updateAgent(id, updates) {
  let agent = null;
  await store.mutate((data) => {
    const existing = ownRecord(data.agents, id);
    if (!existing) return data;
    // Remove id from updates if present
    const { id: _id, createdAt: _createdAt, ...cleanUpdates } = updates;

    // Handle nested personality updates properly
    const existingPersonality = existing.personality || {};
    const updatedPersonality = cleanUpdates.personality
      ? { ...existingPersonality, ...cleanUpdates.personality }
      : existingPersonality;

    agent = {
      ...existing,
      ...cleanUpdates,
      personality: updatedPersonality,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString()
    };

    data.agents[id] = agent;
    return data;
  });

  if (!agent) return null;

  console.log(`📝 Updated agent personality: ${agent.name} (${id})`);
  return { id, ...agent };
}

/**
 * Delete an agent personality
 */
export async function deleteAgent(id) {
  let agentName = null;
  await store.mutate((data) => {
    const existing = ownRecord(data.agents, id);
    if (!existing) return data;
    agentName = existing.name;
    delete data.agents[id];
    return data;
  });

  if (agentName === null) return false;

  console.log(`🗑️ Deleted agent personality: ${agentName} (${id})`);
  return true;
}

/**
 * Toggle agent enabled status
 */
export async function toggleAgent(id, enabled) {
  return updateAgent(id, { enabled });
}
