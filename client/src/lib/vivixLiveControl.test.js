import { describe, expect, it } from 'vitest';
import { chatEvents, controlSocketUrl, liveCredits, pickRecorderMime, scriptAudioMime, scriptEvent } from './vivixLiveControl.js';

describe('vivixLiveControl', () => {
  it('sends a spoken line exactly as written, with optional motion, outside chat memory', () => {
    expect(scriptEvent({ text: '  Hello there.  ', motionPrompt: 'Turns to camera.' })).toEqual({
      type: 'response.create',
      response: { conversation: 'none', script: { vocal: { type: 'speech', text: 'Hello there.' }, visual: { prompt: 'Turns to camera.', duration_ms: 5000 } } },
    });
  });

  it('plays uploaded audio instead of text, and refuses an empty script', () => {
    expect(scriptEvent({ text: 'ignored', audioUrl: 'https://files.example.test/a.mp3', mimeType: 'audio/mpeg' }).response.script)
      .toEqual({ vocal: { type: 'audio', url: 'https://files.example.test/a.mp3', mime_type: 'audio/mpeg' } });
    expect(scriptEvent({ motionPrompt: 'Nods once.', motionMs: 3000 }).response.script).toEqual({ visual: { prompt: 'Nods once.', duration_ms: 3000 } });
    expect(scriptEvent({ text: ' ', motionPrompt: '' })).toBeNull();
  });

  it('asks for a chat reply after adding the user message', () => {
    expect(chatEvents('Hi', 'msg_1').map((event) => event.type)).toEqual(['conversation.item.create', 'response.create']);
    expect(chatEvents('  ', 'msg_2')).toEqual([]);
  });

  it('adds the client secret to the control socket and prices the session cap', () => {
    expect(controlSocketUrl({ url: 'wss://control.example.test/s?x=1', clientSecret: 'secret' })).toBe('wss://control.example.test/s?x=1&token=secret');
    expect(liveCredits(300)).toBe(750);
  });

  it('accepts only WAV or MP3 for scripted audio and picks a supported recorder container', () => {
    expect(scriptAudioMime({ name: 'take.WAV', type: '' })).toBe('audio/wav');
    expect(scriptAudioMime({ name: 'take.mp3', type: 'audio/mpeg' })).toBe('audio/mpeg');
    expect(scriptAudioMime({ name: 'take.m4a', type: 'audio/mp4' })).toBeNull();
    expect(pickRecorderMime((type) => type === 'video/mp4')).toBe('video/mp4');
    expect(pickRecorderMime(() => false)).toBe('');
  });
});
