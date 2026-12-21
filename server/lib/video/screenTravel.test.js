import { describe, expect, it } from 'vitest';
import { clipTravelAdvice, normalizeClipTravel, screenTravelPromptText } from './screenTravel.js';

const left = { direction: 'left', confidence: 0.95, flipAtSec: null };
const turnsLeft = { direction: 'mixed', confidence: 0.9, flipAtSec: 2.4, from: 'right', to: 'left' };

describe('clipTravelAdvice', () => {
  it('flags a clip travelling the wrong way with Mirror, and Mirror clears it', () => {
    expect(clipTravelAdvice({ screenTravel: 'right', travel: left })).toEqual({ label: 'Moves right to left', fix: 'mirror' });
    expect(clipTravelAdvice({ screenTravel: 'right', travel: left, mirrored: true })).toBeNull();
    // Mirroring a take that already agreed makes it wrong.
    expect(clipTravelAdvice({ screenTravel: 'left', travel: left, mirrored: true })).toMatchObject({ label: 'Moves left to right' });
  });

  it('offers a trim that keeps the part travelling the right way of a clip that turns', () => {
    expect(clipTravelAdvice({ screenTravel: 'right', travel: turnsLeft }))
      .toEqual({ label: 'Moves right to left from 2.4 s', fix: 'trim', flipAtSec: 2.4, trim: { endSec: 2.4 } });
    expect(clipTravelAdvice({ screenTravel: 'left', travel: turnsLeft }))
      .toEqual({ label: 'Moves left to right until 2.4 s', fix: 'trim', flipAtSec: 2.4, trim: { startSec: 2.4 } });
  });

  it('says nothing for a shot without a setting, an agreeing, still or unsure take, or a malformed measure', () => {
    expect(clipTravelAdvice({ screenTravel: null, travel: left })).toBeNull();
    expect(clipTravelAdvice({ screenTravel: 'left', travel: left })).toBeNull();
    expect(clipTravelAdvice({ screenTravel: 'right', travel: { direction: 'still', confidence: 1, flipAtSec: null } })).toBeNull();
    expect(clipTravelAdvice({ screenTravel: 'right', travel: { ...left, confidence: 0.5 } })).toBeNull();
    expect(clipTravelAdvice({ screenTravel: 'right', travel: { ...turnsLeft, to: 'right' } })).toBeNull();
    expect(clipTravelAdvice({ screenTravel: 'right', travel: null })).toBeNull();
  });
});

describe('normalizeClipTravel', () => {
  it('keeps a measure to its known fields', () => {
    expect(normalizeClipTravel({ ...turnsLeft, extra: 1 })).toEqual(turnsLeft);
    expect(normalizeClipTravel({ direction: 'right', confidence: 0.876, flipAtSec: 3 })).toEqual({ direction: 'right', confidence: 0.88, flipAtSec: null });
    expect(normalizeClipTravel({ direction: 'up', confidence: 1 })).toBeNull();
    expect(normalizeClipTravel({ direction: 'right', confidence: 2 })).toBeNull();
  });
});

describe('screenTravelPromptText', () => {
  it('names the direction, flipped for a mirrored shot, and nothing without one', () => {
    expect(screenTravelPromptText('left')).toContain('right to left');
    expect(screenTravelPromptText('left', { mirrored: true })).toContain('left to right');
    expect(screenTravelPromptText(null)).toBe('');
  });
});
