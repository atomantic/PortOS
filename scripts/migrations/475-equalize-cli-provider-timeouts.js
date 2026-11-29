import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

// Frozen shipped defaults before #20608. Only these exact values are upgraded:
// a user-edited timeout survives, and future provider ids remain untouched.
const PREVIOUS_TIMEOUTS = {
  300000: ['codex', 'antigravity-cli', 'grok-cli', 'kimi-cli', 'cursor-cli'],
  600000: [
    'kilo-cli', 'kilo-tui', 'openchamber-cli', 'pi-cli', 'pi-tui', 'hermes-cli', 'hermes-tui',
    'claude-ollama', 'claude-ollama-tui', 'opencode-ollama', 'opencode-ollama-tui',
    'opencode-lmstudio', 'opencode-lmstudio-tui', 'opencode-mtplx', 'opencode-mtplx-tui',
    'opencode-llama-tui', 'opencode-vllm', 'opencode-vllm-tui', 'opencode-sglang',
    'opencode-sglang-tui', 'claude-sglang', 'claude-sglang-tui', 'opencode-splash',
    'opencode-splash-tui', 'opencode-mkserve', 'opencode-mkserve-tui', 'claude-splash',
    'opencode-orcarouter', 'opencode-openrouter', 'opencode-openrouter-tui',
    'opencode-nvidia-nim', 'opencode-nvidia-nim-tui', 'opencode-orcarouter-tui',
    'opencode-zen-cli', 'opencode-zen-tui', 'codex-tui', 'codex-ollama', 'codex-lmstudio',
    'antigravity-tui', 'grok-tui', 'kimi-tui', 'cursor-tui',
  ],
};

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) return { ok: false, reason: doc.reason, updated: 0 };

    let updated = 0;
    for (const [timeout, ids] of Object.entries(PREVIOUS_TIMEOUTS)) {
      for (const id of ids) {
        const provider = doc.providers[id];
        if (!provider || !['cli', 'tui'].includes(provider.type) || provider.timeout !== Number(timeout)) continue;
        provider.timeout = 900000;
        updated++;
      }
    }
    if (!updated) return { ok: true, reason: 'already-current', updated: 0 };
    await writeJsonAtomic(doc.path, doc.config);
    return { ok: true, reason: 'updated', updated };
  },
};
