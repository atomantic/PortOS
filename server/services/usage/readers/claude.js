/** Read token usage from Claude project transcripts and their subagents. */

import { join } from 'node:path';
import { walkTree } from '../../../lib/walkTree.js';
import { claudeProjectSlug, parseClaudeTranscriptLines } from '../../../lib/provider/transcriptUsage/claude.js';
import { parseClaimed, transcriptStats } from './files.js';

export async function readClaudeSessions({ home, workspacePath, from, to, fold, claim, releaseClaim, excludeFor }) {
  // The project directory name is the slugified cwd — an exact lookup, with
  // no directory scan and no chance of picking up another repo's sessions.
  const projectDir = join(home, '.claude', 'projects', claudeProjectSlug(workspacePath));
  // Recursive: Claude Code writes each subagent's turns to
  // `<session>/subagents/agent-*.jsonl`, not into the parent transcript, and
  // those sidechains carry most of a delegating run's output tokens.
  // Keep transcript discovery inside the project tree.
  const entries = await walkTree(projectDir).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
  const stats = await transcriptStats(paths, from);
  for (const [index, path] of paths.entries()) {
    const { stale, empty } = stats[index];
    if (stale || empty) continue;
    const { parsed, release } = await parseClaimed(path, parseClaudeTranscriptLines, { from, to, claim, releaseClaim, excludeFor });
    if (!parsed) {
      release();
      continue;
    }
    fold(parsed);
  }
}
