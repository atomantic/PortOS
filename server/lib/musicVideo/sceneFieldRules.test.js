import { describe, it, expect } from 'vitest';
import { SCENE_FIELD_RULES, SCENE_RUNTIME_KEYS, SCENE_SHOT_EDIT_FIELDS } from './sceneFieldRules.js';
import { musicVideoSceneUpdateSchema } from './musicVideoValidation.js';

const schemaKeys = Object.keys(musicVideoSceneUpdateSchema.shape);

describe('shot field table (#21614)', () => {
  it('has an entry for every key of the shot schema', () => {
    const missing = schemaKeys.filter((key) => !(key in SCENE_FIELD_RULES));
    expect(missing, `add re-plan, split and approval rules for: ${missing.join(', ')}`).toEqual([]);
  });

  it('has an entry for every runtime shot key', () => {
    expect(SCENE_RUNTIME_KEYS.filter((key) => !(key in SCENE_FIELD_RULES))).toEqual([]);
  });

  it('names no key the schema and the runtime shot lack', () => {
    const known = new Set([...schemaKeys, ...SCENE_RUNTIME_KEYS]);
    expect(Object.keys(SCENE_FIELD_RULES).filter((key) => !known.has(key))).toEqual([]);
  });

  it('gives every entry a valid answer for each behaviour', () => {
    for (const [key, { replan, split, editableUnderApproval }] of Object.entries(SCENE_FIELD_RULES)) {
      expect(typeof editableUnderApproval, key).toBe('boolean');
      for (const [side, value, plain] of [['replan', replan, ['keep', 'fresh']], ['split', split, ['copy', 'drop', 'timing']]]) {
        if (typeof value === 'function') continue;
        if (plain.includes(value)) continue;
        const copyWith = /^copy-with:(.+)$/.exec(value)?.[1];
        if (copyWith && side === 'split') {
          expect(SCENE_FIELD_RULES[copyWith]?.split, `${key}.split = ${value}`).toBe('copy');
          continue;
        }
        const target = /^with:(.+)$/.exec(value)?.[1];
        expect(target && typeof SCENE_FIELD_RULES[target]?.[side] === 'function', `${key}.${side} = ${value}`).toBe(true);
      }
    }
  });

  it('keeps the fields editable under an approved storyboard that were editable before the table', () => {
    expect([...SCENE_SHOT_EDIT_FIELDS].sort()).toEqual(['startSec', 'endSec', 'beatAligned', 'beatNeedsReview', 'pacingCut', 'label', 'prompt', 'framePrompt', 'visualIntent',
      'referenceImageId', 'videoHistoryId', 'endImageId', 'endFrameOff', 'codeClip', 'code', 'frameFit', 'speedFps', 'offsetFrames', 'clipLengthSec', 'clipModelId', 'reverse', 'mirror', 'holdLastFrame', 'filmLook', 'templateEffects', 'transitionIn', 'transitionOut', 'transitionInPlacement', 'transitionOutPlacement', 'wipeIn', 'wipeOut', 'glitches', 'cutEffect', 'screenTravel',
      'visualLayer', 'stillMove', 'imageEffect', 'imageEffectSec', 'photoSequence', 'imageTreatments', 'frameReferenceIds', 'clipReferenceIds', 'omittedCatalogSubjectIds', 'researchReferences', 'setReference', 'characterVariant', 'panelId', 'panelRev', 'panelArt', 'preMusic', 'clipSound', 'coverage', 'sourceTake', 'lyricAnchor',
      'cameoId', 'cameoVariantId', 'cameoLabel', 'shotSheet'].sort());
  });
});
