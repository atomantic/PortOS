/** Read Kimi agent wire usage across sessions matching a workspace and time window. */

import { join } from 'node:path';
import { parseKimiSessionIndex, parseKimiWireLog } from '../../../lib/provider/transcriptUsage/kimi.js';
import { cwdMatches, listSubdirs, parseIndexMemoized, readLines, transcriptStats } from './files.js';

// Streams the lines containing `only` into parsed objects, so the raw transcript
// text is never held whole. Returns null when unreadable.
async function streamJsonLines(path, only) {
  const entries = [];
  try {
    for await (const line of readLines(path)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes(only)) continue;
      // A truncated mid-write line is expected; skip it.
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') entries.push(parsed);
      } catch { continue; }
    }
  } catch { return null; }
  return entries;
}

export async function readKimiSessions({ home, workspacePath, from, to, fold, reserveFrom, excludeFor }) {
  // `~/.kimi-code/session_index.jsonl` is a single GLOBAL, append-only index
  // of every session ever created on this machine — filter by exact `workDir`
  // rather than trying to decode `sessions/wd_<basename>_<hash>/`, whose hash
  // suffix is undocumented.
  for (const session of await parseIndexMemoized(join(home, '.kimi-code', 'session_index.jsonl'), parseKimiSessionIndex)) {
    if (!cwdMatches(session.workDir, workspacePath)) continue;
    // Real usage lives per-AGENT, not per-session: a subagent's own spend is
    // in its own `agents/<subAgentId>/wire.jsonl`, never the parent's (see the
    // Kimi section of `providerTranscriptUsage.js`) — sum every agent dir.
    const agentsRoot = join(session.sessionDir, 'agents');
    const wirePaths = (await listSubdirs(agentsRoot)).map((agentId) => join(agentsRoot, agentId, 'wire.jsonl'));
    const stats = await transcriptStats(wirePaths, from);
    for (const [index, wirePath] of wirePaths.entries()) {
      if (stats[index].stale || stats[index].empty) continue;
      const entries = await streamJsonLines(wirePath, '"usage.record"');
      if (!entries) continue;
      const parsed = parseKimiWireLog(entries, { from, to, exclude: excludeFor(wirePath) });
      reserveFrom(wirePath, parsed);
      fold(parsed);
    }
  }
}
