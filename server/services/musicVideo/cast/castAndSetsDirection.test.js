/**
 * Cast & Sets creative direction — the parse/merge boundary a provider answer
 * crosses: fenced and echoed answers, lenient per-field parsing, the
 * absent-vs-empty merge rule on a revision, and the refusal of a first pass
 * that lacks the required parts.
 */

import { describe, it, expect } from 'vitest';
import {
  applyCastAndSetsDirectionEdits,
  buildCastAndSetsPrompt,
  castAndSetsAllowsImages,
  castAndSetsMedium,
  mergeCastAndSetsDirection,
  parseCastAndSetsResponse,
  songSections,
} from './castAndSetsDirection.js';
import { CAST_SETS_LIMITS } from './castAndSetsDirectionLimits.js';

const project = {
  name: 'Example Song',
  lyricCues: [{ text: 'line one' }, { text: 'line two' }],
  lyricMarkers: [{ type: 'section', label: 'Verse 1', line: 0 }, { type: 'direction', label: 'Whispered', line: 1 }],
  audioAnalysis: { durationSec: 60, bpm: 128, sections: [{ label: 'Intro', startSec: 0, endSec: 20 }, { label: 'Chorus', startSec: 20, endSec: 60 }] },
  automation: { guidance: 'keep it night-lit' },
  concept: { prompt: 'an escape story', style: 'raw flash' },
};
const sections = songSections(project);

const ANSWER = {
  logline: 'She escapes.',
  protagonist: { name: 'Nova', face: 'weathered', hair: 'grey braid', rules: ['No hats'] },
  looks: [{ name: 'Lab', description: 'grey hoodie' }],
  sets: [
    { name: 'Lab Room', description: 'a lamp room', lighting: 'green', sections: [0] },
    { id: 'Harbor!', name: 'Harbor', description: 'wet stone quay', lighting: 'sodium orange' },
    { name: 'Roof', description: 'rain', lighting: 'red' },
  ],
  songMap: [{ section: 'Chorus', setId: 'roof' }, { section: 0, setId: 'harbor' }, { section: 9, setId: 'roof' }],
  tests: [{ setId: 'lab-room', look: 'Lab', action: 'climbing' }, { setId: 'nowhere', action: 'x' }],
  overlayConcept: 'A falling meter.',
  moodRefs: [2, 7],
};

describe('Cast & Sets direction', () => {
  it('matches a revised cast member by id before a duplicate name', () => {
    const previous = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER,
      cast: [{ id: 'one', name: 'Twin', description: 'first', stillness: 'stands left' },
        { id: 'two', name: 'Twin', description: 'second', stillness: 'stands right' }],
    })), { sections }).direction;
    const parsed = parseCastAndSetsResponse(JSON.stringify({ cast: [{ id: 'two', name: 'Twin', description: 'second' }] }));
    expect(mergeCastAndSetsDirection(previous, parsed, { sections }).direction.cast[0].stillness).toBe('stands right');
  });

  it('carries physical behavior through partial revisions and prompts for sourced depth', () => {
    const first = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER,
      protagonist: { ...ANSWER.protagonist, stillness: 'weight on one hip', movement: 'quick steps' },
      cast: [{ id: 'helper', name: 'Helper', description: 'a friend', stillness: 'hands folded', movement: 'slow gait' }],
    })), { sections }).direction;
    const revision = parseCastAndSetsResponse(JSON.stringify({ protagonist: { movement: '' },
      cast: [{ id: 'helper', name: 'Helper', description: 'a friend', movement: '' }] }));
    const revised = mergeCastAndSetsDirection(first, revision, { sections }).direction;
    expect(revised.protagonist.stillness).toBe('weight on one hip');
    expect(revised.protagonist.movement).toBeUndefined();
    expect(revised.cast[0].stillness).toBe('hands folded');
    expect(revised.cast[0].movement).toBeUndefined();
    const prompt = buildCastAndSetsPrompt(project);
    expect(prompt).toContain('foreground, midground and background');
    expect(prompt).toContain('physical in-world source');
    expect(prompt).toContain('softbox');
    expect(prompt).toContain('story-appropriate in-world fixtures');
    expect(prompt).toContain('Preserve atmosphere explicitly requested by the director');
    expect(prompt).toContain('"stillness"');
    expect(prompt).toContain('"movement"');
    const procedural = buildCastAndSetsPrompt({ ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } });
    expect(procedural).toContain('"stillness"');
    expect(procedural).toContain('"cast"');
    const proceduralDirection = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...PROCEDURAL_ANSWER,
      cast: [{ name: 'Companion', description: 'a paper bird', stillness: 'wings folded', movement: 'glides' }],
    })), { sections, medium: 'procedural' }).direction;
    expect(proceduralDirection.cast[0].stillness).toBe('wings folded');
    expect(proceduralDirection.cast[0].movement).toBe('glides');
  });

  it('builds a prompt that reads the song and keeps the mood board to look only', () => {
    const prompt = buildCastAndSetsPrompt(project, { moodImages: [{ caption: 'a kitchen', analysis: 'steam and brass' }], board: { style: { prompt: 'green flash' } } });
    expect(prompt).toContain('[Verse 1]\nline one\n[Whispered]\nline two');
    expect(prompt).toContain('Interpret the song');
    expect(prompt).toMatch(/LOOK, LIGHTING, COLOR and TEXTURE only/);
    expect(prompt).toContain('0. a kitchen — steam and brass');
    expect(prompt).toContain('The image generator never sees the mood board');
    expect(prompt).toContain('People and wardrobe sheets show empty, relaxed hands');
    expect(prompt).toContain('Put carried or held objects in props, never in these descriptions');
    expect(prompt).toContain('avoid unexplained contradictions');
    expect(prompt).not.toContain('moodRefs');
    expect(prompt).toContain('Director guidance: keep it night-lit');
    expect(prompt).toContain('1. Chorus 0:20–1:00');
    expect(prompt).not.toContain('This is a REVISION');
  });

  it('includes the mood board reference kit rule sheet and tokens only in Cast & Sets prompts', () => {
    const prompt = buildCastAndSetsPrompt(project, {
      board: {
        style: { prompt: 'green flash' },
        taste: {
          feels: 'Amber phosphor CRT.',
          rules: ['Use 2px borders.', 'Keep 80% dark ground.', 'Use 12px mono.'],
          avoid: ['drop shadows'],
          signature: 'Recessed bezel.',
          tokens: { ground: '#101210', surface: '#1a1e1a', ink: '#f4c668', inkSoft: '#9c7f44', line: '#2f382f', accent: '#ff9d2e', font: 'ui-monospace, monospace', radius: '2px' },
          demoHtml: '<html><head><style>:root{}</style><style>.taste-root .shell{color:red;}</style></head><body><section class="application taste-root"><div class="shell">READY</div></section></body></html>',
        },
      },
    });
    expect(prompt).toContain('Board reference kit:');
    expect(prompt).toContain('Feels: Amber phosphor CRT.');
    expect(prompt).toContain('ground #101210');
    expect(prompt).not.toContain('.taste-root .shell');
    expect(prompt).not.toContain('<div class="shell">');
  });

  it('keeps explicitly requested unusual set details ahead of general plausibility', () => {
    const story = 'A car is parked at a boarded-up abandoned house.';
    const prompt = buildCastAndSetsPrompt({ ...project, concept: { ...project.concept, prompt: story } });
    expect(prompt).toContain(`Concept: ${story}`);
    expect(prompt).toContain("preserve the director's requested story details, including deliberate unusual or stylized arrangements");
    expect(prompt).not.toContain('a car belongs at a lived-in house');
  });

  it('designs from the song\'s Suno style, falling back to the track, and keeps it apart from the visual style', () => {
    const songStyle = '1980s synth-pop, gated snare, \u2011cutesy, -musical theater';
    const prompt = buildCastAndSetsPrompt({ ...project, concept: { ...project.concept, songStyle } });
    expect(prompt).toContain('SONG STYLE');
    expect(prompt).toContain('Sound: 1980s synth-pop, gated snare');
    expect(prompt).toContain('The song deliberately avoids: cutesy, musical theater.');
    expect(prompt).toContain("Director's visual style: raw flash");
    // A project made before songStyle existed still reads its track's prompt.
    expect(buildCastAndSetsPrompt(project, { track: { prompt: 'dark wave' } })).toContain('Sound: dark wave');
    expect(buildCastAndSetsPrompt(project)).not.toContain('SONG STYLE');
  });

  it('fixes the protagonist to a loaded character style, stating it once with its wardrobe', () => {
    const characterStyle = 'Claudia slopcore: Claudia.\nWardrobe options: Look 00: a white shirt\nNever: a second streak';
    const prompt = buildCastAndSetsPrompt({ ...project, concept: { ...project.concept, characterStyle } });
    expect(prompt).toContain('CHARACTER STYLE (fixed)');
    expect(prompt.split('Never: a second streak')).toHaveLength(2);
    expect(prompt).toContain('Wardrobe options: Look 00');
    expect(buildCastAndSetsPrompt(project)).not.toContain('CHARACTER STYLE');
  });

  it('parses a fenced answer after an echoed schema, normalizing ids, the song map and tests', () => {
    const echoed = buildCastAndSetsPrompt(project).split('no other text:\n')[1];
    const parsed = parseCastAndSetsResponse(`${echoed}\n\nSure:\n\`\`\`json\n${JSON.stringify(ANSWER)}\n\`\`\``);
    expect(parsed.logline).toBe('She escapes.');
    const { direction, missing } = mergeCastAndSetsDirection(null, parsed, { sections });
    expect(missing).toEqual([]);
    expect(direction.sets.map((s) => s.id)).toEqual(['lab-room', 'harbor', 'roof']);
    expect(direction.sets[0].sections).toEqual(['Intro']);
    // Labels and indices both resolve; an unknown section is dropped.
    expect(direction.songMap).toEqual([{ section: 0, setId: 'harbor' }, { section: 1, setId: 'roof' }]);
    expect(direction.tests).toEqual([{ setId: 'lab-room', look: 'Lab', action: 'climbing', caption: '' }]);
    expect(direction.overlayConcept).toEqual({ summary: 'A falling meter.', elements: [] });
    // Mood board images are never image references, so a stray pick is dropped.
    expect(direction).not.toHaveProperty('moodRefs');
  });

  it('preserves verbatim optional rendering media across parsing, partial revisions and direct edits', () => {
    const medium = '  scratchboard / silverpoint\nwith crosshatching  ';
    const legacy = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections }).direction;
    expect(legacy).not.toHaveProperty('renderingMedium');
    expect(applyCastAndSetsDirectionEdits(legacy, { renderingMedium: '' }, { sections }).changed).toContain('rendering medium');
    const form = { id: 'age-7', age: '7', description: 'small', renderingMedium: '  cyanotype  ' };
    const parsed = parseCastAndSetsResponse(JSON.stringify({ renderingMedium: medium, protagonist: { forms: [form] } }));
    const first = mergeCastAndSetsDirection(legacy, parsed, { sections }).direction;
    expect(first.renderingMedium).toBe(medium);
    expect(first.protagonist.forms[0].renderingMedium).toBe(form.renderingMedium);
    const revised = mergeCastAndSetsDirection(first, parseCastAndSetsResponse(JSON.stringify({
      renderingMedium: null, protagonist: { forms: [{ id: 'age-7', age: '7', description: 'smiling' }] },
    })), { sections }).direction;
    expect(revised.renderingMedium).toBe(medium);
    expect(revised.protagonist.forms[0].renderingMedium).toBe(form.renderingMedium);
    const edited = applyCastAndSetsDirectionEdits(revised, { renderingMedium: 'scratchboard',
      protagonist: { forms: [{ ...form, renderingMedium: '' }] } }, { sections });
    expect(edited.direction.renderingMedium).toBe('scratchboard');
    expect(edited.direction.protagonist.forms[0].renderingMedium).toBe('');
    expect(edited.changed).toEqual(expect.arrayContaining(['rendering medium', 'forms']));
    expect(applyCastAndSetsDirectionEdits(edited.direction, { renderingMedium: '' }, { sections }).direction.renderingMedium).toBe('');
    expect(buildCastAndSetsPrompt(project)).toContain('"renderingMedium"');
    expect(buildCastAndSetsPrompt(project, { previous: first })).toContain('preserve existing renderingMedium values');
  });

  it('quotes what the MIDI transcription shows in each song section when the project has one', async () => {
    const { buildMidiDigest } = await import('../../../lib/musicVideo/musicVideoMidiDigest.js');
    const notes = [0, 1, 2, 3, 4, 5].map((i) => ({ track: 0, midi: 60 + i, startSec: 22 + i * 4, durationSec: 1, velocity: 0.5 }));
    const midi = buildMidiDigest({ notes, tracks: [{ index: 0, name: 'Choir', program: 52, drums: false }] });
    const prompt = buildCastAndSetsPrompt(project, { midi });
    expect(prompt).toContain('Audio-to-MIDI transcription of the song');
    expect(prompt).toContain('Song sections (index. label start–end — what the transcription shows)');
    expect(prompt).toMatch(/0\. Intro 0:00–0:20 — transcription: no notes/);
    expect(prompt).toMatch(/1\. Chorus 0:20–1:00 — transcription: .*playing: choir/);
    expect(buildCastAndSetsPrompt(project)).not.toContain('transcription');
  });

  it('gives a new direction the standard people sheet and leaves an older one on five views until switched', () => {
    const fresh = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections }).direction;
    expect(fresh.sheetLayout).toBe('standard');
    const { sheetLayout: _dropped, ...older } = fresh;
    const revised = mergeCastAndSetsDirection(older, parseCastAndSetsResponse(JSON.stringify({ logline: 'a revised night' })), { sections }).direction;
    expect(revised).not.toHaveProperty('sheetLayout');
    // The provider never picks the layout: only the director's edit does.
    expect(mergeCastAndSetsDirection(older, parseCastAndSetsResponse(JSON.stringify({ sheetLayout: 'standard' })), { sections }).direction).not.toHaveProperty('sheetLayout');
    const switched = applyCastAndSetsDirectionEdits(older, { sheetLayout: 'standard' }, { sections });
    expect(switched.direction.sheetLayout).toBe('standard');
    expect(switched.changed).toContain('character sheet layout');
  });

  it('refuses a first pass missing the protagonist or enough sets', () => {
    const parsed = parseCastAndSetsResponse(JSON.stringify({ logline: 'x', sets: [{ name: 'A', description: 'a' }] }));
    expect(mergeCastAndSetsDirection(null, parsed, { sections }).missing).toEqual(['protagonist', 'looks', 'sets']);
    expect(parseCastAndSetsResponse('no json here')).toBeNull();
  });

  it('keeps a protagonist whose prose fields came back as structure, flattening them to text', () => {
    const parsed = parseCastAndSetsResponse(JSON.stringify({
      logline: 'x',
      protagonist: { name: 'The Vector', description: 'a paper airplane', palette: { primary: '#FFFFFF', accent: '#00F0FF' }, materials: ['paper', 'glow'] },
      world: { lighting: { key: 'neon', fill: 0 } },
    }));
    expect(parsed.protagonist).toMatchObject({ name: 'The Vector', palette: 'primary: #FFFFFF, accent: #00F0FF', materials: 'paper, glow' });
    expect(parsed.world.lighting).toBe('key: neon, fill: 0');
    expect(mergeCastAndSetsDirection(null, parsed, { sections, medium: 'procedural' }).missing).not.toContain('protagonist');
  });

  it('keeps a protagonist with null, boolean or single-string answers in its fields', () => {
    const parsed = parseCastAndSetsResponse(JSON.stringify({
      logline: 'x',
      protagonist: { name: 'A', description: 'b', gesture: null, signature: true, palette: { primary: '#fff', accent: null },
        rules: 'Never lands', expressions: null },
      world: { camera: null },
    }));
    expect(parsed.protagonist).toMatchObject({ name: 'A', signature: 'true', palette: 'primary: #fff', rules: ['Never lands'] });
    expect(parsed.protagonist).not.toHaveProperty('gesture');
    expect(parsed.protagonist).not.toHaveProperty('expressions');
    expect(parsed.world).not.toHaveProperty('camera');
    expect(mergeCastAndSetsDirection(null, parsed, { sections, medium: 'procedural' }).missing).not.toContain('protagonist');
  });

  it('treats a null field in a revision as no change, and an empty one as a clear', () => {
    const { direction: previous } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER,
      protagonist: { ...ANSWER.protagonist, gesture: 'wave', rules: ['r1'] }, world: { camera: 'slow dolly' } })), { sections, medium: 'procedural' });
    const revision = parseCastAndSetsResponse(JSON.stringify({ protagonist: { hair: 'red', gesture: null, rules: null }, world: { camera: null, layout: '' } }));
    const { direction } = mergeCastAndSetsDirection(previous, revision, { sections, medium: 'procedural' });
    expect(direction.protagonist).toMatchObject({ hair: 'red', gesture: 'wave', rules: ['r1'] });
    expect(direction.world).toMatchObject({ camera: 'slow dolly', layout: '' });
  });

  it('on a revision keeps absent keys, applies present ones, and treats an empty value as a clear', () => {
    const { direction: previous } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER, questions: ['Is she right?'], interpretation: 'agents' })), { sections });
    const revision = parseCastAndSetsResponse(JSON.stringify({
      protagonist: { hair: 'silver crop' },
      questions: [],
      interpretation: '',
      // A malformed field counts as absent rather than failing the answer.
      looks: 'not a list',
    }));
    expect(revision).not.toHaveProperty('looks');
    const { direction, missing } = mergeCastAndSetsDirection(previous, revision, { sections });
    expect(missing).toEqual([]);
    expect(direction.protagonist).toMatchObject({ name: 'Nova', hair: 'silver crop', face: 'weathered', rules: ['No hats'] });
    expect(direction.looks).toEqual(previous.looks);
    expect(direction.sets).toEqual(previous.sets);
    expect(direction.logline).toBe('She escapes.');
    expect(direction.questions).toEqual([]);
    expect(direction.interpretation).toBe('');
  });
});

const PROCEDURAL_ANSWER = {
  logline: 'A paper boat crosses a neon city.',
  protagonist: {
    name: 'Boat', description: 'a folded paper boat', construction: 'three triangles hinged at the keel', shapeLanguage: 'sharp, folded',
    materials: 'flat fills with a soft glow', palette: '#f5f0e6, #ff5a1f', expressions: ['proud: bow lifts', 'tired: bow droops'], movement: 'eases in, bobs on every beat',
  },
  world: { layout: 'a river through stacked streets', depth: 'three parallax planes', camera: 'slow dolly with a beat-synced push', transitions: 'wipe through reflections' },
  sets: [
    { name: 'River', description: 'a neon river', lighting: 'magenta', imageRole: 'Background' },
    { name: 'Bridge', description: 'an iron span', lighting: 'cyan', imageRole: 'decoration' },
    { name: 'Quay', description: 'wet stone', lighting: 'amber', imageRole: 'photo-booth' },
  ],
  looks: [],
};

describe('Cast & Sets procedural medium', () => {
  const procedural = { ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } };
  it('resolves the medium from the production policy and the brief tools together', () => {
    expect(castAndSetsMedium(procedural)).toBe('procedural');
    // Code-first with a generated-footage allowance needs a character sheet for that footage.
    expect(castAndSetsMedium({ ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 20 } })).toBe('photographic');
    expect(castAndSetsMedium({ ...project, mediaMode: 'code-images', productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 20 } })).toBe('procedural');
    expect(castAndSetsMedium({ automation: { tools: ['image:codex', 'code:render'] } })).toBe('procedural');
    // A video tool, an image-only brief and an untouched project stay photographic.
    expect(castAndSetsMedium({ automation: { tools: ['image:codex', 'code:render', 'video:local'] } })).toBe('photographic');
    expect(castAndSetsMedium({ automation: { tools: ['image:codex'] } })).toBe('photographic');
    expect(castAndSetsMedium(project)).toBe('photographic');
    expect(castAndSetsAllowsImages({ automation: { tools: ['code:render'] } })).toBe(false);
    expect(castAndSetsAllowsImages({ automation: { tools: ['image:codex', 'code:render'] } })).toBe(true);
    expect(castAndSetsAllowsImages(project)).toBe(true);
  });

  it('directs a project that can never dispatch footage in code, even when its policy still allows some', () => {
    // Code-first with a non-zero allowance but no video tool: the planner draws every shot in code, so the cast is code too.
    expect(castAndSetsMedium({ ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 20 }, automation: { tools: ['image:codex'] } })).toBe('procedural');
    expect(castAndSetsMedium({ ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 20 }, automation: { tools: ['image:codex', 'video:local'] } })).toBe('photographic');
    // A media mode that rules video out with code tools selected: no footage to hold identity for.
    expect(castAndSetsMedium({ mediaMode: 'code-images', automation: { tools: ['code:render', 'image:codex', 'video:local'] } })).toBe('procedural');
    expect(castAndSetsMedium({ mediaMode: 'code-images', automation: { tools: ['image:codex'] } })).toBe('photographic');
  });

  it('asks for construction, world and image roles instead of a photographic cast', () => {
    const prompt = buildCastAndSetsPrompt(procedural);
    expect(prompt).toContain('PROCEDURAL music video');
    expect(prompt).toContain('"construction"');
    expect(prompt).toContain('"imageRole"');
    expect(prompt).toContain('"cutout"');
    expect(prompt).not.toMatch(/"face"|"hair"|"tests"/);
    expect(buildCastAndSetsPrompt(project)).toContain('"face"');
    // A revision keeps the medium the saved direction was made in, whatever the project says now.
    // ...and a saved photographic direction (no medium) stays photographic under a code-first project.
    expect(buildCastAndSetsPrompt(procedural, { previous: { protagonist: { name: 'Nova' } }, notes: [{ text: 'x' }] })).toContain('"face"');
    expect(buildCastAndSetsPrompt(project, { previous: { medium: 'procedural' }, notes: [{ text: 'bigger sail' }] })).toContain('PROCEDURAL');
  });

  it('merges procedural fields, defaults an unknown image role, and does not require looks', () => {
    const parsed = parseCastAndSetsResponse(JSON.stringify(PROCEDURAL_ANSWER));
    const { direction, missing } = mergeCastAndSetsDirection(null, parsed, { sections, medium: 'procedural' });
    expect(missing).toEqual([]);
    expect(direction).toMatchObject({ medium: 'procedural', looks: [], tests: [] });
    expect(direction.protagonist).toMatchObject({ construction: 'three triangles hinged at the keel', expressions: ['proud: bow lifts', 'tired: bow droops'] });
    expect(direction.world.camera).toBe('slow dolly with a beat-synced push');
    expect(direction.sets.map((s) => s.imageRole)).toEqual(['background', 'decoration', 'background']);

    // Revision: absent keys keep the saved values, a present empty value clears.
    const revision = parseCastAndSetsResponse(JSON.stringify({ protagonist: { movement: '' }, world: { depth: 'two planes' } }));
    const revised = mergeCastAndSetsDirection(direction, revision, { sections }).direction;
    expect(revised.medium).toBe('procedural');
    expect(revised.protagonist).toMatchObject({ movement: '', construction: 'three triangles hinged at the keel' });
    expect(revised.world).toMatchObject({ depth: 'two planes', layout: 'a river through stacked streets' });
    expect(revised.sets).toEqual(direction.sets);
  });

  it('leaves a photographic direction exactly as it was', () => {
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections });
    expect(direction).not.toHaveProperty('medium');
    expect(direction).not.toHaveProperty('world');
    expect(direction.protagonist).not.toHaveProperty('construction');
    expect(direction.sets[0]).not.toHaveProperty('imageRole');
  });
});

describe('Cast & Sets reusable definitions', () => {
  const DEFINITIONS = { characters: [{
    name: 'Boat', palette: [{ name: 'cream', hex: '#f5f0e6' }],
    parts: [{ id: 'hull', shape: 'rect', x: 40, y: 100, width: 120, height: 40, fill: 'cream' }],
    expressions: [{ name: 'proud', overrides: { hull: { rotate: -4 } } }],
  }] };
  const direct = (extra) => mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...PROCEDURAL_ANSWER, ...extra })), { sections, medium: 'procedural' }).direction;

  it('asks for definitions and keeps them through a revision (absent keeps, empty clears, unusable keeps)', () => {
    expect(buildCastAndSetsPrompt({ ...project, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } })).toContain('"definitions"');
    const direction = direct({ definitions: DEFINITIONS });
    expect(direction.definitions.characters[0]).toMatchObject({ id: 'boat', renderer: 'svg' });

    const revise = (answer) => mergeCastAndSetsDirection(direction, parseCastAndSetsResponse(JSON.stringify(answer)), { sections }).direction;
    expect(revise({ protagonist: { movement: 'slower' } }).definitions).toEqual(direction.definitions);
    expect(revise({ definitions: { characters: [{ name: 'Broken', parts: [{ shape: 'path', d: '<bad>' }] }] } }).definitions).toEqual(direction.definitions);
    expect(revise({ definitions: { characters: [] } }).definitions).toEqual({ characters: [] });
  });

  it('gives a photographic direction no definitions', () => {
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER, definitions: DEFINITIONS })), { sections });
    expect(direction).not.toHaveProperty('definitions');
  });
});

describe('Cast & Sets direct edits', () => {
  const saved = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(PROCEDURAL_ANSWER)), { sections, medium: 'procedural' }).direction;
  const direction = { ...saved, look: 'flat fills' };

  it('keeps distinct original looks that differ only in case during a combined edit', () => {
    const base = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections }).direction;
    const previous = { ...base, looks: [{ name: 'Summer', description: 'coat' }, { name: 'SUMMER', description: 'hat' }],
      tests: [{ setId: 'lab-room', look: 'Summer', action: 'walk', caption: '' }, { setId: 'harbor', look: 'SUMMER', action: 'wait', caption: '' }] };
    const looks = [{ originalName: 'Summer', name: 'Rain', description: 'coat' }, { originalName: 'SUMMER', name: 'Sun', description: 'hat' }];
    const edited = applyCastAndSetsDirectionEdits(previous, { looks, tests: [{ index: 1, look: 'Summer' }, { index: 2, look: 'SUMMER' }] }, { sections });
    expect(edited.direction.tests.map((test) => test.look)).toEqual(['Rain', 'Sun']);
    expect(() => applyCastAndSetsDirectionEdits(previous, { looks, tests: [{ index: 1, look: 'summer' }] }, { sections }))
      .toThrow(/ambiguous/i);
    const oneRenamed = [looks[0], { originalName: 'SUMMER', name: 'SUMMER', description: 'hat' }];
    expect(() => applyCastAndSetsDirectionEdits(previous, { looks: oneRenamed, tests: [{ index: 1, look: 'Summer' }] }, { sections }))
      .toThrow(/ambiguous/i);
    const removed = applyCastAndSetsDirectionEdits(previous, { looks: oneRenamed,
      tests: [{ index: 1, look: 'Summer', remove: true }] }, { sections });
    expect(removed.direction.tests.map((test) => test.look)).toEqual(['SUMMER']);
    const retained = applyCastAndSetsDirectionEdits(previous, { looks: oneRenamed,
      tests: [{ index: 1, look: 'SUMMER' }, { index: 2, look: 'SUMMER' }] }, { sections });
    expect(retained.direction.tests.map((test) => test.look)).toEqual(['SUMMER', 'SUMMER']);
  });

  it('replaces present fields, keeps absent ones, clears on empty, and reports what changed', () => {
    const edited = applyCastAndSetsDirectionEdits(direction, {
      protagonist: { palette: '#112233, #445566', movement: '', expressions: ['calm: bow level'] },
      world: { camera: 'locked off' },
      sets: [{ id: direction.sets[0].id, imageRole: 'texture' }],
    }, { sections });
    expect(edited.direction.protagonist).toMatchObject({ palette: '#112233, #445566', movement: '', expressions: ['calm: bow level'], construction: direction.protagonist.construction });
    expect(edited.direction.world).toMatchObject({ camera: 'locked off', layout: direction.world.layout });
    expect(edited.direction.sets[0].imageRole).toBe('texture');
    expect(edited.direction.sets.slice(1)).toEqual(direction.sets.slice(1));
    // The photographic look and song map are not touched by an edit.
    expect(edited.direction).toMatchObject({ look: 'flat fills', songMap: direction.songMap });
    expect(edited.changed).toEqual(['palette', 'movement', 'expressions', 'world camera', `${direction.sets[0].name} image role`]);
    // Re-saving the same values is no change at all.
    expect(applyCastAndSetsDirectionEdits(direction, { world: { camera: direction.world.camera } }, { sections }).changed).toEqual([]);
  });

  it('refuses an unknown set and an edit that empties the protagonist', () => {
    expect(() => applyCastAndSetsDirectionEdits(direction, { sets: [{ id: 'nowhere', imageRole: 'cutout' }] })).toThrow(/Unknown set/);
    const bare = { ...direction, protagonist: { ...direction.protagonist, description: '' } };
    expect(() => applyCastAndSetsDirectionEdits(bare, { protagonist: { construction: '' } })).toThrow(/protagonist/);
  });
});

describe('fixed supporting cast in the merge (#14069)', () => {
  const sections = [{ index: 0, label: 'Intro', startSec: 0, endSec: 10 }];
  const answer = (cast, forms = []) => ({
    logline: 'A vigil.', protagonist: { name: 'Keeper', face: 'weathered', forms },
    looks: [{ name: 'Watch', description: 'oilskin' }],
    sets: ['a', 'b', 'c'].map((id) => ({ id, name: `Set ${id}`, description: 'an empty quay' })),
    cast,
  });
  const person = (name) => ({ name, description: 'as written' });

  it('never casts an age-form subject as supporting cast, and adds a same-named pair of omitted subjects once', () => {
    const fixedCast = [
      { id: 'mvc-young', name: 'Young Keeper', description: 'the keeper at seven' },
      { id: 'mvc-a', name: 'Twin', description: 'first record' },
      { id: 'mvc-b', name: 'twin', description: 'second record' },
    ];
    const forms = [{ id: 'age-7', label: 'Age 7', description: 'small', subjectId: 'mvc-young' }];
    const { direction } = mergeCastAndSetsDirection(null, answer([person('Young Keeper'), person('Helper')], forms), { sections, fixedCast });
    expect(direction.cast.map((c) => c.name)).toEqual(['Helper', 'Twin']);
    expect(direction.protagonist.forms[0].subjectId).toBe('mvc-young');
  });

  it('keeps every linked character and fills only the room left under the one total with invented ones', () => {
    const invented = Array.from({ length: 30 }, (_, i) => person(`Extra ${i + 1}`));
    const fewLinked = [{ id: 'mvc-a', name: 'Ringmaster', description: 'from the catalog' }];
    const few = mergeCastAndSetsDirection(null, answer(invented), { sections, fixedCast: fewLinked }).direction.cast;
    expect(few).toHaveLength(CAST_SETS_LIMITS.cast);
    expect(few.filter((c) => c.name.startsWith('Extra'))).toHaveLength(CAST_SETS_LIMITS.cast - 1);
    expect(few.at(-1).name).toBe('Ringmaster');
    const full = Array.from({ length: CAST_SETS_LIMITS.cast }, (_, i) => ({ id: `mvc-${i}`, name: `Linked ${i + 1}`, description: 'from the catalog' }));
    const crowded = mergeCastAndSetsDirection(null, answer(invented), { sections, fixedCast: full }).direction.cast;
    expect(crowded.map((c) => c.name)).toEqual(full.map((f) => f.name));
  });
});

describe('Cast & Sets props', () => {
  const PROPS = [
    { name: "Ada's camera", owner: 'Ada', description: 'matte black plastic 35mm snapshot camera on a wrist strap' },
    { id: 'Bike!', name: "Ben's ten-speed", owner: 'Ben', description: 'faded maroon ten-speed with drop bars' },
    { name: 'placeholder only' },
  ];

  it('asks for every recurring object and keeps the described props', () => {
    expect(buildCastAndSetsPrompt(project)).toMatch(/props: EVERY object a character carries, holds, uses or rides/);
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER, props: PROPS })), { sections });
    expect(direction.props).toEqual([
      { id: 'ada-s-camera', name: "Ada's camera", owner: 'Ada', description: 'matte black plastic 35mm snapshot camera on a wrist strap' },
      { id: 'bike', name: "Ben's ten-speed", owner: 'Ben', description: 'faded maroon ten-speed with drop bars' },
    ]);
  });

  it('adds a catalog object the director linked when the answer left it out, and lists it in the prompt', () => {
    const linked = { ...project, concept: { ...project.concept, subjects: [{ id: 'obj-1', kind: 'object', name: 'VHS-C camcorder', description: 'charcoal camcorder, red REC light', ingredientId: 'cat-obj-1' }] } };
    expect(buildCastAndSetsPrompt(linked)).toContain('FIXED PROPS (catalog objects the director chose');
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER, props: PROPS.slice(0, 1) })),
      { sections, fixedProps: [{ id: 'obj-1', name: 'VHS-C camcorder', description: 'charcoal camcorder, red REC light' }] });
    expect(direction.props.map((item) => item.name)).toEqual(['VHS-C camcorder', "Ada's camera"]);
  });

  it('keeps a direction saved before props existed in its old shape, and lets the director replace the list', () => {
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections });
    expect(direction).not.toHaveProperty('props');
    const edited = applyCastAndSetsDirectionEdits(direction, { props: [{ name: 'Snapshot camera', description: 'black 35mm compact' }] }, { sections });
    expect(edited.direction.props).toEqual([{ id: 'snapshot-camera', name: 'Snapshot camera', owner: '', description: 'black 35mm compact' }]);
    expect(edited.changed).toContain('props');
  });

  it('keeps a named fixed object even when it has no catalog description', () => {
    const { direction } = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({ ...ANSWER, props: [] })),
      { sections, fixedProps: [{ id: 'obj-1', name: 'Lantern', description: '' }] });
    expect(direction.props).toEqual([{ id: 'lantern', name: 'Lantern', owner: '', description: 'Lantern' }]);
  });
});

describe('Cast & Sets protagonist kind', () => {
  it('parses, preserves and lets the director edit optional protagonist.kind without altering legacy directions', () => {
    expect(buildCastAndSetsPrompt(project)).toContain('"kind": "<human | vehicle | robot | creature | object>"');
    const legacy = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify(ANSWER)), { sections }).direction;
    expect(legacy.protagonist).not.toHaveProperty('kind');
    const vehicle = mergeCastAndSetsDirection(null, parseCastAndSetsResponse(JSON.stringify({
      ...ANSWER,
      protagonist: { ...ANSWER.protagonist, kind: 'vehicle' },
    })), { sections }).direction;
    expect(vehicle.protagonist.kind).toBe('vehicle');
    const edited = applyCastAndSetsDirectionEdits(vehicle, { protagonist: { kind: 'robot' } }, { sections });
    expect(edited.direction.protagonist.kind).toBe('robot');
    expect(edited.changed).toContain('kind');
  });
});
