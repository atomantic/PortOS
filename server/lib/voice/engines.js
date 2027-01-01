// Shared TTS engine metadata. The registry is returned by /api/voice/engines so
// clients can render and update engines without copying IDs or config keys.
//
// `capabilities.rate` is the one capability consumers read: false means the engine cannot change
// speech speed, so synthesis runs at 1.0 and clients disable their speed controls.
// Shared TTS engine IDs, display metadata, supported-engine set, persisted configuration keys, and
// retired TTS config migration.
export const TTS_ENGINE_REGISTRY = Object.freeze({
  auk: Object.freeze({
    configKey: 'auk', label: 'AuK-Flash', description: 'Local character voice design on Apple Silicon',
    voiceHint: 'Create and audition reusable character voices in Create → Voice Studio.',
    capabilities: { rate: true },
  }),
  'zonos-mini': Object.freeze({
    configKey: 'zonosMini', label: 'Zonos 3 Mini', description: 'Streaming local speech on Apple Silicon',
    voiceHint: 'Install Zonos Mini in Voice Studio → Generate. Preview a voice to warm up the model.',
    capabilities: { rate: false },
  }),
  piper: Object.freeze({
    configKey: 'piper',
    label: 'Piper',
    description: 'CLI binary, lightweight',
    voiceHint: 'Curated Piper catalog — selecting a ⬇ voice fetches it immediately so you can preview. Click ▶ to audition.',
    capabilities: { rate: true },
  }),
  'qwen3-tts': Object.freeze({
    configKey: 'qwen3',
    label: 'Qwen3-TTS',
    description: 'Voice design, cloning, and streaming',
    voiceHint: 'Designed Qwen3 voice presets with language and gender metadata. Click ▶ to preview without saving.',
    aliases: Object.freeze(['qwen3']),
    capabilities: { rate: false },
  }),
});

export const TTS_ENGINE_CONFIG_KEYS = Object.freeze(Object.fromEntries(
  Object.entries(TTS_ENGINE_REGISTRY).map(([id, engine]) => [id, engine.configKey]),
));

export const TTS_ENGINE_IDS = Object.freeze(Object.keys(TTS_ENGINE_REGISTRY));
export const VALID_ENGINES = new Set(TTS_ENGINE_IDS);

// Keep retired settings readable when an older client saves or a backup is restored.
export const migrateRetiredTtsConfig = (tts) => tts?.engine === 'kokoro'
  ? { ...tts, engine: 'piper', retiredEngine: 'kokoro' }
  : tts;
