import { describe, expect, it } from 'vitest';
import { localModelSupportsReferences, referenceImageCap } from '../services/imageGen/prepareParams.js';
import { localImageInputLimits, localImageInputProblem, localImageReferenceSlots } from './localImageInputRules.js';
import { getShippedMediaRegistry } from './mediaModels/catalogDefaults.js';
import { musicVideoReferenceCapacity } from './musicVideo/musicVideoConditioning.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from './referenceLimits.js';

describe('local image input rules', () => {
  it.each(getShippedMediaRegistry().image.map((model) => [model.id, model]))(
    'gives every surface the same reference capacity for %s',
    (_id, model) => {
      const limits = localImageInputLimits(model);
      expect(musicVideoReferenceCapacity('local', { localModel: model })).toBe(limits.maxReferences);
      // The Image Gen form's slot count (`referenceSlotsFor` delegates here).
      expect(localImageReferenceSlots(limits, { maxSlots: IMAGE_REFERENCE_REQUEST_LIMIT })).toBe(limits.maxReferences);
      expect(localModelSupportsReferences(model)).toBe(limits.maxReferences > 0);
      if (limits.maxReferences > 0) {
        expect(referenceImageCap({ mode: 'local', localModel: model })).toBe(Math.min(limits.maxReferences, IMAGE_REFERENCE_REQUEST_LIMIT));
      }
    },
  );

  it('restricts nothing and offers no reference slot before a model is known', () => {
    expect(localImageInputLimits(undefined)).toMatchObject({ initImage: true, loras: true, negativePrompt: true, maxReferences: 0 });
    expect(localImageInputProblem(undefined, { referenceCount: 3, hasInitImage: true })).toBeNull();
  });
});
