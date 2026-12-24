/** Read Grok billed turns or estimate an interrupted session from its chat history. */

import { join } from 'node:path';
import { readJSONFile, tryReadFile } from '../../../lib/fileUtils.js';
import { estimateTokensFromChars } from '../../../lib/contextBudget.js';
import { totalTranscriptTokens, UNKNOWN_MODEL } from '../../../lib/provider/transcriptUsage/core.js';
import { billGrokTurns, decodeGrokSessionDir, parseGrokChatHistory, readGrokTurnsFromFile } from '../../../lib/provider/transcriptUsage/grok.js';
import { cwdMatches, listDir, listSubdirs, transcriptStat, transcriptStats } from './files.js';

/**
 * Does a session that ran `[startMs, endMs]` overlap the run window `[from, to]`?
 * Used only where a store has no per-message timestamps (grok's chat_history),
 * so the session is placed by its own summary. A session with no readable start
 * cannot be placed at all and is NOT billed — the same rule `inWindow` applies
 * to a timestamp-less message, for the same reason: attributing it would hand
 * the same tokens to every run that ever reads the file.
 */
const windowOverlaps = (startMs, endMs, from, to) => {
  if (!Number.isFinite(startMs)) return false;
  const end = Number.isFinite(endMs) ? Math.max(endMs, startMs) : startMs;
  if (from != null && end < from) return false;
  if (to != null && startMs > to) return false;
  return true;
};

export async function readGrokSessions({ home, workspacePath, from, to, fold, reserveFrom, excludeFor, claim }) {
  // `~/.grok/sessions/<encodeURIComponent(cwd)>/<session-id>/`. Decoding the
  // folder name is an exact cwd lookup with no summary read, so an unrelated
  // repo's sessions are never opened.
  const sessionsRoot = join(home, '.grok', 'sessions');
  for (const dirName of await listDir(sessionsRoot)) {
    if (!cwdMatches(decodeGrokSessionDir(dirName), workspacePath)) continue;
    const cwdDir = join(sessionsRoot, dirName);
    const sessionDirs = (await listSubdirs(cwdDir)).map((sessionId) => join(cwdDir, sessionId));
    const updatesPaths = sessionDirs.map((dir) => join(dir, 'updates.jsonl'));
    const stats = await transcriptStats(updatesPaths, from);
    for (const [index, sessionDir] of sessionDirs.entries()) {
      const updatesPath = updatesPaths[index];
      // A session whose log was last written before the window cannot have
      // billed anything inside it; summary.json/chat_history.jsonl are the same session.
      if (stats[index].stale) continue;
      const read = await readGrokTurnsFromFile(updatesPath);
      // Sentinel, not truthiness: `turns > 0` means the session DID record
      // billed turns, so it is measured even when this run's window share is
      // zero. Falling through to the chars/4 estimate there would bill the
      // same session twice, once per shape.
      const parsed = read
        ? billGrokTurns(read.turns, read.sessionId, { from, to, exclude: excludeFor(updatesPath) })
        : null;
      if (parsed?.turns) {
        reserveFrom(updatesPath, parsed);
        fold(parsed, 'measured');
        continue;
      }

      // No `turn_completed` at all — a run killed or interrupted mid-turn.
      // chat_history.jsonl carries no timestamps, so the session is placed by
      // summary.json and billed whole or not at all; the session-level claim
      // is what stops two overlapping runs from each taking it.
      // Read-only transcript input: no write-back to the summary file.
      const summary = await readJSONFile(join(sessionDir, 'summary.json'), null);
      if (!summary) continue;
      const startedMs = Date.parse(summary.created_at || '');
      const endedMs = Date.parse(summary.last_active_at || summary.updated_at || summary.created_at || '');
      if (!windowOverlaps(startedMs, endedMs, from, to)) continue;
      const chatPath = join(sessionDir, 'chat_history.jsonl');
      if ((await transcriptStat(chatPath, from)).stale) continue;
      const chatText = await tryReadFile(chatPath);
      if (!chatText) continue;
      if (excludeFor(chatPath).has('session')) continue;
      const chat = parseGrokChatHistory(chatText);
      const estimated = {
        messages: chat.messages,
        tokensIn: estimateTokensFromChars(chat.charsIn),
        tokensOut: estimateTokensFromChars(chat.charsOut),
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      };
      if (totalTranscriptTokens(estimated) === 0) continue;
      // The session can run past this window, so stamp it by its own end too.
      claim(chatPath, 'session', Number.isFinite(endedMs) ? endedMs : null);
      const named = chat.model || summary.current_model_id || null;
      const modelKey = named ?? UNKNOWN_MODEL;
      fold({ ...estimated, models: named ? [named] : [], byModel: { [modelKey]: { ...estimated } } }, 'estimate');
    }
  }
}
