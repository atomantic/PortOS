import { describe, expect, it } from 'vitest';
import {
  FAL_BRIA_KEYPOINTS_MODEL_ID,
  FAL_BRIA_MASK_MODEL_ID,
  FAL_BRIA_PROMPT_MODEL_ID,
  FAL_VOID_MODEL_ID,
  buildFalErasePlan,
  eraseSentPrompt,
  estimateFalEraseCostUsd,
  resolveEraseSegment,
  resolveFalEraseModelId,
  snapVoidFrameCount,
} from './erasePlan.js';

describe('erasePlan', () => {
  it('snaps VOID frame counts to the CogVideoX 69 + 8k grid capped at 197', () => {
    expect(snapVoidFrameCount(40)).toBe(69);
    expect(snapVoidFrameCount(69)).toBe(69);
    expect(snapVoidFrameCount(70)).toBe(77);
    expect(snapVoidFrameCount(145)).toBe(149);
    expect(snapVoidFrameCount(240)).toBe(197);
  });

  it('computes exact full and partial segments from source fps and bounds', () => {
    const full = resolveEraseSegment({ durationSec: 6.04, fps: 24, frameCount: 145 });
    expect(full).toMatchObject({ startFrame: 0, frameCount: 145, totalFrames: 145, isPartial: false });

    const partial = resolveEraseSegment({ durationSec: 6.04, fps: 24, frameCount: 145, startSec: 1.5, endSec: 6.04 });
    expect(partial.startFrame).toBe(36);
    expect(partial.frameCount).toBe(109);
    expect(partial.isPartial).toBe(true);
    expect(partial.durationSec).toBeCloseTo(4.542, 2);
  });

  it('routes fal model ids by method and targeting input', () => {
    expect(resolveFalEraseModelId({ method: 'fal-void', hasMask: true })).toBe(FAL_VOID_MODEL_ID);
    expect(resolveFalEraseModelId({ method: 'fal-bria', hasMask: true })).toBe(FAL_BRIA_MASK_MODEL_ID);
    expect(resolveFalEraseModelId({ method: 'fal-bria', hasKeypoints: true })).toBe(FAL_BRIA_KEYPOINTS_MODEL_ID);
    expect(resolveFalEraseModelId({ method: 'fal-bria' })).toBe(FAL_BRIA_PROMPT_MODEL_ID);
  });

  it('estimates USD spend accurately for VOID and Bria', () => {
    expect(estimateFalEraseCostUsd({ method: 'fal-void', hasMask: true, enablePass2Refinement: false })).toBe(0.05);
    expect(estimateFalEraseCostUsd({ method: 'fal-void', hasMask: true, enablePass2Refinement: true })).toBe(0.1);
    expect(estimateFalEraseCostUsd({ method: 'fal-void', hasMask: false, enablePass2Refinement: true })).toBe(0.15);
    expect(estimateFalEraseCostUsd({ method: 'fal-bria', segmentDurationSec: 4.5 })).toBe(0.63);
  });

  it('blocks missing FAL_KEY and over-limit segments with clear messages', () => {
    const source = { width: 1264, height: 720, fps: 24, frameCount: 145, durationSec: 6.04 };
    const noKey = buildFalErasePlan({ source, method: 'fal-void', hasMask: true, falReady: false });
    expect(noKey.ready).toBe(false);
    expect(noKey.blocker.code).toBe('FAL_NOT_CONFIGURED');

    const briaTooLong = buildFalErasePlan({ source, method: 'fal-bria', hasMask: true, falReady: true });
    expect(briaTooLong.ready).toBe(false);
    expect(briaTooLong.blocker.code).toBe('ERASE_SEGMENT_TOO_LONG');

    const briaWindowed = buildFalErasePlan({
      source, method: 'fal-bria', startSec: 1.5, endSec: 6.04, hasMask: true, falReady: true,
    });
    expect(briaWindowed.ready).toBe(true);
    expect(briaWindowed.falModelId).toBe(FAL_BRIA_MASK_MODEL_ID);

    const voidFull = buildFalErasePlan({ source, method: 'fal-void', hasMask: true, falReady: true });
    expect(voidFull.ready).toBe(true);
    expect(voidFull.estimatedCostUsd).toBe(0.1);
  });

  it('blocks a VOID erase longer than its frame limit and an unmeasured clip', () => {
    const source = { width: 1264, height: 720, fps: 24, frameCount: 2400, durationSec: 100 };
    const tooLong = buildFalErasePlan({ source, method: 'fal-void', hasMask: true, falReady: true });
    expect(tooLong.ready).toBe(false);
    expect(tooLong.blocker.code).toBe('ERASE_SEGMENT_TOO_LONG');

    // No frame count and no fps: the segment cannot be sized, so the clip is unmeasured.
    const noFrames = { width: 1264, height: 720, fps: null, frameCount: null, durationSec: null };
    const unmeasured = buildFalErasePlan({ source: noFrames, method: 'fal-void', hasMask: true, falReady: true });
    expect(unmeasured.ready).toBe(false);
    expect(unmeasured.blocker.code).toBe('ERASE_SOURCE_UNMEASURED');

    // Frames are known but the geometry is not.
    const noSize = { ...source, width: 0 };
    const noGeometry = buildFalErasePlan({ source: noSize, method: 'fal-void', hasMask: true, falReady: true });
    expect(noGeometry.blocker.code).toBe('ERASE_SOURCE_UNMEASURED');
  });

  it('plans with the text VOID gets for an empty description, which Bria does not get', () => {
    const source = { width: 1264, height: 720, fps: 24, frameCount: 96, durationSec: 4 };
    const { emptyPrompt } = buildFalErasePlan({ source, method: 'fal-void', falReady: true });
    expect(emptyPrompt).toEqual(eraseSentPrompt({ method: 'fal-void', maskPrompt: 'boom mic' }));
    expect(emptyPrompt.promptAdditions).toEqual([expect.objectContaining({ label: 'Default background description', text: emptyPrompt.sentPrompt })]);
    expect(buildFalErasePlan({ source, method: 'fal-bria', falReady: true }).emptyPrompt).toBeNull();
  });
});
