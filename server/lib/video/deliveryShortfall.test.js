import { describe, expect, it } from 'vitest';
import {
  deliveryShortfallChips, imageDeliveryShortfall, normalizeDeliveryShortfall, requestedVideoSpec, videoDeliveryShortfall,
} from './deliveryShortfall.js';

describe('requestedVideoSpec', () => {
  it('reads the asked size, length and resolution, and null when nothing was asked', () => {
    expect(requestedVideoSpec({ width: 1280, height: 720, duration: 10, resolution: '720p' }))
      .toEqual({ width: 1280, height: 720, seconds: 10, resolution: '720p' });
    expect(requestedVideoSpec({ duration: 5 })).toEqual({ seconds: 5 });
    expect(requestedVideoSpec({})).toBeNull();
  });
});

describe('videoDeliveryShortfall', () => {
  const requested = { seconds: 10, resolution: '720p' };
  it('flags a clip under the asked resolution and one shorter by more than a second', () => {
    expect(videoDeliveryShortfall({ requested, width: 720, height: 416, durationSec: 6.004 })).toEqual({
      resolution: { asked: '720p', width: 720, height: 416 }, seconds: { asked: 10, delivered: 6 },
    });
  });
  it('stays clean for a full delivery, a one-second wobble, unmeasured axes and an unrecorded request', () => {
    expect(videoDeliveryShortfall({ requested, width: 1280, height: 720, durationSec: 9.1 })).toBeNull();
    expect(videoDeliveryShortfall({ requested, width: undefined, height: undefined, durationSec: null })).toBeNull();
    expect(videoDeliveryShortfall({ requested: null, width: 100, height: 100, durationSec: 1 })).toBeNull();
    expect(videoDeliveryShortfall({ requested: { resolution: '480p' }, width: 720, height: 416 })).toBeNull();
  });
  it('derives the asked resolution from the requested size when none was named', () => {
    expect(videoDeliveryShortfall({ requested: { width: 1920, height: 1080 }, width: 854, height: 480 }))
      .toEqual({ resolution: { asked: '1080p', width: 854, height: 480 } });
  });
});

describe('chips', () => {
  it('words each shortfall and ignores malformed records', () => {
    expect(deliveryShortfallChips({
      resolution: { asked: '720p', width: 720, height: 416 }, seconds: { asked: 10, delivered: 6 },
      aspectCrop: imageDeliveryShortfall({ from: '1536x1024', to: '1820x1024' }).aspectCrop,
    })).toEqual(['720p asked · 480p delivered', '10 s asked · 6 s delivered', 'Cropped from 1536x1024']);
    expect(deliveryShortfallChips(undefined)).toEqual([]);
    expect(deliveryShortfallChips({ seconds: { asked: 'x' } })).toEqual([]);
    expect(normalizeDeliveryShortfall({ aspectCrop: { from: '', to: '' } })).toBeNull();
  });
});
