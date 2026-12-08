import { musicVideoFrameModelInput } from './musicVideoShotPrompt.js';
import { shotSheetCast } from './musicVideoShotSheet.js';
import { musicVideoConceptSchema } from './musicVideoValidation.js';
import { describe, it, expect } from 'vitest';
import { musicVideoReferenceSubjectIds } from './musicVideoCastSelection.js';
import { musicVideoLinkedCastReferences, resolvedFramePickIds, musicVideoCastGuideReferences, musicVideoCatalogPickPlans, musicVideoReferenceChoices, musicVideoClipConditioningReferences, musicVideoClipReferenceCapacity, musicVideoConditioningReferences, musicVideoFrameReferenceFiles, musicVideoLinkedReferenceId, musicVideoMissingFrameLinkedPicks, musicVideoReferenceCapacity } from './musicVideoConditioning.js';
import { getFalVideoModel } from '../falVideoModels.js';

const CAST_ID = 'cat-chr-example';
const guide = (mediaKey, age, extra = {}) => ({ mediaKey, kind: 'reference', createdAt: '2026-01-01T00:00:00.000Z', library: { variant: { age }, guide: true }, ...extra });

const project = (references) => ({
  concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: CAST_ID }] },
  visualSpec: { references },
});
const authored = [
  { id: 'lead', imageId: 'lead.png', role: 'character', condition: true },
  { id: 'set', imageId: 'set.png', role: 'set', condition: true },
  { id: 'off', imageId: 'off.png', role: 'prop', condition: false },
];
const castMedia = { [CAST_ID]: [guide('adult.png', 27), guide('child.png', 7), guide('teen.png', 17)] };
const ids = (refs) => refs.map((ref) => ref.imageId);

it('uses the selected video model\'s real extra-image capacity', () => {
  expect(musicVideoClipReferenceCapacity('grok')).toBe(7);
  expect(musicVideoClipReferenceCapacity('local', { maxReferenceImages: 9, maxReferenceTotal: 5 })).toBe(4);
  expect(musicVideoClipReferenceCapacity('local', { id: 'ltx25' })).toBe(0);
  expect(musicVideoClipReferenceCapacity('runway', { referenceImages: { max: 9 } })).toBe(8);
  expect(musicVideoClipReferenceCapacity('runway', { referenceImages: { max: 30 } })).toBe(16);
  expect(musicVideoClipReferenceCapacity('runway', { id: 'gen4.5' })).toBe(0);
  expect(musicVideoClipReferenceCapacity('runway', { referenceImages: { max: 9 } }, { endFrame: true })).toBe(0);
  expect(musicVideoClipReferenceCapacity('runway', { referenceImages: { max: 7, keepsFrames: true } })).toBe(6);
  expect(musicVideoClipReferenceCapacity('runway', { referenceImages: { max: 7, keepsFrames: true } }, { endFrame: true })).toBe(5);
  expect(musicVideoClipReferenceCapacity('fal', getFalVideoModel('minimax/h3-max/reference-to-video'))).toBe(9);
  expect(musicVideoClipReferenceCapacity('fal', getFalVideoModel('bytedance/seedance-2.5/reference-to-video'))).toBe(16);
  expect(musicVideoClipReferenceCapacity('fal', getFalVideoModel('fal-ai/minimax/hailuo-02/standard/image-to-video'))).toBe(0);
  expect(musicVideoClipReferenceCapacity('runway')).toBe(0);
});

describe('musicVideoConditioningReferences with Casting guides', () => {
  // Uniquely catches selecting the second long guide sending the first one's image.
  it('resolves distinct long guide picks and preserves existing short guide ids', () => {
    const prefix = 'a'.repeat(130);
    const media = { [CAST_ID]: [guide(`${prefix}-one.png`, 7), guide(`${prefix}-two.png`, 7), guide('short.png', 7)] };
    const scene = { characterVariant: { ingredientId: CAST_ID, age: 7 } };
    const refs = musicVideoCastGuideReferences(project([]), scene, media);
    expect(new Set(refs.map(ref => ref.id)).size).toBe(3);
    expect(refs.every(ref => ref.id.length <= 128)).toBe(true);
    expect(refs.find(ref => ref.imageId === 'short.png').id).toBe('mvr-guide-short.png');
    for (const ref of refs) {
      expect(ids(musicVideoConditioningReferences(project([]), { ...scene, frameReferenceIds: [ref.id] }, media))).toEqual([ref.imageId]);
    }
  });

  it('leads with age-compatible guides, then fills from the project references', () => {
    const scene = { characterVariant: { ingredientId: CAST_ID, age: 7 } };
    const refs = musicVideoConditioningReferences(project(authored), scene, castMedia);
    expect(ids(refs)).toEqual(['child.png', 'lead.png', 'set.png']);
    expect(refs[0]).toMatchObject({ role: 'character', castGuide: true, label: 'Example Lead · age 7' });
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID, age: 27 } }, castMedia))[0])
      .toBe('adult.png');
  });

  it('keeps the cap and drops a project reference that repeats a guide image', () => {
    const many = { [CAST_ID]: [guide('a.png', 7), guide('lead.png', 8)] };
    const refs = musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID, age: 7 } }, many);
    expect(ids(refs)).toEqual(['a.png', 'lead.png', 'set.png']);
    const five = { [CAST_ID]: [1, 2, 3, 4, 5].map((n) => guide(`g${n}.png`, 7, { library: { variant: { age: 7 } } }))};
    // A renderer's capacity caps the list; without one it keeps every pick in priority order.
    expect(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID } }, five, null, { limit: 4 }))
      .toHaveLength(4);
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID } }, five)))
      .toEqual(['g1.png', 'g2.png', 'g3.png', 'g4.png', 'g5.png', 'lead.png', 'set.png']);
  });

  // Uniquely catches a guide the image route would reject (400) taking a slot a sendable guide should fill.
  it('skips guides a frame render cannot name, letting the next candidate take the slot', () => {
    const media = { [CAST_ID]: [guide('child.gif', 7), guide('nested/child.png', 7), guide('child.png', 7)] };
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID, age: 7 } }, media)))
      .toEqual(['child.png', 'lead.png', 'set.png']);
  });

  // Uniquely catches unsendable flagged guides letting non-guide images condition the shot.
  it('uses the automatic set when every flagged guide is unsendable, never the non-guide images', () => {
    const media = { [CAST_ID]: [guide('hero.avif', 7), { mediaKey: 'stale.png', kind: 'reference', library: { variant: { age: 7 } } }] };
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID, age: 7 } }, media)))
      .toEqual(['lead.png', 'set.png']);
    const unflagged = { [CAST_ID]: [{ mediaKey: 'face.png', kind: 'portrait', library: {} }] };
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID } }, unflagged))[0]).toBe('face.png');
  });

  it('is unchanged without a variant or before the cast media loads', () => {
    const today = ids(musicVideoConditioningReferences(project(authored), {}));
    expect(today).toEqual(['lead.png', 'set.png']);
    expect(ids(musicVideoConditioningReferences(project(authored), {}, castMedia))).toEqual(today);
    expect(ids(musicVideoConditioningReferences(project(authored), { characterVariant: { ingredientId: CAST_ID, age: 7 } }, null))).toEqual(today);
  });

  it('lets explicit frame references win, resolving a kept guide id', () => {
    const scene = { characterVariant: { ingredientId: CAST_ID, age: 7 }, frameReferenceIds: ['set', 'mvr-guide-child.png'] };
    expect(ids(musicVideoConditioningReferences(project(authored), scene, castMedia))).toEqual(['set.png', 'child.png']);
    expect(ids(musicVideoConditioningReferences(project(authored), scene))).toEqual(['set.png']);
  });

  // Uniquely catches a fitted shot's storyboard panel losing its slot to identities, or an explicit pick ignoring it.
  it('keeps a slot for a fitted shot\'s storyboard panel art, after the identities', () => {
    const scene = { characterVariant: { ingredientId: CAST_ID, age: 7 }, panelId: 'panel-1', panelArt: 'panel.png' };
    const refs = musicVideoConditioningReferences(project(authored), scene, castMedia);
    expect(ids(refs)).toEqual(['child.png', 'lead.png', 'set.png', 'panel.png']);
    expect(refs[3]).toMatchObject({ id: 'mvr-panel-panel-1', label: 'Storyboard panel' });
    expect(ids(musicVideoConditioningReferences(project(authored), { ...scene, frameReferenceIds: ['set'] }))).toEqual(['set.png']);
    expect(ids(musicVideoConditioningReferences(project(authored), { ...scene, frameReferenceIds: ['mvr-panel-panel-1'] }))).toEqual(['panel.png']);
    expect(ids(musicVideoConditioningReferences(project(authored), { panelId: 'panel-1', panelArt: 'sketch.gif' }))).toEqual(['lead.png', 'set.png']);
  });

  it('retains automatic panel art at both the request and renderer limits while preserving explicit order', () => {
    const references = Array.from({ length: 16 }, (_, i) => ({ id: `r${i}`, imageId: `${i}.png`, condition: true }));
    const scene = { panelArt: 'panel.png' };
    const auto = musicVideoConditioningReferences(project(references), scene);
    expect(musicVideoFrameReferenceFiles('frame.png', auto, 16, { reservePanel: true })).toEqual(['frame.png', ...references.slice(0, 14).map((ref) => ref.imageId), 'panel.png']);
    expect(ids(musicVideoConditioningReferences(project(references), scene, null, null, { limit: 3 }))).toEqual(['0.png', '1.png', 'panel.png']);
    expect(ids(musicVideoConditioningReferences(project(references), { ...scene, frameReferenceIds: ['r0', 'r1', 'r2', 'mvr-panel-art'] }, null, null, { limit: 3 }))).toEqual(['0.png', '1.png', '2.png']);
    expect(musicVideoConditioningReferences(project(references), scene, null, null, { limit: 0 })).toEqual([]);
  });

  it('keeps distinct explicit choices that use the same image', () => {
    const references = [{ id: 'first', imageId: 'same.png' }, { id: 'second', imageId: 'same.png' }];
    expect(musicVideoConditioningReferences(project(references), { frameReferenceIds: ['first', 'second'] }).map((ref) => ref.id))
      .toEqual(['first', 'second']);
  });
});

describe('musicVideoConditioningReferences with an approved Cast & Sets check-in', () => {
  const references = [
    { id: 'mvr-cs-character', imageId: 'lead-sheet.png', condition: true },
    { id: 'mvr-cs-set-street', imageId: 'street.png', condition: true },
    { id: 'mvr-cs-set-mall', imageId: 'mall.png', condition: true },
    { id: 'mvr-cs-set-lot', imageId: 'lot.png', condition: true },
    { id: 'mvr-cs-set-hill', imageId: 'hill.png', condition: false },
    { id: 'mvr-cs-cast-ben', imageId: 'ben-sheet.png', condition: false },
  ];
  const checkedIn = {
    visualSpec: { references },
    castAndSets: { status: 'approved', direction: { cast: [{ id: 'ben', name: 'Ben', role: 'boyfriend' }], songMap: [{ section: 0, setId: 'hill' }] } },
  };
  const scene = (extra) => ({ framePrompt: 'Ben rides beside her, both laughing', ...extra });

  it('sends the shot\'s own set and the cast it names', () => {
    expect(ids(musicVideoConditioningReferences(checkedIn, scene({ sectionIndex: 0 })))).toEqual(['lead-sheet.png', 'hill.png', 'ben-sheet.png']);
  });

  it('adds the prop sheet to a shot that shows a prop, never to one that only names its owner', () => {
    const withProps = {
      visualSpec: { references: [...references, { id: 'mvr-cs-props', imageId: 'props.png', role: 'prop', condition: false }] },
      castAndSets: { ...checkedIn.castAndSets, direction: { ...checkedIn.castAndSets.direction, props: [{ id: 'camera', name: "Ben's camera", description: 'black 35mm compact' }] } },
    };
    expect(ids(musicVideoConditioningReferences(withProps, scene({ sectionIndex: 0, framePrompt: 'Ben rides beside her, raising his camera' }))))
      .toEqual(['lead-sheet.png', 'hill.png', 'ben-sheet.png', 'props.png']);
    expect(ids(musicVideoConditioningReferences(withProps, scene({ sectionIndex: 0 })))).toEqual(['lead-sheet.png', 'hill.png', 'ben-sheet.png']);
  });

  it('prioritizes each person and face sheet on a close-up, retaining the set when it fits', () => {
    const withFaces = { ...checkedIn, visualSpec: { references: [...references,
      { id: 'mvr-cs-expressions', imageId: 'lead-face.png', role: 'character' },
      { id: 'mvr-cs-face-ben', imageId: 'ben-face.png', role: 'character' }] } };
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0, framePrompt: 'Arm\'s-length selfie: Ben and her cheek to cheek' }))))
      .toEqual(['lead-sheet.png', 'lead-face.png', 'ben-sheet.png', 'ben-face.png', 'hill.png']);
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0, framePrompt: 'Close-up of Ben' }), null, null, { limit: 4 })))
      .toEqual(['lead-sheet.png', 'lead-face.png', 'ben-sheet.png', 'ben-face.png']);
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0, framePrompt: 'Close-up of her laughing' }))))
      .toEqual(['lead-sheet.png', 'lead-face.png', 'hill.png']);
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0, framePrompt: 'Close up of her laughing' }))))
      .toEqual(['lead-sheet.png', 'lead-face.png', 'hill.png']);
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0, framePrompt: 'At arm’s length, Ben and her' }))))
      .toEqual(['lead-sheet.png', 'lead-face.png', 'ben-sheet.png', 'ben-face.png', 'hill.png']);
    expect(ids(musicVideoConditioningReferences(withFaces, scene({ sectionIndex: 0 })))).toEqual(['lead-sheet.png', 'hill.png', 'ben-sheet.png']);
  });

  // Only sheets omitted at approval may be restored as virtual references.
  it('honors removal of a published face sheet and hides overflow outside an approved stage', () => {
    const face = { id: 'mvr-cs-face-ben', imageId: 'ben-face.png', role: 'character' };
    const shot = scene({ framePrompt: 'Close-up of Ben' });
    const approved = { ...checkedIn, castAndSets: { ...checkedIn.castAndSets, images: { 'face:ben': { imageId: face.imageId } }, overflowFaceReferences: [] } };
    expect(ids(musicVideoConditioningReferences(approved, shot))).not.toContain(face.imageId);
    const overflow = { ...approved, castAndSets: { ...approved.castAndSets, overflowFaceReferences: [face] } };
    expect(ids(musicVideoConditioningReferences(overflow, shot))).toContain(face.imageId);
    expect(ids(musicVideoConditioningReferences({ ...overflow, castAndSets: { ...overflow.castAndSets, status: 'review' } }, shot))).not.toContain(face.imageId);
    // A full list may have omitted the supporting cast sheet as well as its face sheet.
    const noCastSheet = { ...overflow, visualSpec: { references: references.filter((ref) => ref.id !== 'mvr-cs-cast-ben') } };
    expect(ids(musicVideoConditioningReferences(noCastSheet, shot)).slice(0, 2)).toEqual(['lead-sheet.png', 'ben-face.png']);
  });

  // Uniquely catches a shot whose song section was cleared (a replaced song) dropping the
  // cast sheets it names for the capped authored set, so a co-lead is drawn from text alone.
  it('keeps the named cast when the shot has no song section, filling spare slots with the authored set', () => {
    expect(ids(musicVideoConditioningReferences(checkedIn, scene({ sectionIndex: null }), null, null, { limit: 4 })))
      .toEqual(['lead-sheet.png', 'ben-sheet.png', 'street.png', 'mall.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, { framePrompt: 'An empty street at dawn' }, null, null, { limit: 4 })))
      .toEqual(['lead-sheet.png', 'street.png', 'mall.png', 'lot.png']);
  });
});

describe('automatic protagonist conditioning with an approved Cast & Sets check-in (#22091)', () => {
  const PROTAGONIST_ING = 'cat-chr-drone';
  const references = [
    { id: 'mvr-cs-character', imageId: 'drone-sheet.png', role: 'character', label: 'The Flower Drone — character sheet', condition: true },
    { id: 'mvr-cs-expressions', imageId: 'drone-face.png', role: 'character', label: 'The Flower Drone — expressions', condition: false },
    { id: 'mvr-cs-set-terminal', imageId: 'terminal.png', role: 'set', label: 'Terminal room', condition: true },
    { id: 'mvr-cs-set-factory', imageId: 'factory.png', role: 'set', label: 'Factory', condition: false },
    { id: 'mvr-cs-cast-ben', imageId: 'ben-sheet.png', role: 'character', label: 'Ben — cast sheet', condition: false },
    { id: 'mvr-cs-face-ben', imageId: 'ben-face.png', role: 'character', label: 'Ben — face sheet', condition: false },
    { id: 'mvr-cs-props', imageId: 'props.png', role: 'prop', label: 'Props', condition: false },
  ];
  const checkedIn = {
    concept: {
      subjects: [
        { id: 'cs-protagonist', kind: 'character', role: 'protagonist', name: 'The Flower Drone', description: 'brass hovering bot', ingredientId: PROTAGONIST_ING },
      ],
    },
    visualSpec: { references },
    castAndSets: {
      status: 'approved',
      direction: {
        protagonist: { name: 'The Flower Drone', description: 'brass hovering bot' },
        cast: [{ id: 'ben', name: 'Ben', role: 'mechanic' }],
        props: [{ id: 'compass', name: 'brass compass', description: 'cracked glass dial' }],
        songMap: [{ section: 0, setId: 'terminal' }, { section: 1, setId: 'factory' }],
      },
    },
  };

  it('omits the protagonist sheet on empty-set and No-people shots, sending only the set and props', () => {
    const empty = { sectionIndex: 0, framePrompt: 'No people in frame. Location: Terminal room. Dusty consoles flicker in the dark.' };
    expect(ids(musicVideoConditioningReferences(checkedIn, empty))).toEqual(['terminal.png']);
    // Cold-open shot with no mapped section must not re-inject mvr-cs-character via condition: true fallback.
    expect(ids(musicVideoConditioningReferences(checkedIn, { ...empty, sectionIndex: null }))).toEqual(['terminal.png']);
    // Set-only shot with a prop sends set + props, never the protagonist.
    const withProp = { sectionIndex: 0, framePrompt: 'No people in frame. Location: Terminal room. A brass compass rests on the console.' };
    expect(ids(musicVideoConditioningReferences(checkedIn, withProp))).toEqual(['terminal.png', 'props.png']);
    // Unmarked empty factory shot (no Subject: line, no protagonist name) omits the protagonist.
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 1, framePrompt: 'Empty factory floor at dusk, rusted machinery.' })))
      .toEqual(['factory.png']);
    // Auto clip conditioning also omits the protagonist on an empty set.
    expect(ids(musicVideoClipConditioningReferences(checkedIn, empty))).toEqual([]);
    // Production bible and reference map for an empty set omit the protagonist too.
    const frameRefs = musicVideoConditioningReferences(checkedIn, empty);
    const input = musicVideoFrameModelInput(checkedIn, empty, { references: frameRefs });
    expect(input.prompt).not.toContain('The Flower Drone');
  });

  it('omits the protagonist sheet on shots of other subjects, animals, or supporting cast alone', () => {
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 1, framePrompt: 'Subject: stray dogs in the ruins Location: Factory. Dogs cross the courtyard.',
    }))).toEqual(['factory.png']);
    // A Subject: line naming someone else wins even if the prose mentions the protagonist.
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 1, framePrompt: 'Subject: kids playing in the alley Location: Factory. Kids laugh before The Flower Drone arrives.',
    }))).toEqual(['factory.png']);
    // Supporting cast alone gets only their sheet (and face sheet on close-ups), never the protagonist.
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 1, framePrompt: 'Ben inspects the broken turbine alone.',
    }))).toEqual(['factory.png', 'ben-sheet.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 1, framePrompt: 'Close-up of Ben smiling.',
    }))).toEqual(['ben-sheet.png', 'ben-face.png', 'factory.png']);
  });

  it('attaches the protagonist sheet when named by Subject: line, shot sheet, panel cast, variant, performance, or prompt', () => {
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, framePrompt: 'Subject: The Flower Drone; brass hovering bot Location: Terminal room. Hovering over the desk.',
    }))).toEqual(['drone-sheet.png', 'terminal.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, shotSheet: { characters: ['The Flower Drone'] }, framePrompt: 'Hovering near the window.',
    }))).toEqual(['drone-sheet.png', 'terminal.png']);
    // Explicit shotSheet.characters without the protagonist excludes it even if the prompt mentions them.
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, shotSheet: { characters: ['Ben'] }, framePrompt: 'Ben looks where The Flower Drone used to be.',
    }))).toEqual(['terminal.png', 'ben-sheet.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, shotSheet: { characters: [] }, framePrompt: 'The Flower Drone left a petal behind.',
    }))).toEqual(['terminal.png']);
    // Storyboard panel cast controls protagonist inclusion when provided.
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, framePrompt: 'Hovering silently.' }, null, null, { panel: { castIds: [PROTAGONIST_ING] } })))
      .toEqual(['drone-sheet.png', 'terminal.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, framePrompt: 'Wide of the room.' }, null, null, { panel: { castIds: [] } })))
      .toEqual(['terminal.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, framePrompt: 'Wide of the room.' }, null, null, { panel: { castIds: ['cat-chr-other'] } })))
      .toEqual(['terminal.png']);
    // Explicit characterVariant, performance mode, prompt mention, and close-up all attach the protagonist.
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, characterVariant: { ingredientId: PROTAGONIST_ING }, framePrompt: 'Hovering silently.' })))
      .toEqual(['drone-sheet.png', 'terminal.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, shotMode: 'performance', framePrompt: 'Singing under warm lamps.' })))
      .toEqual(['drone-sheet.png', 'terminal.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, { sectionIndex: 0, framePrompt: 'Close-up of The Flower Drone lens.' })))
      .toEqual(['drone-sheet.png', 'drone-face.png', 'terminal.png']);
    expect(ids(musicVideoClipConditioningReferences(checkedIn, { sectionIndex: 0, framePrompt: 'The Flower Drone drifts across the room.' })))
      .toEqual(['drone-sheet.png']);
  });

  it('still respects explicit frameReferenceIds regardless of shot subject', () => {
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, framePrompt: 'No people in frame. Location: Terminal room.', frameReferenceIds: ['mvr-cs-character'],
    }))).toEqual(['drone-sheet.png']);
    expect(ids(musicVideoConditioningReferences(checkedIn, {
      sectionIndex: 0, framePrompt: 'Subject: The Flower Drone Location: Terminal room.', frameReferenceIds: ['mvr-cs-set-terminal'],
    }))).toEqual(['terminal.png']);
  });
});

describe('musicVideoReferenceCapacity', () => {
  it('follows the image renderer, not a fixed four', () => {
    expect(musicVideoReferenceCapacity('codex')).toBe(5);
    expect(musicVideoReferenceCapacity('grok')).toBe(16);
    expect(musicVideoReferenceCapacity('local', { localModel: { pipelineClass: 'QwenImage21Pipeline' } })).toBe(10);
    expect(musicVideoReferenceCapacity('local', { localModel: { runner: 'flux3' } })).toBe(10);
    expect(musicVideoReferenceCapacity('local', { localModel: { runner: 'flux2' } })).toBe(4);
    expect(musicVideoReferenceCapacity('local', { localModel: { runner: 'mflux' } })).toBe(0);
  });
});

describe('musicVideoConditioningReferences with research photos (#14822)', () => {
  const research = (n) => ({ id: `mvr-research-r${n}`, imageId: `research-${n}.png`, subject: 'Example Breed', pageUrl: 'https://example.com/photo' });
  // Uniquely catches researched subject photos losing their lead to the automatic set, or escaping the renderer cap.
  it('leads with the shot\'s research photos as subject references, within the renderer\'s cap', () => {
    const scene = { researchReferences: [research(1), research(2), research(3)] };
    const refs = musicVideoConditioningReferences(project(authored), scene, null, null, { limit: 4 });
    expect(ids(refs)).toEqual(['research-1.png', 'research-2.png', 'research-3.png', 'lead.png']);
    expect(refs[0]).toMatchObject({ role: 'subject', label: 'Example Breed', research: true });
    expect(ids(musicVideoConditioningReferences(project(authored), { ...scene, frameReferenceIds: ['set', 'mvr-research-r2'] }))).toEqual(['set.png', 'research-2.png']);
    // On Auto a clip also keeps the subject photos, beside the identities.
    expect(ids(musicVideoClipConditioningReferences(project(authored), scene))).toEqual(['research-1.png', 'research-2.png', 'research-3.png', 'lead.png']);
  });
});

describe('catalog-linked check-in conditioning', () => {
  const catalogProject = () => ({
    visualSpec: { references: [
      { id: 'mvr-cs-character', imageId: 'old-sheet.png', role: 'character', condition: true },
      { id: 'renamed-sheet', imageId: 'old-set.png', role: 'set', condition: true },
      { id: 'palette', imageId: 'palette.png', role: 'mood', condition: true },
    ] },
    castAndSets: {
      source: 'catalog', status: 'approved',
      images: { character: { imageId: 'old-sheet.png' }, 'set:room': { imageId: 'old-set.png' } },
      overflowFaceReferences: [{ id: 'mvr-cs-face-lead', imageId: 'old-face.png', role: 'character' }],
      catalogCheckin: { approved: true, basis: 'live-basis', problems: [], items: [
        { subjectId: 'lead', ingredientId: CAST_ID, formId: 'adult', kind: 'character', name: 'Lead', images: ['current-lead.png'] },
        { subjectId: 'room', ingredientId: 'cat-loc-room', kind: 'location', name: 'Room', images: ['current-room.png'] },
      ] },
    },
  });

  // Uniquely catches a moved pick vanishing from renders when the catalog later stops offering its image.
  it('reports a catalog pick the check-in stopped offering, but not while the check-in itself is unresolved', () => {
    const p = catalogProject();
    const id = musicVideoReferenceChoices(p).find((ref) => ref.imageId === 'current-lead.png').id;
    const scene = { sceneId: 's1', frameReferenceIds: [id] };
    expect(musicVideoCatalogPickPlans(p, [scene])).toEqual([]);
    p.castAndSets.catalogCheckin.items[0].images = ['newer-lead.png'];
    expect(musicVideoCatalogPickPlans(p, [scene])[0].unmappedFrame).toEqual([{ id, label: 'an image removed from the catalog or from this video' }]);
    // A character's replaced canonical image: the pick moves to the image Auto now sends.
    p.castAndSets.catalogCheckin.items[0].retiredImages = ['current-lead.png'];
    const [plan] = musicVideoCatalogPickPlans(p, [scene]);
    expect(plan.unmappedFrame).toEqual([]);
    expect(plan.moved).toBe(1);
    expect(plan.frameReferenceIds).toEqual([musicVideoReferenceChoices(p).find((ref) => ref.imageId === 'newer-lead.png').id]);
    // Nothing current to move to: the warning names the subject and image.
    p.castAndSets.catalogCheckin.items[0].images = [];
    expect(musicVideoCatalogPickPlans(p, [scene])[0].unmappedFrame).toEqual([{ id, label: "Lead's image current-lead.png" }]);
    p.castAndSets.catalogCheckin.problems = [{ subjectId: 'lead', code: 'CATALOG_UNAVAILABLE', message: 'Try again' }];
    expect(musicVideoCatalogPickPlans(p, [scene])).toEqual([]);
  });

  // Uniquely catches a replaced canonical blocking frame renders: its linked pick vanished from the offered set.
  it('renders a linked pick of a replaced canonical image as the character\'s current lead image', () => {
    const p = { ...catalogProject(), concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Lead', ingredientId: CAST_ID }] } };
    const media = { [CAST_ID]: [
      { mediaKey: 'lead-portrait.png', kind: 'portrait', createdAt: '2026-01-01T00:00:00.000Z' },
      { mediaKey: 'old-canonical.png', kind: 'reference', createdAt: '2026-01-01T00:00:00.000Z' },
    ] };
    const oldId = musicVideoLinkedReferenceId('old-canonical.png');
    const scene = { sceneId: 's1', frameReferenceIds: [oldId, musicVideoLinkedReferenceId('lead-portrait.png')] };
    expect(musicVideoMissingFrameLinkedPicks(p, scene, media)).toEqual([]);
    expect(ids(musicVideoConditioningReferences(p, scene, media))).toEqual(['lead-portrait.png']);
    // An image the record no longer holds at all still blocks the render.
    expect(musicVideoMissingFrameLinkedPicks(p, { frameReferenceIds: [musicVideoLinkedReferenceId('gone.png')] }, media)).toHaveLength(1);
  });

  // Uniquely catches the editor re-saving a moved pick: removing the chip left the stale id in the saved list, so it came straight back.
  it('resolves a replaced canonical pick to the id the shot card lists', () => {
    const p = { ...catalogProject(), concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Lead', ingredientId: CAST_ID }] } };
    const media = { [CAST_ID]: [
      { mediaKey: 'lead-portrait.png', kind: 'portrait', createdAt: '2026-01-01T00:00:00.000Z' },
      { mediaKey: 'old-canonical.png', kind: 'reference', createdAt: '2026-01-01T00:00:00.000Z' },
    ] };
    const portraitId = musicVideoLinkedReferenceId('lead-portrait.png');
    const scene = { frameReferenceIds: [musicVideoLinkedReferenceId('old-canonical.png')] };
    expect(resolvedFramePickIds(p, scene, media)).toEqual([portraitId]);
  });

  it('conditions from current catalog media without copying or modifying historical sheets', () => {
    const p = catalogProject();
    const before = structuredClone(p);
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Room' }))).toEqual(['current-lead.png', 'current-room.png', 'palette.png']);
    expect(p).toEqual(before);
    p.castAndSets.catalogCheckin.items[0].images = ['updated-lead.png'];
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Room' }))[0]).toBe('updated-lead.png');
    expect(ids(musicVideoClipConditioningReferences(p, { prompt: 'Lead in the Room' }))).toEqual(['updated-lead.png']);
  });

  it('Auto adds a project-level set plate only to the shot that names its place', () => {
    const p = catalogProject();
    p.visualSpec.references.push({ id: 'plate-kitchen', imageId: 'kitchen.png', role: 'set', label: 'Kitchen', condition: true });
    const named = ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Kitchen' }));
    const other = ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Room' }));
    expect(named).toContain('kitchen.png');
    expect(other).not.toContain('kitchen.png');
    expect(other).toContain('current-room.png');
  });

  it('drops stale explicit picks and aliases while retaining live picks and panel art', () => {
    const p = catalogProject();
    const scene = { panelId: 'p1', panelArt: 'panel.png', frameReferenceIds: [
      'mvr-cs-character', 'renamed-sheet', 'mvr-cs-face-lead', musicVideoReferenceChoices(p)[0].id, 'mvr-panel-p1',
    ], researchReferences: [{ id: 'aliased-old', imageId: 'old-sheet.png', subject: 'Lead' }] };
    scene.frameReferenceIds.push('aliased-old');
    const before = structuredClone(scene);
    expect(ids(musicVideoConditioningReferences(p, scene))).toEqual(['current-lead.png', 'panel.png']);
    expect(ids(musicVideoClipConditioningReferences(p, { ...scene, clipReferenceIds: scene.frameReferenceIds })))
      .toEqual(['current-lead.png']);
    expect(scene).toEqual(before);
    expect(ids(musicVideoConditioningReferences(p, { panelId: 'p1', panelArt: 'panel.png', prompt: 'Lead in the Room' })))
      .toEqual(['current-lead.png', 'current-room.png', 'palette.png', 'panel.png']);
  });

  it('allows a historical sheet promoted into the approved catalog while excluding its old IDs and unpromoted history', () => {
    const p = catalogProject();
    p.castAndSets.images.character.history = ['promoted.png', 'obsolete-edit.png'];
    p.castAndSets.catalogCheckin.items[0].images = ['old-sheet.png', 'promoted.png'];
    p.visualSpec.references.push({ id: 'old-edit-alias', imageId: 'obsolete-edit.png', condition: true });
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Room' }))).toEqual(['old-sheet.png', 'current-room.png', 'promoted.png', 'palette.png']);
    expect(ids(musicVideoConditioningReferences(p, { frameReferenceIds: ['mvr-cs-character', 'old-edit-alias', musicVideoReferenceChoices(p)[0].id] })))
      .toEqual(['old-sheet.png']);
  });

  it('keeps explicit media choices stable through catalog reordering, insertion and removal', () => {
    const p = catalogProject();
    const item = p.castAndSets.catalogCheckin.items[0];
    const prefix = 'shared-prefix-'.repeat(20);
    item.subjectId = 'long-subject-'.repeat(20);
    item.images = [`${prefix}a.png`, `${prefix}b.png`];
    const choices = musicVideoReferenceChoices(p);
    const selected = [choices[1].id, choices[0].id];
    expect(new Set(selected).size).toBe(2);
    expect(selected.every(id => id.length <= 128)).toBe(true);
    const scene = { frameReferenceIds: selected };
    item.images = ['inserted.png', `${prefix}b.png`, `${prefix}a.png`];
    expect(ids(musicVideoConditioningReferences(p, scene))).toEqual([`${prefix}b.png`, `${prefix}a.png`]);
    item.images = ['replacement.png', `${prefix}a.png`];
    expect(ids(musicVideoConditioningReferences(p, scene))).toEqual([`${prefix}a.png`]);
    expect(scene.frameReferenceIds).toEqual(selected);
  });

  it('gives each catalog subject a distinct image before extra views consume the renderer cap', () => {
    const p = catalogProject();
    p.castAndSets.catalogCheckin.items[0].images = ['lead.png', 'lead.png', 'lead-side.png', 'lead-back.png'];
    p.castAndSets.catalogCheckin.items.splice(1, 0, { subjectId: 'guest', kind: 'character', name: 'Guest', images: ['lead.png', 'guest.png', 'guest-side.png'] });
    p.castAndSets.catalogCheckin.items[2].images = ['room.png', 'room-side.png'];
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead and Guest in the Room' }, null, null, { limit: 3 }))).toEqual(['lead.png', 'guest.png', 'room.png']);
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead and Guest in the Room' }, null, null, { limit: 6 })))
      .toEqual(['lead.png', 'guest.png', 'room.png', 'lead-side.png', 'guest-side.png', 'room-side.png']);
  });

  it('selects the named actor and room rather than unrelated actors, even beyond the renderer cap', () => {
    const p = catalogProject();
    p.castAndSets.catalogCheckin.items.unshift(...['Alice', 'Clara', 'David', 'Elena', 'Felix'].map(name => ({
      subjectId: name, ingredientId: `cast-${name}`, kind: 'character', name, images: [1, 2, 3, 4].map(n => `${name}-${n}.png`),
    })));
    const lead = p.castAndSets.catalogCheckin.items.find(item => item.subjectId === 'lead');
    lead.name = 'Bob';
    const scene = { description: 'Bob alone in the Room' };
    expect(ids(musicVideoConditioningReferences(p, scene, null, null, { limit: 4 })))
      .toEqual(['current-lead.png', 'current-room.png', 'palette.png']);
    expect(ids(musicVideoConditioningReferences(p, scene, null, null, { limit: 1 }))).toEqual(['current-lead.png']);
    expect(ids(musicVideoConditioningReferences(p, { prompt: 'An abstract shot' }))).toEqual(['palette.png']);
  });

  it('honors structured cast and set selectors without substituting other subjects when selected items are missing', () => {
    const p = catalogProject();
    p.castAndSets.catalogCheckin.items.push({ subjectId: 'camera', kind: 'object', name: "Lead's camera", images: ['camera.png'] });
    expect(ids(musicVideoConditioningReferences(p, { characterVariant: { ingredientId: CAST_ID }, setReference: { subjectId: 'room' } })))
      .toEqual(['current-lead.png', 'current-room.png', 'palette.png']);
    expect(ids(musicVideoConditioningReferences(p, { characterVariant: { ingredientId: 'missing' }, setReference: { subjectId: 'missing' } })))
      .toEqual(['palette.png']);
    expect(ids(musicVideoConditioningReferences(p, { shotSheet: { characters: ['Lead'], location: 'Room', action: 'Raise the camera' } })))
      .toEqual(['current-lead.png', 'current-room.png', 'camera.png', 'palette.png']);
    expect(ids(musicVideoConditioningReferences(p, { shotSheet: { characters: ['Missing'], location: 'Missing' } }))).toEqual(['palette.png']);
    p.castAndSets.direction = { sets: [{ id: 'legacy-room', setReference: { subjectId: 'room' } }], songMap: [{ section: 0, setId: 'legacy-room' }] };
    expect(ids(musicVideoConditioningReferences(p, { sectionIndex: 0 }))).toEqual(['current-room.png', 'palette.png']);
    expect(musicVideoConditioningReferences(p, { frameReferenceIds: ['removed-choice'], prompt: 'Lead in the Room' })).toEqual([]);
  });

  it('keeps an explicit catalog form exact despite matching names, shot-sheet cast and canonical guides', () => {
    const p = catalogProject();
    const lead = p.castAndSets.catalogCheckin.items[0];
    lead.formId = null;
    p.castAndSets.catalogCheckin.items.push({ ...lead, subjectId: 'lead-child', formId: 'child', images: ['child-look.png'] },
      { ...lead, subjectId: 'lead-older', formId: 'older', images: ['older-look.png'] });
    const scene = { characterVariant: { ingredientId: CAST_ID, formId: 'child' }, framePrompt: 'Lead alone', shotSheet: { characters: ['Lead'] } };
    const media = { [CAST_ID]: [guide('canonical-guide.png', 30), guide('older-guide.png', 70,
      { library: { guide: true, variant: { formId: 'older' } } })] };
    expect(ids(musicVideoConditioningReferences(p, scene, media))).toEqual(['child-look.png', 'palette.png']);
    expect(ids(musicVideoConditioningReferences(p, { ...scene, characterVariant: { ingredientId: CAST_ID, formId: null } }, media)))
      .toEqual(['canonical-guide.png', 'current-lead.png', 'palette.png']);
    p.castAndSets.catalogCheckin.items = p.castAndSets.catalogCheckin.items.filter(item => item.formId !== 'child');
    expect(ids(musicVideoConditioningReferences(p, scene, media))).toEqual(['palette.png']);
    media[CAST_ID].push(guide('child-guide.png', 7, { library: { guide: true, variant: { formId: 'child' } } }));
    expect(ids(musicVideoConditioningReferences(p, scene, media))).toEqual(['child-guide.png', 'palette.png']);
  });

  it('does not resurrect legacy sheets while catalog resolution or approval is pending', () => {
    for (const checkin of [undefined, { approved: false, items: [], problems: [] },
      { approved: true, items: [{ subjectId: 'lead', kind: 'character', images: ['current-lead.png'] }], problems: ['Missing catalog item'] }]) {
      const p = catalogProject();
      p.castAndSets.catalogCheckin = checkin;
      expect(ids(musicVideoConditioningReferences(p, { prompt: 'Lead in the Room' }))).toEqual(['palette.png']);
      expect(musicVideoConditioningReferences(p, { frameReferenceIds: ['mvr-cs-character', 'renamed-sheet'] })).toEqual([]);
    }
  });
});

// Pins the public render inputs together: switching an alternate must switch both text and pixels.
it('uses only the active alternate in the frame bible, references and shot-sheet picker', () => {
  const subjects = [
    { id: 'one', kind: 'character', name: 'Q', description: 'Silver coat', ingredientId: 'cast-one' },
    { id: 'two', kind: 'character', name: 'Q', description: 'Copper dress', ingredientId: 'cast-two' },
  ];
  const p = { concept: { subjects }, visualSpec: { references: [] }, castAndSets: {
    source: 'catalog', catalogCheckin: { approved: true, problems: [], items: subjects.map(subject => ({
      subjectId: subject.id, ingredientId: subject.ingredientId, name: subject.name, kind: subject.kind, images: [`${subject.id}.png`],
    })) },
  } };
  const scene = { framePrompt: 'Q stands by the window' };
  const assertChoice = (image, present, absent) => {
    const references = musicVideoConditioningReferences(p, scene);
    expect(ids(references)).toEqual([image]);
    const input = musicVideoFrameModelInput(p, scene, { references });
    expect(input.prompt).toContain(present);
    expect(input.prompt).not.toContain(absent);
    expect(shotSheetCast(p)).toEqual(['Q']);
  };
  assertChoice('one.png', 'Silver coat', 'Copper dress');
  p.concept = musicVideoConceptSchema.parse({ subjects: subjects.map(subject => ({ ...subject, active: subject.id === 'two' })) });
  assertChoice('two.png', 'Copper dress', 'Silver coat');
  expect(ids(musicVideoConditioningReferences(p, { shotSheet: { characters: ['Q'] } }))).toEqual(['two.png']);
  expect(musicVideoConditioningReferences(p, { framePrompt: 'q stands by the window' })).toEqual([]);
  const oldPick = musicVideoReferenceChoices({ ...p, concept: { subjects } })[0].id;
  expect(musicVideoConditioningReferences(p, { ...scene, frameReferenceIds: [oldPick] })).toEqual([]);
});

it('matches short cast names as exact whole words and keeps short role words out of conditioning', () => {
  const p = { castAndSets: { status: 'approved', direction: { cast: [{ id: 'guest', name: 'Q', role: 'DJ' }] } }, visualSpec: { references: [
    { id: 'mvr-cs-character', imageId: 'lead.png' },
    { id: 'mvr-cs-cast-guest', imageId: 'guest.png' },
    { id: 'authored', role: 'character', label: 'Xi — portrait', imageId: 'authored.png' },
  ] } };
  expect(ids(musicVideoConditioningReferences(p, { prompt: 'Q meets Xi' }))).toEqual(['lead.png', 'guest.png', 'authored.png']);
  expect(ids(musicVideoConditioningReferences(p, { prompt: 'q meets xi at a DJ booth with Qwerty' }))).toEqual(['lead.png']);
});

it('drops inactive generated cast sheets and catalog-image aliases from new renders', () => {
  const p = { concept: { subjects: [
    { id: 'cs-protagonist', kind: 'character', role: 'protagonist', name: 'Q', active: false },
    { id: 'cs-cast-guest', kind: 'character', name: 'Q', active: true },
  ] }, castAndSets: { status: 'approved', direction: { cast: [{ id: 'guest', name: 'Q' }] },
    catalogCheckin: { items: [{ subjectId: 'cs-protagonist', images: ['old.png'] }] },
  }, visualSpec: { references: [
    { id: 'mvr-cs-character', imageId: 'old.png', condition: true },
    { id: 'old-alias', imageId: 'old.png', condition: true },
    { id: 'mvr-cs-cast-guest', imageId: 'new.png', condition: true },
  ] } };
  expect(ids(musicVideoConditioningReferences(p, { prompt: 'Q walks' }))).toEqual(['new.png']);
  p.concept.subjects = p.concept.subjects.map(subject => ({ ...subject, active: !subject.active }));
  expect(ids(musicVideoConditioningReferences(p, { prompt: 'Q walks' }))).toEqual(['old.png']);
});

// Uniquely catches the still renderer's 16-image budget silently cutting a 30-reference video selection.
it('preserves all explicit clip selections for Higgsfield cap validation', () => {
  const references = Array.from({ length: 31 }, (_, i) => ({ id: `ref-${i}`, imageId: `ref-${i}.png`, role: 'prop', condition: true }));
  const p = project(references);
  const choices = musicVideoReferenceChoices(p);
  const scene = { clipReferenceIds: choices.map((ref) => ref.id) };
  expect(musicVideoClipConditioningReferences(p, scene)).toHaveLength(31);
});

// A comparison sheet is one image on both characters' records; its reference must name both owners
// whichever record is read first, and never an inactive alternate that also holds it (#16185).
describe('linked comparison sheet owners', () => {
  const sheet = (extra = {}) => ({ kind: 'reference', role: 'sheet:comparison', mediaKey: 'pair-sheet.png', ...extra });
  const castMedia = {
    'chr-a': [sheet({ library: { comparedWith: 'chr-b' } }), { kind: 'reference', role: 'sheet:comparison-solo', mediaKey: 'a-half.png' }],
    'chr-b': [sheet(), { kind: 'reference', role: 'sheet:comparison-solo', mediaKey: 'b-half.png' }],
    'chr-b-alt': [sheet()],
  };
  const a = { id: 'a', ingredientId: 'chr-a', name: 'Alpha', kind: 'character' };
  const b = { id: 'b', ingredientId: 'chr-b', name: 'Beta', kind: 'character' };
  const linked = (subjects) => musicVideoLinkedCastReferences({ concept: { subjects } }, castMedia);
  const shared = (subjects) => linked(subjects).find((ref) => ref.imageId === 'pair-sheet.png');

  it('names both owners, left half first, in either record order', () => {
    for (const subjects of [[a, b], [b, a]]) {
      expect(shared(subjects)).toMatchObject({ id: musicVideoLinkedReferenceId('pair-sheet.png'), subjectId: 'a', subjectIds: ['a', 'b'],
        label: 'Alpha and Beta · Comparison sheet', comparison: { names: ['Alpha', 'Beta'], sides: true } });
      expect(linked(subjects).filter((ref) => ref.imageId === 'pair-sheet.png')).toHaveLength(1);
    }
    const project = { concept: { subjects: [b, a] } };
    expect(musicVideoReferenceSubjectIds(project, shared([b, a]))).toEqual(['a', 'b']);
  });

  it('keeps each solo half to its own character', () => {
    const refs = linked([a, b]);
    expect(refs.find((ref) => ref.imageId === 'a-half.png')).toMatchObject({ subjectId: 'a' });
    expect(refs.find((ref) => ref.imageId === 'b-half.png')).toMatchObject({ subjectId: 'b' });
    expect(refs.filter((ref) => ref.subjectIds)).toHaveLength(1);
  });

  it('never makes an inactive alternate an owner', () => {
    const alternate = { id: 'b-alt', ingredientId: 'chr-b-alt', name: 'Beta', kind: 'character', active: true };
    const ref = shared([a, { ...b, active: false }, alternate]);
    expect(ref).toMatchObject({ subjectIds: ['a', 'b-alt'], comparison: { sides: false } });
    // With the alternate's record not holding the sheet, the lead owns it alone.
    const solo = musicVideoLinkedCastReferences({ concept: { subjects: [a, { ...b, active: false }, { ...alternate, ingredientId: 'chr-none' }] } }, castMedia)
      .find((candidate) => candidate.imageId === 'pair-sheet.png');
    expect(solo).toMatchObject({ subjectId: 'a', label: 'Alpha · Comparison sheet' });
    expect(solo.subjectIds).toBeUndefined();
  });
});
