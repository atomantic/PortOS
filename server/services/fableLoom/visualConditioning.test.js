import { describe, expect, it, vi } from 'vitest';
import { ServerError } from '../../lib/errorHandler.js';
import { CLOUD_VIDEO_GEN_MODES, hostedVideoConditioningModel } from '../../lib/generationModes.js';
import { analyzeEpisodeContinuity } from '../../lib/fableLoom/fableLoomContinuity.js';
import { buildEpisodeProductionPlan } from '../../lib/fableLoom/fableLoomProduction.js';
import { DEFAULT_REGISTRY } from '../../lib/mediaModels/catalogDefaults.js';
import { fableLoomImageBackend } from '../imageGen/fableLoomParams.js';
import {
  compileFableLoomVisualRequest,
  fableLoomImageCapabilities,
  fableLoomVideoCapabilities,
} from './visualConditioning.js';

const localImageToVideoModel = Object.values(DEFAULT_REGISTRY.video).flat().find((model) => model?.supportedModes?.includes('image'));

const identityPack = (prefix) => ({
  assets: [
    { role: 'neutral', imageRef: `${prefix}-neutral.png`, approved: true },
    { role: 'profile', imageRef: `${prefix}-profile.png`, approved: true },
    { role: 'full-body', imageRef: `${prefix}-body.png`, approved: true },
  ],
  avoid: [`wrong ${prefix} face`],
});

const universe = {
  id: 'universe-1',
  // Free-text direction authored for the WRITING stages: it names canon that
  // is nowhere near a given shot, so it must never reach a render prompt.
  styleNotes: 'Stage Aruun as a massive but local physical presence. Keep the tone PG-13.',
  influences: { embrace: ['ligne claire', 'flat matte color fields'], avoid: ['photoreal', 'gore'] },
  characters: [{
    id: 'char-a', name: 'Aria', physicalDescription: 'silver braid',
    imageRefs: ['aria-neutral.png', 'aria-profile.png', 'aria-body.png'],
    identityPack: identityPack('aria'),
    wardrobes: [{ id: 'wardrobe-red', name: 'Red coat', description: 'weathered wool' }],
  }, {
    id: 'char-b', name: 'Bex', physicalDescription: 'round glasses',
    imageRefs: ['bex-neutral.png', 'bex-profile.png', 'bex-body.png'],
    identityPack: identityPack('bex'),
  }],
  places: [{ id: 'place-1', name: 'Atrium', description: 'glass roof', primaryImageRef: 'atrium.png' }],
  objects: [{ id: 'object-1', name: 'Compass', description: 'brass', primaryImageRef: 'compass.png' }],
};

const loomWith = (visualCanon, { convergence = false } = {}) => ({
  id: 'loom-1', universeId: universe.id,
  episodes: [{
    id: 'episode-1', startNodeId: 'opening',
    nodes: [
      { id: 'opening', image: 'opening.png', transitions: ['shot', ...(convergence ? ['alternate'] : [])].map((targetNodeId) => ({ targetNodeId })) },
      ...(convergence ? [{ id: 'alternate', image: 'alternate.png', transitions: [{ targetNodeId: 'shot' }] }] : []),
      {
        id: 'shot', title: 'Aria enters the Atrium with the Compass', imagePrompt: 'A cautious arrival',
        visualCanon, transitions: [], image: 'storyboard.png',
      },
    ],
  }],
});

const deps = (loom) => ({
  loadLoom: vi.fn(async () => loom),
  loadUniverse: vi.fn(async () => universe),
  resolveAsset: (filename) => filename ? `/approved/${filename}` : null,
  resolveLoras: vi.fn(async () => [{
    filename: 'aria-v2.safetensors', scale: 0.75, triggerWord: 'ARIA_V2',
    character: { entryId: 'char-a' },
  }]),
  hashFile: vi.fn(async () => 'a'.repeat(64)),
  now: () => '2026-08-29T00:00:00.000Z',
});

const lockedBinding = {
  mode: 'locked',
  characterAppearances: [{
    characterId: 'char-a', wardrobeId: 'wardrobe-red', expression: 'alert', continuityNotes: 'coat stays wet',
  }],
  placeId: 'place-1', objectIds: ['object-1'], storyboardImageApproved: true,
};

describe('FableLoom visual conditioning compiler', () => {
  // Catches rejecting two cloud-bound characters or over-admitting their reference budget.
  it('admits locked Runway scenes with both approved identity anchors inside three slots', async () => {
    const loom = loomWith({ mode: 'locked', characterAppearances: [{ characterId: 'char-a' }, { characterId: 'char-b' }] });
    const { capability } = fableLoomImageBackend({ mode: 'runway', cloudModel: 'gen4_image' });
    expect(capability).toMatchObject({ referenceBudget: 3, multiCharacterPreservation: true });
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability,
      authoredPrompt: 'Two rivals', ...deps(loom),
    });
    expect(result.visualConditioning.status).toBe('locked');
    expect(result.visualConditioning.assets.filter((asset) => asset.role === 'character-neutral').map((asset) => asset.label)).toEqual(['Aria', 'Bex']);
    expect(result.referenceImagePaths).toEqual(['/approved/opening.png', '/approved/aria-neutral.png', '/approved/bex-neutral.png']);
  });

  // Catches Runway's per-model reference cap being ignored, which would starve Seedream of anchors.
  it('admits Seedream with its own wider reference budget', () => {
    expect(fableLoomImageBackend({ mode: 'runway', cloudModel: 'seedream5_pro' }).capability).toMatchObject({ referenceBudget: 10, multiCharacterPreservation: true });
  });

  it('compiles stable bindings, approved identity assets, adapters, graph continuity and provenance', async () => {
    const loom = loomWith(lockedBinding);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({
        mode: 'local', model: { id: 'flux2-klein', runner: 'flux2', loraCompatKey: 'flux2-4b' }, inputBudget: 6,
      }),
      authoredPrompt: 'A cautious arrival',
      ...deps(loom),
    });

    expect(result.prompt).toContain('Character: Aria');
    expect(result.prompt).toContain('Wardrobe: Red coat');
    expect(result.prompt).toContain('ARIA_V2');
    expect(result.negativePrompt).toContain('wrong aria face');
    // Pin the complete render text before moving composition out of admission.
    expect(result.prompt).toBe([
      'Universe style: ligne claire, flat matte color fields',
      'Environment: Atrium. glass roof',
      'Character: Aria. silver braid. Wardrobe: Red coat weathered wool. Expression: alert. Continuity: coat stays wet. Identity adapter triggers: ARIA_V2',
      'Object: Compass. brass',
      'Presentation: no subtitles, captions, dialogue lettering, speech balloons, or text overlays. Dialogue is spoken audio only; never draw the script into the image.',
      'The preceding image is temporal context. Preserve recurring identities and props, but follow the current authored location and camera framing; do not copy the previous location across an intentional scene change.',
      'A cautious arrival',
    ].join('\n\n'));
    expect(result.negativePrompt).toBe('subtitles, captions, dialogue lettering, speech balloons, text overlays, photoreal, gore, wrong aria face');
    // Every block around the scene's text is listed for the render's chips (#11317).
    expect(result.promptAdditions.map((item) => item.label)).toEqual([
      'Universe style', 'Environment', 'Character: Aria', 'Object: Compass', 'No on-screen text',
      'Previous image continuity', 'Added to the negative prompt',
    ]);
    expect(result.promptAdditions.at(-1).text).toBe(result.negativePrompt);
    expect(result.visualConditioning.compiledPrompt).toBe(result.prompt);
    expect(result.visualConditioning.compiledNegativePrompt).toBe(result.negativePrompt);
    expect(result.visualConditioning).toMatchObject({
      status: 'locked', compilerVersion: '1.2.0', universeId: universe.id,
      temporalSourceNodeId: 'opening',
      bindings: { inferred: false, placeId: 'place-1', objectIds: ['object-1'] },
      adapters: [{ filename: 'aria-v2.safetensors', scale: 0.75, sha256: 'a'.repeat(64) }],
    });
    expect(result.visualConditioning.assets[0]).toMatchObject({ role: 'temporal-predecessor', filename: 'opening.png' });
    expect(result.referenceImagePaths.every((path) => path.startsWith('/approved/'))).toBe(true);
    expect(JSON.stringify(result.visualConditioning)).not.toContain('/approved/');
  });

  // Catches the shipped local default losing canon images, or recording a strength its runner never applies.
  it.each([
    ['Qwen Image 2.1', { id: 'qwen-image-2.1', runner: 'qwen', pipelineClass: 'QwenImage21Pipeline' }, 6, 1],
    ['a cloud backend', { id: 'gpt-image' }, 4, 1, 'codex'],
    ['a model that declares a smaller cap', { id: 'qwen-image-2.1', runner: 'qwen', pipelineClass: 'QwenImage21Pipeline', maxReferenceImages: 2 }, 2, 1],
    ['FLUX.2', { id: 'flux2-klein', runner: 'flux2' }, 4, 0.4],
  ])('compiles canon references for %s with the strengths it applies', async (_name, model, count, predecessorStrength, mode = 'local') => {
    const loom = loomWith(lockedBinding);
    const capability = fableLoomImageCapabilities({ mode, model, inputBudget: count });
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability, ...deps(loom),
    });
    expect(result.referenceImagePaths).toHaveLength(count);
    expect(result.referenceImageStrengths).toEqual([predecessorStrength, ...Array(count - 1).fill(1)]);
    expect(result.visualConditioning.referenceImageStrengths).toEqual(result.referenceImageStrengths);
    expect(result.visualConditioning.capability).not.toHaveProperty('appliesReferenceStrength');
  });

  // Uniquely catches the compiler cutting a long scene prompt instead of sending it whole (#11317).
  it('sends a long scene prompt whole', async () => {
    const loom = loomWith(lockedBinding);
    const authoredPrompt = 'a long careful shot description. '.repeat(400);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 6 }), authoredPrompt, ...deps(loom),
    });
    expect(result.prompt.length).toBeGreaterThan(8000);
    expect(result.prompt.endsWith(authoredPrompt.trim())).toBe(true);
  });

  it('keeps a shared set across camera cuts without carrying that room into another scene', async () => {
    const loom = loomWith(lockedBinding);
    const [previous, current] = loom.episodes[0].nodes;
    previous.shot = { dramaticSceneId: 'scene-a', framing: 'Wide establishing view' };
    current.shot = { dramaticSceneId: 'scene-a', framing: 'Close profile from the same side of the axis' };
    const compile = () => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 6 }), ...deps(loom),
    });
    const result = await compile();
    expect(result.prompt).toContain('Same dramatic scene:');
    expect(result.prompt).toContain('room geometry');
    expect(result.prompt).toContain(current.shot.framing);
    expect(result.prompt).toContain('Dialogue is spoken audio only');
    expect(result.negativePrompt).toContain('subtitles');
    current.shot.dramaticSceneId = 'scene-b';
    const changed = await compile();
    expect(changed.prompt).not.toContain('Same dramatic scene:');
    expect(changed.prompt).toContain('intentional scene change');
  });

  it('tells the video model the length of the clip it makes, not of the planned shot', async () => {
    const loom = loomWith(lockedBinding);
    loom.episodes[0].nodes[1].shot = { dramaticSceneId: 'opening', durationSeconds: 10 };
    const compile = (clipSeconds) => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video', clipSeconds,
      sourceImagePath: '/approved/storyboard.png',
      capability: fableLoomVideoCapabilities({ backend: 'google', model: { supportedModes: ['image'] } }), ...deps(loom),
    });
    expect((await compile(8)).prompt).toContain('Shot duration: 8 seconds.');
    expect((await compile(121 / 24)).prompt).toContain('Shot duration: 5 seconds.');
    expect((await compile(null)).prompt).toContain('Shot duration: 10 seconds.');
  });

  it('keeps canon exclusions in the prompt for a local video model that refuses a negative prompt', async () => {
    const loom = loomWith(lockedBinding);
    const compile = (supportsNegativePrompt) => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video', sourceImagePath: '/approved/storyboard.png',
      capability: fableLoomVideoCapabilities({ backend: 'local', model: { supportedModes: ['image'], supportsNegativePrompt } }), ...deps(loom),
    });
    const refusing = await compile(false);
    expect(refusing.negativePrompt).toBe('');
    expect(refusing.prompt).toContain('Avoid: subtitles');
    expect((await compile(undefined)).negativePrompt).toContain('subtitles');
  });

  it('preserves complete Reactor dialogue and rejects oversize shots before rendering', async () => {
    const loom = loomWith(lockedBinding);
    const current = loom.episodes[0].nodes[1];
    current.prose = 'ARIA\nThe last shuttle leaves tonight.';
    current.videoPrompt = 'She folds the ticket.';
    const compile = (authoredNegativePrompt) => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video',
      sourceImagePath: '/approved/storyboard.png', authoredNegativePrompt,
      capability: fableLoomVideoCapabilities({ backend: 'reactor', model: { supportedModes: ['image'] } }), ...deps(loom),
    });
    const result = await compile();
    expect(result.prompt).toContain(current.prose);
    expect(result.prompt).toContain('No subtitles');
    expect(result.prompt.length).toBeLessThanOrEqual(800);
    expect(result.prompt).toBe([
      'Animate this reference as one continuous shot. Preserve its cast, room, props, lighting and screen direction. No subtitles, captions, speech balloons or text overlays. Dialogue is audio only.',
      'She folds the ticket.',
      'Script: ARIA\nThe last shuttle leaves tonight.',
    ].join('\n'));
    expect(result.sourceImagePath).toBe('/approved/storyboard.png');
    expect(result.negativePrompt).toBe('');
    expect(result.promptAdditions.map(({ id }) => id)).not.toContain('canon-avoid');
    expect(result.visualConditioning.compiledPrompt).toBe(result.prompt);
    expect(result.visualConditioning.compiledNegativePrompt).toBe('');
    await expect(compile('  fog  ')).rejects.toMatchObject({ status: 400, code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
    current.visualCanon = { ...lockedBinding, mode: 'draft', storyboardImageApproved: false };
    expect((await compile()).sourceImagePath).toBe('/approved/storyboard.png');
    current.image = null;
    await expect(compile()).rejects.toMatchObject({ code: 'FABLELOOM_REACTOR_REFERENCE_REQUIRED' });
    current.image = 'storyboard.png';
    current.visualCanon = lockedBinding;
    current.prose = 'x'.repeat(801);
    await expect(compile()).rejects.toMatchObject({ code: 'FABLELOOM_REACTOR_PROMPT_TOO_LONG' });
  });

  // Catches a hold loop or exit clip being told to play the entry clip's script again.
  it.each([
    ['google', (script) => `Shot duration: 6 seconds. Play only this shot's current script, preserving each named speaker's voice: ${script}`],
    ['reactor', (script) => `Script: ${script}`],
  ])('gives the script to the entry clip only on %s', async (backend, scriptLine) => {
    const loom = loomWith(lockedBinding);
    const current = loom.episodes[0].nodes[1];
    current.prose = 'Aria grips the bars.\n\nARIA\nLeft or right? Tell me now.';
    current.shot = { durationSeconds: 6 };
    const compile = (role, authoredPrompt) => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot', ...(role ? { role } : {}) },
      kind: 'video', authoredPrompt, sourceImagePath: '/approved/storyboard.png',
      capability: fableLoomVideoCapabilities({ backend, model: { supportedModes: ['image'] } }), ...deps(loom),
    });

    const entry = await compile('entry', 'Rain falls at the gate');
    expect(entry.prompt).toContain(scriptLine(current.prose));
    expect((await compile(null, 'Rain falls at the gate')).prompt).toBe(entry.prompt);

    const exit = await compile('exit', 'Aria climbs through the torn hull');
    expect(exit.prompt).toContain('Aria climbs through the torn hull');
    expect(exit.prompt).toContain('Shot duration: 6 seconds.');
    expect(exit.prompt).not.toMatch(/Script:|Play only|Left or right|Nobody speaks/);

    const hold = await compile('hold', 'Rain falls while Aria shifts her weight');
    expect(hold.prompt).toContain('Shot duration: 6 seconds.');
    expect(hold.prompt).not.toMatch(/Script:|Play only|Left or right/);
    expect(hold.promptAdditions.find(({ id }) => id === 'hold-loop')).toMatchObject({ label: 'Hold loop', text: expect.stringContaining('Nobody speaks') });
    expect(hold.prompt).toContain(hold.promptAdditions.find(({ id }) => id === 'hold-loop').text);
    expect(hold.visualConditioning.compiledPrompt).toBe(hold.prompt);

    // Without any text of its own, a clip still gets none of the script.
    for (const role of ['hold', 'exit']) {
      const bare = await compile(role, '');
      expect(bare.prompt).not.toContain('Left or right');
      expect(bare.prompt.includes('Nobody speaks')).toBe(role === 'hold');
    }
  });

  it('reports the Reactor reference error before accumulated locked-canon failures', async () => {
    const loom = loomWith({
      ...lockedBinding,
      storyboardImageApproved: false,
      characterAppearances: [{ characterId: 'missing-character' }],
    });
    await expect(compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video',
      sourceImagePath: '/approved/storyboard.png',
      capability: fableLoomVideoCapabilities({ backend: 'reactor', model: { supportedModes: ['image'] } }),
      ...deps(loom),
    })).rejects.toMatchObject({
      status: 422, code: 'FABLELOOM_REACTOR_REFERENCE_REQUIRED',
      message: 'Review and approve the current storyboard reference before rendering with Reactor.',
    });
  });

  it('uses the explicit draft character anchor without changing approved canon', async () => {
    const loom = loomWith({ ...lockedBinding, mode: 'draft', characterAppearances: [{ characterId: 'char-a', referenceImage: 'draft-anchor.png' }] });
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 4 }),
      authoredPrompt: 'A cautious arrival', ...deps(loom),
    });
    expect(result.referenceImagePaths).toContain('/approved/draft-anchor.png');
    expect(result.visualConditioning.status).not.toBe('locked');
    const locked = loomWith({ ...lockedBinding, characterAppearances: [{ characterId: 'char-a', referenceImage: 'draft-anchor.png' }] });
    const approved = await compileFableLoomVisualRequest({
      tag: { loomId: locked.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 6 }),
      authoredPrompt: 'A cautious arrival', ...deps(locked),
    });
    expect(approved.referenceImagePaths).not.toContain('/approved/draft-anchor.png');
    expect(approved.referenceImagePaths).toContain('/approved/aria-neutral.png');
  });

  it('renders curated style tokens once and never the writing-stage styleNotes', async () => {
    const loom = loomWith(lockedBinding);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', model: { id: 'gpt-image' }, inputBudget: 4 }),
      // What the browser actually POSTs: it composes the same universe preset
      // onto the scene prompt before the compiler ever sees it.
      authoredPrompt: 'ligne claire, flat matte color fields. A cautious arrival',
      authoredNegativePrompt: 'photoreal, gore',
      ...deps(loom),
    });

    expect(result.prompt).not.toContain('Aruun');
    expect(result.prompt).not.toContain('PG-13');
    // The tokens appear exactly once, and in FRONT of the canon context — a
    // diffusion model weights early tokens heaviest, so a surviving copy
    // stranded after the place/character blocks is not equivalent.
    expect(result.prompt.match(/ligne claire/g)).toHaveLength(1);
    expect(result.prompt.startsWith('Universe style: ligne claire, flat matte color fields')).toBe(true);
    expect(result.prompt.indexOf('Universe style:')).toBeLessThan(result.prompt.indexOf('Environment:'));
    expect(result.prompt).toContain('A cautious arrival');
    expect(result.negativePrompt.match(/photoreal/g)).toHaveLength(1);
    expect(result.negativePrompt.match(/gore/g)).toHaveLength(1);
  });

  it('strips a series style override the browser prepended so the tokens survive exactly once (#8442)', async () => {
    // Mirrors what `universeStylePreset(universe, series)` composes in the
    // browser (client/src/lib/universeStylePreset.js, now a re-export of the
    // server's) for a 'prepend'-mode (the default) series override: the
    // override leads, the universe embrace tokens trail.
    const loom = loomWith(lockedBinding);
    loom.seriesId = 'series-1';
    const series = { id: 'series-1', universeId: universe.id, stylePromptOverride: 'washed sepia tone', stylePromptOverrideMode: 'prepend' };
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', model: { id: 'gpt-image' }, inputBudget: 4 }),
      authoredPrompt: 'washed sepia tone. ligne claire, flat matte color fields. A cautious arrival',
      loadSeries: vi.fn(async () => series),
      ...deps(loom),
    });

    expect(result.prompt.startsWith('Universe style: washed sepia tone. ligne claire, flat matte color fields')).toBe(true);
    expect(result.prompt.match(/ligne claire/g)).toHaveLength(1);
    expect(result.prompt.match(/flat matte color fields/g)).toHaveLength(1);
    expect(result.prompt.match(/washed sepia tone/g)).toHaveLength(1);
    expect(result.prompt).toContain('A cautious arrival');
  });

  it('drops the universe embrace tokens entirely for a series in override mode (#8442)', async () => {
    const loom = loomWith(lockedBinding);
    loom.seriesId = 'series-1';
    const series = { id: 'series-1', universeId: universe.id, stylePromptOverride: 'washed sepia tone', stylePromptOverrideMode: 'override' };
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', model: { id: 'gpt-image' }, inputBudget: 4 }),
      authoredPrompt: 'washed sepia tone. A cautious arrival',
      loadSeries: vi.fn(async () => series),
      ...deps(loom),
    });

    expect(result.prompt.startsWith('Universe style: washed sepia tone')).toBe(true);
    expect(result.prompt).not.toContain('ligne claire');
    expect(result.prompt).not.toContain('flat matte color fields');
    expect(result.prompt).toContain('A cautious arrival');
    // Avoid tokens still come from the universe regardless of override mode.
    expect(result.negativePrompt).toContain('photoreal');
  });

  it('still contributes the curated style tokens a render prompt has not already named', async () => {
    const loom = loomWith(lockedBinding);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', model: { id: 'gpt-image' }, inputBudget: 4 }),
      authoredPrompt: 'A cautious arrival',
      ...deps(loom),
    });

    expect(result.prompt).toContain('Universe style: ligne claire, flat matte color fields');
    expect(result.negativePrompt).toContain('photoreal');
  });

  it('injects the loom canonical protagonist and locked wardrobe into an on-screen canon shot', async () => {
    const loom = loomWith({ ...lockedBinding, characterAppearances: [] });
    loom.protagonistCharacterId = 'char-a';
    loom.protagonistWardrobeId = 'wardrobe-red';
    loom.protagonistWardrobeLocked = true;

    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({
        mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 6,
      }),
      ...deps(loom),
    });

    expect(result.prompt).toContain('Character: Aria');
    expect(result.prompt).toContain('Wardrobe: Red coat');
    expect(result.visualConditioning.bindings).toMatchObject({
      protagonist: { characterId: 'char-a', wardrobeId: 'wardrobe-red', presence: 'onscreen' },
      characterAppearances: [{ characterId: 'char-a', wardrobeId: 'wardrobe-red' }],
    });
  });

  it('omits the protagonist from an off-screen communicator scene while preserving the side-device manifest', async () => {
    const loom = loomWith({ ...lockedBinding });
    loom.protagonistCharacterId = 'char-a';
    loom.protagonistWardrobeId = 'wardrobe-red';
    loom.protagonistWardrobeLocked = true;
    loom.participationMode = 'helper';
    loom.episodes[0].nodes.at(-1).interactionWindow = {
      enabled: true,
      protagonistCharacterId: 'char-a',
      protagonistPresence: 'offscreen',
    };

    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({
        mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 6,
      }),
      ...deps(loom),
    });

    expect(result.prompt).not.toContain('Character: Aria');
    expect(result.prompt).toContain('Aria, the canonical protagonist, is speaking through the communicator off-screen');
    expect(result.prompt).toContain('show the obstacle or environment the protagonist cannot see');
    expect(result.prompt).toContain('never use a standalone comms device as the subject');
    expect(result.negativePrompt).toContain('visible Aria');
    expect(result.negativePrompt).toContain('standalone communicator');
    expect(result.visualConditioning.bindings).toMatchObject({
      protagonist: { characterId: 'char-a', wardrobeId: 'wardrobe-red', presence: 'offscreen' },
      characterAppearances: [],
    });
    expect(result.visualConditioning.omitted).toContainEqual({
      role: 'character', bindingId: 'char-a', reason: 'protagonist-offscreen',
    });
  });

  it('keeps the protagonist in the picture of a helper story ending, whatever mode the ending was saved with', async () => {
    const loom = loomWith({ ...lockedBinding });
    Object.assign(loom, { protagonistCharacterId: 'char-a', participationMode: 'helper' });
    Object.assign(loom.episodes[0].nodes.at(-1), { isEnding: true, playbackMode: 'decision', audienceConnection: 'connected' });
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 6 }),
      ...deps(loom),
    });
    expect(result.prompt).toContain('Character: Aria');
    expect(result.negativePrompt).not.toContain('visible Aria');
  });

  it('keeps another character visible while the canonical protagonist is off-screen', async () => {
    const loom = loomWith({ mode: 'draft', characterAppearances: [{ characterId: 'char-b', referenceImage: 'bex-neutral.png' }] });
    loom.protagonistCharacterId = 'char-a';
    loom.episodes[0].nodes.at(-1).protagonistPresence = 'offscreen';
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 4 }),
      authoredPrompt: 'Close-up of Bex telling a story.', ...deps(loom),
    });
    expect(result.prompt).toContain('keep Aria off-screen');
    expect(result.prompt).toContain('Show the explicitly bound cast (Bex)');
    expect(result.prompt).not.toContain('show the obstacle or environment');
    expect(result.negativePrompt).toContain('visible Aria');
    expect(result.negativePrompt).not.toContain('visible Bex');
    expect(result.referenceImagePaths).toContain('/approved/bex-neutral.png');
  });

  it('fails a locked render when a backend cannot preserve the bound cast', async () => {
    const loom = loomWith({
      ...lockedBinding,
      characterAppearances: [{ characterId: 'char-a' }, { characterId: 'char-b' }],
    });
    const run = compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 4 }),
      ...deps(loom),
    });
    await expect(run).rejects.toMatchObject({
      code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE',
      message: expect.stringContaining('does not declare multi-character preservation for 2 characters'),
    });
  });

  it('requires an approved storyboard first frame for locked video and records capability degradation', async () => {
    const loom = loomWith({ ...lockedBinding, storyboardImageApproved: false });
    const capability = fableLoomVideoCapabilities({
      backend: 'local', model: { id: 'ltx-example', supportedModes: ['text', 'image', 'fflf'] },
    });
    await expect(compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
      kind: 'video', capability, sourceImagePath: '/approved/storyboard.png', ...deps(loom),
    })).rejects.toBeInstanceOf(ServerError);

    // A draft scene, and a scene without canon settings, start from their image and record that it is not approved.
    const node = loom.episodes[0].nodes.at(-1);
    for (const visualCanon of [{ ...node.visualCanon, mode: 'draft' }, null]) {
      node.visualCanon = visualCanon;
      const draft = await compileFableLoomVisualRequest({
        tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
        kind: 'video', capability, sourceImagePath: '/approved/storyboard.png', ...deps(loom),
      });
      expect(draft.sourceImagePath).toBe('/approved/storyboard.png');
      expect(draft.visualConditioning.status).toBe('degraded');
      expect(draft.visualConditioning.warnings).toContain('Storyboard image is not approved');

      const stale = await compileFableLoomVisualRequest({
        tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' },
        kind: 'video', capability, sourceImagePath: '/approved/replaced.png', ...deps(loom),
      });
      expect(stale.sourceImagePath).toBeNull();
    }
  });

  it.each([
    ...CLOUD_VIDEO_GEN_MODES.map((backend) => [backend, hostedVideoConditioningModel(backend)]),
    ['local', localImageToVideoModel],
  ])('makes a locked %s clip of two characters from their approved storyboard image only', async (backend, model) => {
    const loom = loomWith({
      mode: 'locked', storyboardImageApproved: true, characterAppearances: [{ characterId: 'char-a' }, { characterId: 'char-b' }],
    });
    const compile = () => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video', authoredPrompt: 'Two rivals circle.',
      capability: fableLoomVideoCapabilities({ backend, model }), sourceImagePath: '/approved/storyboard.png', ...deps(loom),
    });
    const clip = await compile();
    expect(clip.visualConditioning.status).toBe('locked');
    expect(clip.sourceImagePath).toBe('/approved/storyboard.png');

    loom.episodes[0].nodes.at(-1).visualCanon.storyboardImageApproved = false;
    await expect(compile()).rejects.toThrow(backend === 'reactor'
      ? /approve the current storyboard reference/
      : /storyboard first frame is missing, stale, or not author-approved$/);
  });

  it('puts the canon exclusions in a Gemini clip prompt, because Gemini takes no negative prompt', async () => {
    const loom = loomWith({ ...lockedBinding, mode: 'draft' });
    const clip = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'video', authoredPrompt: 'Aria turns.',
      capability: fableLoomVideoCapabilities({ backend: 'gemini', model: hostedVideoConditioningModel('gemini') }),
      sourceImagePath: '/approved/storyboard.png', ...deps(loom),
    });
    expect(clip.negativePrompt).toBe('');
    const exclusions = clip.promptAdditions.find(({ id }) => id === 'canon-avoid');
    expect(exclusions.label).toBe('Visual exclusions');
    expect(exclusions.text).toContain('wrong aria face');
    expect(clip.prompt).toContain(exclusions.text);
  });

  it('uses an explicit incoming source at convergence and rejects a non-incoming override', async () => {
    const loom = loomWith({ ...lockedBinding, continuitySourceNodeId: 'alternate' }, { convergence: true });
    const capability = fableLoomImageCapabilities({
      mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 8,
    });
    const valid = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability, ...deps(loom),
    });
    expect(valid.visualConditioning.temporalSourceNodeId).toBe('alternate');

    loom.episodes[0].nodes.at(-1).visualCanon.continuitySourceNodeId = 'missing';
    await expect(compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability, ...deps(loom),
    })).rejects.toMatchObject({ code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE' });

    delete loom.episodes[0].nodes.at(-1).visualCanon.continuitySourceNodeId;
    await expect(compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability, ...deps(loom),
    })).rejects.toMatchObject({ code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE' });
  });

  it('refuses a locked source that itself follows from the scene, and continues a draft without it', async () => {
    const loom = loomWith({ ...lockedBinding, continuitySourceNodeId: 'alternate' }, { convergence: true });
    const [opening, , shot] = loom.episodes[0].nodes;
    opening.transitions = [{ targetNodeId: 'shot' }];
    shot.transitions = [{ targetNodeId: 'alternate' }];
    const compile = () => compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 8 }), ...deps(loom),
    });
    await expect(compile()).rejects.toMatchObject({
      code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE', message: expect.stringContaining('itself follows from this scene'),
    });
    shot.visualCanon.mode = 'draft';
    const { visualConditioning } = await compile();
    expect(visualConditioning.temporalSourceNodeId).toBeNull();
    expect(visualConditioning.omitted).toContainEqual({ role: 'temporal-predecessor', bindingId: null, reason: 'circular-source' });
  });

  it('records every compatible adapter that exceeds the backend budget and blocks locked output', async () => {
    const loom = loomWith(lockedBinding);
    const injected = deps(loom);
    injected.resolveLoras.mockResolvedValue([
      { filename: 'aria-a.safetensors', scale: 0.7, character: { entryId: 'char-a' } },
      { filename: 'aria-b.safetensors', scale: 0.8, character: { entryId: 'char-a' } },
    ]);
    const capability = {
      ...fableLoomImageCapabilities({
        mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 8,
      }),
      loraBudget: 1,
    };

    const run = compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability, ...injected,
    });
    await expect(run).rejects.toMatchObject({
      code: 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE',
      context: { details: { visualConditioning: { omitted: [expect.objectContaining({
        role: 'character-adapter', filename: 'aria-b.safetensors', reason: 'adapter-budget',
      })] } } },
    });
  });

  it('keeps legacy inferred bindings explicitly draft/degraded', async () => {
    const loom = loomWith(null);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'external', inputBudget: 4 }), ...deps(loom),
    });
    expect(result.visualConditioning).toMatchObject({ status: 'degraded', bindings: { inferred: true } });
    expect(result.visualConditioning.omitted.length).toBeGreaterThan(0);
  });

  it('resolves an older loom through its linked series and leaves unlinked legacy scenes unchanged', async () => {
    const loom = loomWith(lockedBinding);
    loom.universeId = null;
    loom.seriesId = 'series-1';
    const injected = deps(loom);
    const result = await compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({
        mode: 'local', model: { id: 'flux2-klein', runner: 'flux2' }, inputBudget: 8,
      }),
      loadSeries: vi.fn(async () => ({ id: 'series-1', universeId: universe.id })),
      ...injected,
    });
    expect(result.visualConditioning.universeId).toBe(universe.id);

    loom.seriesId = null;
    loom.episodes[0].nodes.at(-1).visualCanon = null;
    await expect(compileFableLoomVisualRequest({
      tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
      capability: fableLoomImageCapabilities({ mode: 'external', inputBudget: 4 }),
      ...injected,
    })).resolves.toBeNull();
  });
});

it('resolves a manual photography override once, preserves its finishing snapshot and honors Off', async () => {
  const { naturalUniverseVisualProfile } = await import('../../lib/universe/universeVisualProfile.js');
  const { applyImageVisualProfile } = await import('../imageGen/visualProfile.js');
  const profile = naturalUniverseVisualProfile();
  const loom = loomWith(lockedBinding);
  const args = { tag: { loomId: loom.id, episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image', capability: fableLoomImageCapabilities({ mode: 'codex', inputBudget: 8 }), authoredPrompt: 'A cautious arrival', ...deps(loom), loadUniverse: async () => ({ ...universe, visualProfile: profile }) };
  const compiled = await compileFableLoomVisualRequest({ ...args, visualProfileOverride: profile });
  const params = applyImageVisualProfile(compiled, compiled.visualProfile);
  for (const key of ['lighting', 'optics', 'materials']) expect(params.prompt.split(profile.generation[key])).toHaveLength(2);
  expect(params.visualProfile).toEqual(profile);
  const off = await compileFableLoomVisualRequest({ ...args, visualProfileOverride: null });
  expect(off.prompt).not.toContain(profile.generation.lighting);
  expect(off.visualProfile).toBeNull();
});

// The plan and the review each had their own copy of who is in the picture and in which outfit.
describe('the production plan and the continuity review judge the cast that a locked scene renders', () => {
  const linked = { ...universe, characters: [...universe.characters, { id: 'char-new', name: 'Cleo' }] };
  const judge = async (story, scene) => {
    const loom = { ...loomWith({ mode: 'locked', objectIds: [], ...scene.visualCanon }), ...story };
    const [episode] = loom.episodes;
    const shot = episode.nodes.at(-1);
    Object.assign(shot, { image: null, protagonistPresence: scene.protagonistPresence });
    const plan = buildEpisodeProductionPlan({ loom, episode, universe: linked });
    const review = analyzeEpisodeContinuity({ loom, episode, universe: linked });
    return {
      planned: plan.plannedAssets.find(({ nodeId, type }) => nodeId === 'shot' && type === 'image').status !== 'blocked',
      passed: review.findings.every(({ severity, nodeId }) => severity !== 'error' || nodeId !== 'shot'),
      rendered: await compileFableLoomVisualRequest({
        ...deps(loom), loadUniverse: async () => linked,
        tag: { loomId: 'loom-1', episodeId: 'episode-1', nodeId: 'shot' }, kind: 'image',
        capability: fableLoomImageCapabilities({ mode: 'gemini', inputBudget: 6 }), authoredPrompt: 'A cautious arrival',
      }).then(() => true, () => false),
    };
  };
  const deletedOutfit = { characterAppearances: [{ characterId: 'char-a', wardrobeId: 'deleted' }] };
  it.each([
    ['a character without identity images', {}, { visualCanon: { characterAppearances: [{ characterId: 'char-new' }] } }, false],
    ['a protagonist without identity images whom the scene does not list', { protagonistCharacterId: 'char-new' }, {}, false],
    ['a deleted outfit', {}, { visualCanon: deletedOutfit }, false],
    ['a deleted outfit that the locked outfit of the story replaces', {
      protagonistCharacterId: 'char-a', protagonistWardrobeId: 'wardrobe-red', protagonistWardrobeLocked: true,
    }, { visualCanon: deletedOutfit }, true],
    ['a deleted outfit of a protagonist who is off screen', { protagonistCharacterId: 'char-a' }, {
      visualCanon: deletedOutfit, protagonistPresence: 'offscreen',
    }, true],
  ])('%s', async (_label, story, scene, ready) => {
    expect(await judge(story, scene)).toEqual({ planned: ready, passed: ready, rendered: ready });
  });
});
