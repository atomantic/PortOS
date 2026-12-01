import { describe, expect, it } from 'vitest';
import { voiceClockIntent } from './voiceClockIntent.js';

describe('Voice clock intent', () => {
  it.each([
    ['What day is it?', 'day'],
    ['What day of the week is it now?', 'day'],
    ['What’s the date today?', 'date'],
    ['Can you tell me what the date is today?', 'date'],
    ['What time is it right now?', 'time'],
    ['What time is my appointment?', null],
    ['What date was the release?', null],
    ['What day is it and what’s on my calendar?', null],
    ['Save “what day is it?” to my notes.', null],
  ])('classifies %s as %s', (text, kind) => {
    expect(voiceClockIntent(text)).toBe(kind);
  });
});
