import { describe, expect, it } from 'vitest';
import { projectVoiceClientConfig, voiceConfigChangedPayload } from './voiceClientConfig.js';

const CONFIG = {
  enabled: true,
  hotkey: 'Space',
  vad: { endOfSpeechMs: 800, minUtteranceMs: 300, extra: 'dropped' },
  stt: { engine: 'whisper', language: 'en', endpoint: 'http://192.0.2.10:1' },
  llm: { provider: 'ollama', model: 'example-model:7b', fastPath: { enabled: true }, usePersonality: true, personality: { name: 'Example' } },
  tts: { engine: 'qwen3-tts', rate: 1.1, qwen3: { voice: 'example-voice', modelId: 'private/model' } },
};

describe('voice client config projection', () => {
  it('carries the saved provider and model and the resolved TTS voice', () => {
    expect(projectVoiceClientConfig(CONFIG)).toEqual({
      enabled: true,
      hotkey: 'Space',
      vad: { endOfSpeechMs: 800, minUtteranceMs: 300 },
      stt: { engine: 'whisper', language: 'en' },
      llm: { provider: 'ollama', model: 'example-model:7b', fastPath: { enabled: true }, personality: { name: 'Example' } },
      tts: { engine: 'qwen3-tts', voice: 'example-voice', rate: 1.1, qwen3: { voice: 'example-voice' } },
    });
  });

  it('nulls the personality when it is switched off', () => {
    const projected = projectVoiceClientConfig({ ...CONFIG, llm: { ...CONFIG.llm, usePersonality: false } });
    expect(projected.llm.personality).toBeNull();
  });

  it('the change event is the projection plus the transitional flat fields', () => {
    const projected = projectVoiceClientConfig(CONFIG);
    const event = voiceConfigChangedPayload(CONFIG);
    const { sttEngine, sttLanguage, ttsEngine, ttsVoice, ttsRate, fastPath, personality, llmProvider, llmModel, ...shared } = event;
    expect(shared).toEqual(projected);
    expect({ sttEngine, sttLanguage, ttsEngine, ttsVoice, ttsRate, fastPath, personality, llmProvider, llmModel }).toEqual({
      sttEngine: 'whisper', sttLanguage: 'en', ttsEngine: 'qwen3-tts', ttsVoice: 'example-voice', ttsRate: 1.1,
      fastPath: { enabled: true }, personality: { name: 'Example' }, llmProvider: 'ollama', llmModel: 'example-model:7b',
    });
  });
});
