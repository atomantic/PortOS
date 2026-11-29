/** Look up a CLI's positive input-readiness signals for both PTY prompt delivery paths. */
import { isAntigravityCommand } from './aiToolkit/internal/antigravity.js';
import { isCodexCommand } from './aiToolkit/internal/codex.js';
import { isClaudeCommand, isOpencodeCommand } from './provider/providerModels.js';
import { AGY_INPUT_READY_PATTERN, CODEX_COMPOSER_READY_PATTERN, OPENCODE_INPUT_READY_PATTERN } from './tuiReadyTracker.js';

export function getTuiStartupReadiness(command) {
  if (isClaudeCommand(command)) return { vendor: 'claude' };
  if (isOpencodeCommand(command)) {
    return { vendor: 'opencode', readyTextPattern: OPENCODE_INPUT_READY_PATTERN, waitForIdle: true };
  }
  if (isAntigravityCommand(command)) {
    return { vendor: 'antigravity', readyTextPattern: AGY_INPUT_READY_PATTERN };
  }
  // Codex paints its composer placeholder even in sessions without a paste-mode toggle.
  if (isCodexCommand(command)) {
    return { vendor: 'codex', readyTextPattern: CODEX_COMPOSER_READY_PATTERN, requirePasteMode: false, waitForIdle: true };
  }
  return null;
}
