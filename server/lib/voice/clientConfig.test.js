import { describe, expect, it } from 'vitest';
import { projectVoiceClientConfig, voiceConfigChangedPayload } from './clientConfig.js';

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
      tts: { engine: 'qwen3-tts', voice: 'example-voice', rate: 1.1 },
    });
  });

  it('nulls the personality when it is switched off', () => {
    const projected = projectVoiceClientConfig({ ...CONFIG, llm: { ...CONFIG.llm, usePersonality: false } });
    expect(projected.llm.personality).toBeNull();
  });

  it('gives the custom prompt to operators only', () => {
    const config = { ...CONFIG, llm: { ...CONFIG.llm, personality: { name: 'Example', customPrompt: 'Synthetic note' } } };
    expect(projectVoiceClientConfig(config).llm.personality).toEqual({ name: 'Example' });
    expect(voiceConfigChangedPayload(config).llm.personality.customPrompt).toBe('Synthetic note');
  });

  it('the change event matches the operator projection without legacy fields', () => {
    const projected = projectVoiceClientConfig(CONFIG, { hostControl: true });
    const event = voiceConfigChangedPayload(CONFIG);
    expect(event).toEqual(projected);
    expect(event).not.toHaveProperty('sttEngine');
    expect(event).not.toHaveProperty('llmModel');
  });
});
