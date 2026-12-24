/** Read usage from Antigravity conversation indexes and transcripts. */

import { join } from 'node:path';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { estimateTokensFromChars } from '../../../lib/contextBudget.js';
import { totalTranscriptTokens, UNKNOWN_MODEL } from '../../../lib/provider/transcriptUsage/core.js';
import { parseAgyHistory, parseAgyTranscriptLines } from '../../../lib/provider/transcriptUsage/agy.js';
import { cwdMatches, listSubdirs, parseClaimed, parseIndexMemoized, readLines, transcriptStats } from './files.js';

/**
 * Token buckets for a `parseAgyTranscript` result. When the transcript carries
 * measured token counts (`input_tokens`, `output_tokens`), those counts are
 * preserved with source `measured`. Otherwise figures fall back to chars/4
 * estimates with source `estimate`.
 */
export const agyEstimatedBuckets = (parsed) => ({
  messages: parsed.messages,
  tokensIn: parsed.measured ? parsed.tokensIn : estimateTokensFromChars(parsed.charsIn),
  tokensOut: parsed.measured ? parsed.tokensOut : estimateTokensFromChars(parsed.charsOut),
  cacheReadTokens: parsed.measured ? parsed.cacheReadTokens : estimateTokensFromChars(parsed.contextChars),
  cacheWriteTokens: 0,
  source: parsed.measured ? 'measured' : 'estimate',
});

// Whether any raw line contains `needle`, parsing nothing and stopping at the
// first hit. False when unreadable. Transcripts are append-only, so a match
// still holds when the file is reopened for the parse.
async function fileMentions(path, needle) {
  try {
    for await (const line of readLines(path)) {
      if (line.includes(needle)) return true;
    }
  } catch { return false; }
  return false;
}

/**
 * Every conversation `agy` recorded. `history.jsonl` names only the ones with a
 * logged workspace (a small minority — most conversations never get a line
 * carrying a `conversationId`), so the brain directory is the authoritative
 * list; a conversation absent from history has `workspace: null`.
 */
export async function listAgyConversations(root) {
  const conversations = [...await parseIndexMemoized(join(root, 'history.jsonl'), parseAgyHistory)];
  const known = new Set(conversations.map((c) => c.conversationId));
  for (const conversationId of await listSubdirs(join(root, 'brain'))) {
    if (!known.has(conversationId)) conversations.push({ conversationId, workspace: null, timestamp: null });
  }
  return conversations;
}

const queueAgyTranscript = createKeyCachedQueue();

export async function readAgySessions({ home, workspacePath, from, to, fold, claim, releaseClaim, excludeFor }) {
  // The history index may omit the workspace. Steps carry the timestamps used for billing.
  const root = join(home, '.gemini', 'antigravity-cli');
  const conversations = await listAgyConversations(root);
  const transcriptPaths = conversations.map((c) => join(root, 'brain', c.conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
  // Only conversations that can match this workspace need a stat at all.
  const relevant = conversations.map((c) => !c.workspace || cwdMatches(c.workspace, workspacePath));
  const stats = await transcriptStats(transcriptPaths.filter((_, i) => relevant[i]), from);
  let statIndex = 0;
  for (const [index, conversation] of conversations.entries()) {
    if (!relevant[index]) continue;
    const { stale } = stats[statIndex++];
    // A conversation history never logged has no workspace; its transcript
    // names the files it touched, so a worktree path appearing in it is the
    // match (worktree paths are unique per run).
    const transcriptPath = transcriptPaths[index];
    if (stale) continue;
    if (!conversation.workspace && !(await fileMentions(transcriptPath, workspacePath))) continue;
    // One reader per transcript at a time: a step's claim and the measured vs
    // estimated choice both need the whole window's steps in one read.
    await queueAgyTranscript(transcriptPath, async () => {
      const { parsed, release } = await parseClaimed(transcriptPath, parseAgyTranscriptLines, { from, to, claim, releaseClaim, excludeFor });
      const estimated = parsed && agyEstimatedBuckets(parsed);
      // Unreadable or nothing billable: leave the steps unclaimed.
      if (!estimated || totalTranscriptTokens(estimated) === 0) {
        release();
        return;
      }
      // No model is named anywhere in the transcript — the UNKNOWN_MODEL bucket
      // lets the caller attribute it to the provider's own configured model.
      fold({ ...estimated, models: [], byModel: { [UNKNOWN_MODEL]: { ...estimated } } }, estimated.source || 'estimate');
    });
  }
}
