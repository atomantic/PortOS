/**
 * Memory Extractor Service
 *
 * Extracts memories from agent output and task completion.
 * Supports structured MEMORY blocks and pattern-based extraction.
 */

import { createMemory, searchMemories, getMemories, withPendingMemories } from './memoryBackend.js';
import { generateMemoryEmbedding } from './memoryEmbeddings.js';
import { cosEvents } from '../cos/cosEvents.js';
import * as notifications from '../notifications.js';
import { classifyMemories, getConfig } from './memoryClassifier.js';
import { createMemoryExtractionGate, MEMORY_GATE_SKIPPED } from './memoryExtractionGate.js';
import { getDomainAutonomyMode } from '../cos/cosState.js';
import { getDomainBudgetStatus, recordDomainUsage } from '../domainUsage.js';
import {
  memoryTypeEnum, MEMORY_CONTENT_MAX_LENGTH, MEMORY_CATEGORY_MAX_LENGTH, MEMORY_TAG_MAX_LENGTH, MEMORY_MAX_TAGS
} from '../../lib/memoryValidation.js';

const DEDUP_SIMILARITY_THRESHOLD = 0.82;

/**
 * Parse structured MEMORY blocks from agent output
 * Format:
 * <MEMORY type="learning" category="codebase" confidence="0.9">
 * Content here
 * Tags: tag1, tag2
 * </MEMORY>
 */
function parseMemoryBlocks(output) {
  const memories = [];
  const memoryRegex = /<MEMORY\s+([^>]*)>([\s\S]*?)<\/MEMORY>/gi;

  let match;
  while ((match = memoryRegex.exec(output)) !== null) {
    const attrs = match[1];
    const content = match[2].trim();

    // Parse attributes
    const type = attrs.match(/type="([^"]+)"/)?.[1] || 'observation';
    const category = attrs.match(/category="([^"]+)"/)?.[1] || 'other';
    const confidence = parseFloat(attrs.match(/confidence="([^"]+)"/)?.[1] || '0.8');

    // Extract tags from content
    const tagsMatch = content.match(/Tags?:\s*(.+)$/mi);
    const tags = tagsMatch ? tagsMatch[1].split(',').map(t => t.trim()) : [];
    const cleanContent = content.replace(/Tags?:\s*.+$/mi, '').trim();

    memories.push({
      type,
      category,
      confidence,
      content: cleanContent,
      tags,
      structured: true
    });
  }

  return memories;
}

/**
 * Extract implicit patterns from agent output
 * Focuses on user preferences and values — not implementation details
 */
function extractPatterns(output) {
  const memories = [];
  let match;

  // Pattern: "User prefers..." or "The user wants..." or "User values..."
  const prefersRegex = /(?:The\s+)?user\s+(?:prefers|wants|likes|requested|values|cares about|insists on|prioritizes|expects)\s+(.+?)(?:\.|$)/gi;
  while ((match = prefersRegex.exec(output)) !== null) {
    const content = match[1].trim();
    // Only keep if substantive (not just a single word or implementation detail)
    if (content.length >= 15 && !isImplementationDetail(content)) {
      memories.push({
        type: 'preference',
        content: `User prefers ${content}`,
        confidence: 0.8,
        category: 'preferences',
        tags: ['user-preference']
      });
    }
  }

  // Pattern: User pushed back on something (reveals values)
  const pushbackRegex = /user\s+(?:pushed back on|rejected|didn't like|asked (?:us|me) to (?:change|redo|fix))\s+(.+?)(?:\.|$)/gi;
  while ((match = pushbackRegex.exec(output)) !== null) {
    const content = match[1].trim();
    if (content.length >= 15 && !isImplementationDetail(content)) {
      memories.push({
        type: 'preference',
        content: `User pushed back on: ${content}`,
        confidence: 0.8,
        category: 'values',
        tags: ['user-feedback', 'values']
      });
    }
  }

  return memories;
}

/**
 * Check if content is an implementation detail rather than a user insight
 */
function isImplementationDetail(content) {
  const lower = content.toLowerCase();

  // File paths, function names, component references
  if (/\.(jsx?|tsx?|css|json|md|py|sh|yml)\b/i.test(content)) return true;
  if (/(?:function|class|component|const|import|export|require)\s/i.test(content)) return true;

  // Specific code references (line numbers, variable names with dots)
  if (/\b(?:line\s+\d+|\.js\b|\.ts\b)/i.test(content)) return true;
  if (/[a-z]+\.[a-z]+\(/i.test(content)) return true;

  // CSS/styling specifics
  if (/\b(?:\d+px|#[0-9a-f]{3,8}|p[xytblr]-\d|sm:|md:|lg:)\b/i.test(content)) return true;

  // Package/dependency names
  if (/\b(?:npm|yarn|package\.json|node_modules|import\s+\{)\b/i.test(content)) return true;

  // Port numbers, URLs, endpoints
  if (/(?:port\s+\d{4}|localhost|\/api\/|endpoint)/i.test(content)) return true;

  // Architecture descriptions (easily discoverable)
  if (/\b(?:uses?\s+(?:express|react|vite|pm2|socket\.io|zod))\b/i.test(lower)) return true;
  if (/\b(?:monorepo|middleware|route\s+handler|service\s+layer)\b/i.test(lower)) return true;

  return false;
}

// PostgreSQL text refuses NUL, and a federation peer skips a row carrying one. A
// lone surrogate becomes U+FFFD here, as UTF-8 storage would, so tags that store
// alike also dedupe alike.
const cleanString = value => (typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '').trim() : '');

// Cut well-formed text at `max` UTF-16 units, backing off one unit rather than
// splitting a surrogate pair, so the result stays a prefix of the input.
function truncateText(text, max) {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end).trim();
}

/**
 * Bound one extracted memory to the fields a stored memory may hold, so every
 * row this extractor writes also passes a peer's `syncMemoryItemSchema` (#21536).
 * Both the `<MEMORY>` block parser and the LLM classifier hand over free-form
 * type, tag and content values. Returns null when no content remains.
 */
function normalizeExtractedMemory(memory) {
  const content = truncateText(cleanString(memory.content), MEMORY_CONTENT_MAX_LENGTH);
  if (!content) return null;
  const type = cleanString(memory.type).toLowerCase();
  const category = truncateText(cleanString(memory.category), MEMORY_CATEGORY_MAX_LENGTH);
  const tags = [...new Set((Array.isArray(memory.tags) ? memory.tags : [])
    .map(cleanString)
    .filter(tag => tag && tag.length <= MEMORY_TAG_MAX_LENGTH))].slice(0, MEMORY_MAX_TAGS);
  // A non-numeric confidence becomes 0, below every storage threshold.
  const confidence = Number.isFinite(memory.confidence) ? Math.min(1, Math.max(0, memory.confidence)) : 0;
  return {
    ...memory,
    type: memoryTypeEnum.options.includes(type) ? type : 'observation',
    category: category || 'other',
    content,
    tags,
    confidence,
  };
}

const normalizeText = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Deduplicate memories within a single extraction batch
 */
function deduplicateMemories(memories) {
  const unique = [];
  const seen = new Set();

  for (const memory of memories) {
    const key = `${memory.type}:${normalizeText(memory.content).substring(0, 100)}`;

    if (!seen.has(key)) {
      seen.add(key);
      unique.push(memory);
    }
  }

  return unique;
}

/**
 * Check if a proposed memory duplicates an existing active or pending memory.
 * Uses vector similarity for active memories and text prefix matching for pending.
 */
async function findExistingDuplicate(embedding, content, pendingMemories, scope) {
  if (embedding) {
    const results = await searchMemories(embedding, {
      minRelevance: DEDUP_SIMILARITY_THRESHOLD,
      limit: 3,
      ...scope,
    }).catch(err => {
      console.log(`⚠️ Dedup vector search failed: ${err.message}`);
      return { memories: [] };
    });

    if (results.memories.length > 0) {
      return results.memories[0];
    }
  }

  // Also check pending_approval memories (searchMemories only returns active).
  // Note: getMemories() returns index/summary rows without `content`, so we
  // compare against `summary` (which we also normalize on the incoming memory
  // for a reasonable cross-match). This keeps the dedup cheap without an
  // extra round-trip to load full bodies.
  if (pendingMemories.length > 0) {
    const normalizedIncoming = normalizeText(content).substring(0, 80);
    for (const mem of pendingMemories) {
      const memText = mem.content || mem.summary || '';
      if (!memText) continue;
      if (normalizeText(memText).substring(0, 80) === normalizedIncoming) {
        return mem;
      }
    }
  }

  return null;
}

async function publishApprovals(memories, agentId, taskId) {
  if (!memories.length) return memories;
  const { createMemoryApprovalItem } = await import('../review.js');
  for (const mem of memories) {
    await createMemoryApprovalItem(mem, agentId, taskId);
    const alreadyExists = await notifications.exists(
      notifications.NOTIFICATION_TYPES.MEMORY_APPROVAL,
      'memoryId',
      mem.id
    );
    if (!alreadyExists) {
      await notifications.addNotification({
        type: notifications.NOTIFICATION_TYPES.MEMORY_APPROVAL,
        title: `Memory needs approval`,
        description: (mem.summary || mem.content || '').slice(0, 300),
        priority: notifications.PRIORITY_LEVELS.MEDIUM,
        link: '/cos/memory',
        metadata: {
          memoryId: mem.id,
          category: 'memory-approval',
          actionKind: 'memory.approval',
          sourceOwned: true,
          memoryType: mem.type,
          agentId,
          taskId
        }
      });
    }
  }
  cosEvents.emit('memory:approval-needed', {
    agentId,
    taskId,
    memories: memories.map(m => ({
      id: m.id,
      type: m.type,
      content: (m.content || '').slice(0, 500),
      confidence: m.confidence
    }))
  });
  return memories;
}

/**
 * Main extraction function
 * Processes agent output and creates memories
 *
 * Uses LLM-based classification when available, falls back to pattern matching.
 *
 * `summary` is the agent's closing report, or a function that resolves it. Only
 * the decision-classifier gate reads it (`memoryExtractionGate.js`).
 */
export async function extractAndStoreMemories(agentId, taskId, output, task = null, { summary = null } = {}) {
  // Per-domain autonomy gate: `off` skips memory extraction entirely; `dry-run`
  // routes even high-confidence memories to pending approval (nothing stores as
  // active without a human confirm); `execute` is the historical behavior.
  const mode = await getDomainAutonomyMode('memory');
  if (mode === 'off') {
    console.log(`🧠 Memory auto-extract is OFF — skipping extraction for agent ${agentId}`);
    return { created: 0, pendingApproval: 0, memories: [], pendingMemories: [], skipped: 'domain-off' };
  }

  // Daily memory budget (#711): once today's extraction actions/minutes reach the
  // cap, skip for the rest of the day — same outcome as `off`, distinct reason.
  const budget = await getDomainBudgetStatus('memory');
  if (!budget.withinBudget) {
    console.log(`🧠 Memory auto-extract daily ${budget.exceeded} budget reached — skipping extraction for agent ${agentId}`);
    return { created: 0, pendingApproval: 0, memories: [], pendingMemories: [], skipped: 'domain-budget' };
  }

  // Time the extraction (incl. the LLM classify) for the minutes budget.
  const startTime = Date.now();
  const allMemories = [];
  let llmResult;

  const gate = createMemoryExtractionGate({ agentId, description: task?.description, output, summary });

  if (task) {
    llmResult = await classifyMemories(task, output, { gate }).catch(err => {
      console.log(`⚠️ LLM memory classification failed: ${err.message}`);
      return null;
    });
  }

  // The gate stood in for the chat call, so its `skip` is the empty verdict that
  // call would have had to give: no pattern fallback, no storage and no usage.
  if (llmResult?.skipped === MEMORY_GATE_SKIPPED) {
    return { created: 0, pendingApproval: 0, memories: [], pendingMemories: [], skipped: MEMORY_GATE_SKIPPED };
  }

  // A successful empty verdict is authoritative.
  const llmSucceeded = Boolean(llmResult?.usedLLM && !llmResult?.error);
  if (llmSucceeded) {
    for (const mem of llmResult.memories) {
      allMemories.push({
        type: mem.type || 'observation',
        category: mem.category || 'other',
        content: mem.content,
        confidence: mem.confidence || 0.7,
        tags: mem.tags || [],
        reasoning: mem.reasoning
      });
    }
  } else if ((llmResult?.fallbackAvailable ?? (await getConfig()).fallbackToPatterns) !== false) {
    // Parse structured memory blocks
    const structured = parseMemoryBlocks(output);
    allMemories.push(...structured);

    // Extract patterns from text
    const patterns = extractPatterns(output);
    allMemories.push(...patterns);
  }

  // Bound, then deduplicate
  const unique = deduplicateMemories(allMemories.map(normalizeExtractedMemory).filter(Boolean));

  // Filter by confidence — only high-quality memories pass through
  const highConfidence = unique.filter(m => m.confidence >= 0.85);
  const mediumConfidence = unique.filter(m => m.confidence >= 0.7 && m.confidence < 0.85);

  const sourceAppId = task?.metadata?.app || null;

  // A match in a different app cannot replace a memory this app can recall.
  const scope = { excludePersistentMind: true, ...(sourceAppId ? { appId: sourceAppId } : {}) };
  // Skip the pending backlog entirely when the classifier has no candidates.
  const pendingForDedup = highConfidence.length || mediumConfidence.length
    ? await getMemories({ status: 'pending_approval', limit: 1000, includeCount: false, ...scope })
      .catch(err => {
        console.log(`⚠️ Failed to load pending memories for dedup: ${err.message}`);
        return { memories: [] };
      })
    : { memories: [] };

  let skippedDuplicates = 0;

  async function dedupAndCreate(mem, extraFields = {}) {
    const embedding = await generateMemoryEmbedding(mem);
    const existing = await findExistingDuplicate(embedding, mem.content, pendingForDedup.memories, scope);
    if (existing) {
      console.log(`🧠 Skipping duplicate memory (matches ${existing.id || 'existing'})`);
      skippedDuplicates++;
      return null;
    }
    return createMemory({
      ...mem, sourceAgentId: agentId, sourceTaskId: taskId, sourceAppId, ...extraFields
    }, embedding);
  }

  // In dry-run, high-confidence memories that would auto-store as active are
  // instead routed to pending approval — nothing enters active memory without a
  // human confirm, but the extraction work is still surfaced for review.
  const created = [];
  const pendingIds = [];
  for (const mem of highConfidence) {
    if (mode === 'dry-run') {
      const memory = await dedupAndCreate(mem, { status: 'pending_approval' });
      if (memory) pendingIds.push(memory.id);
    } else {
      const memory = await dedupAndCreate(mem);
      if (memory) created.push(memory);
    }
  }

  for (const mem of mediumConfidence) {
    const memory = await dedupAndCreate(mem, { status: 'pending_approval' });
    if (memory) pendingIds.push(memory.id);
  }

  const pendingMemories = pendingIds.length
    ? await withPendingMemories(pendingIds, memories => publishApprovals(memories, agentId, taskId))
    : [];
  if (pendingMemories.length) console.log(`🧠 ${pendingMemories.length} memories pending approval`);

  if (skippedDuplicates > 0) {
    console.log(`🧠 Skipped ${skippedDuplicates} duplicate memories from agent ${agentId}`);
  }
  console.log(`🧠 Extracted ${created.length} memories from agent ${agentId}`);
  cosEvents.emit('memory:extracted', {
    agentId,
    taskId,
    count: created.length,
    pendingApproval: pendingMemories.length,
    skippedDuplicates
  });

  // Record the extraction against the memory domain's daily budget (#711).
  await recordDomainUsage('memory', { actions: 1, ms: Date.now() - startTime })
    .catch(err => console.error(`❌ Failed to record memory budget usage for agent ${agentId}: ${err.message}`));

  // Compared only with an answer the chat model gave. Not awaited: a slow or
  // cold classifier must not hold agent finalization, and `measure` owns its
  // own failures.
  if (llmSucceeded) void gate.measure(created.length + pendingMemories.length > 0);
  else if (task) await gate.noChatAnswer(llmResult?.skipped);

  return {
    created: created.length,
    pendingApproval: pendingMemories.length,
    memories: created,
    pendingMemories
  };
}
