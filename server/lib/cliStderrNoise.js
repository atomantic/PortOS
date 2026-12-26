// Harmless Claude Code CLI startup/telemetry lines printed to stderr on every
// non-Anthropic / API-key-backed run (e.g. claude-ollama, claude-splash,
// claude-bedrock):
// 1. `[claude-code:unrecognized_model]` SDK telemetry when ANTHROPIC_BASE_URL
//    serves a non-Anthropic model name.
// 2. `⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another
//    auth source is set…` when ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY overrides
//    a claude.ai login.
// Neither is a misconfiguration or failure; dropping them keeps agent streams
// clean and prevents error extractors from reporting a startup notice as the
// failure reason.
const CLAUDE_SDK_UNRECOGNIZED_MODEL_RE = /^\[claude-code:unrecognized_model\]/;
const CLAUDE_CONNECTORS_DISABLED_RE = /^⚠\s*claude\.ai connectors are disabled because\b/i;

export function isKnownCliStderrNoise(trimmedLine) {
  return CLAUDE_SDK_UNRECOGNIZED_MODEL_RE.test(trimmedLine)
    || CLAUDE_CONNECTORS_DISABLED_RE.test(trimmedLine);
}
