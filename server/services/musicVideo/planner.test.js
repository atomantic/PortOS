import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../promptRunner.js', () => ({
  resolveProviderAndModel: vi.fn(),
  runPromptThroughProvider: vi.fn(),
}));

vi.mock('./projects/projects.js', () => ({
  getProject: vi.fn(),
  addProjectScenes: vi.fn(),
  mutateProjectRecord: vi.fn(),
}));

vi.mock('../digitalTwin/digital-twin-meta.js', () => ({
  loadMeta: vi.fn(async () => ({ documents: [], settings: {} })),
}));

import { resolveProviderAndModel, runPromptThroughProvider } from '../promptRunner.js';
import { loadMeta } from '../digitalTwin/digital-twin-meta.js';
import { getProject, addProjectScenes, mutateProjectRecord } from './projects/projects.js';
import {
  validSections,
  buildScenePlanPrompt,
  planProject,
  proposeShotRevisions,
} from './planner.js';
import { planShots } from './shots/shotPlan.js';
import { FRAME_PROMPT_WRITING, CLIP_PROMPT_WRITING } from '../../lib/musicVideo/musicVideoShotPrompt.js';

const SECTIONS = [
  { label: 'Intro', startSec: 0, endSec: 10, energy: 0.2 },
  { label: 'Drop', startSec: 10, endSec: 18, energy: 0.95 },
  { label: 'Outro', startSec: 18, endSec: 30, energy: 0.4 },
];

// 120 BPM: a beat every 0.5s, a 4/4 downbeat every 2s. Both SECTIONS
// boundaries (10s, 18s) already sit on a downbeat, so the fixture plans
// unchanged spans that legitimately earn `beatAligned`.
const BEATS = Array.from({ length: 81 }, (_, i) => Number((i * 0.5).toFixed(3)));
const DOWNBEATS = BEATS.filter((_, i) => i % 4 === 0);

function makeProject(overrides = {}) {
  return {
    id: 'mv-1',
    name: 'Neon Nights',
    concept: { prompt: 'cyberpunk chase', style: 'neon, rain-slicked streets' },
    audioAnalysis: { bpm: 120, beats: BEATS, downbeats: DOWNBEATS, sections: SECTIONS, durationSec: 30 },
    scenes: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('validSections', () => {
  it('keeps only sections with a positive forward span within the scene-schema bounds', () => {
    const result = validSections([
      { label: 'A', startSec: 0, endSec: 5 },
      { label: 'bad-order', startSec: 5, endSec: 5 },
      { label: 'bad-reverse', startSec: 8, endSec: 3 },
      { label: 'missing-times' },
      { label: 'negative-start', startSec: -1, endSec: 5 },
      { label: 'over-max', startSec: 0, endSec: 36001 },
      null,
    ]);
    expect(result).toEqual([{ label: 'A', startSec: 0, endSec: 5 }]);
  });

  it('returns [] for a non-array input', () => {
    expect(validSections(null)).toEqual([]);
    expect(validSections(undefined)).toEqual([]);
  });
});

// Contiguous, gap-free tiling of [from, to] — the "complete timeline coverage"
// half of the plan contract.
function expectTiles(shots, from, to) {
  expect(shots[0].startSec).toBe(from);
  expect(shots.at(-1).endSec).toBe(to);
  for (let i = 1; i < shots.length; i++) expect(shots[i].startSec).toBe(shots[i - 1].endSec);
}

describe('planShots', () => {
  const GRID = { beats: BEATS, downbeats: DOWNBEATS };
  const VERSE = [{ label: 'Verse', startSec: 0, endSec: 24, energy: 0.5 }];

  it('splits a verse longer than the clip capacity into bounded, beat-cut shots covering it exactly', () => {
    const { shots, pacing } = planShots(VERSE, { ...GRID, clipCapacitySec: 5, pacing: { maxShotSec: 5 } });
    expect(pacing).toEqual({ minShotSec: 2, maxShotSec: 5, hookSec: 3 });
    expect(shots.length).toBeGreaterThanOrEqual(5);
    expectTiles(shots, 0, 24);
    for (const shot of shots) {
      const len = shot.endSec - shot.startSec;
      expect(len).toBeLessThanOrEqual(5);
      expect(len).toBeGreaterThanOrEqual(2);
      expect(shot.beatAligned).toBe(true);
      expect(DOWNBEATS.concat(BEATS)).toContain(shot.startSec);
    }
    // The opening hook is capped separately from the section pacing.
    expect(shots[0].hook).toBe(true);
    expect(shots[0].endSec - shots[0].startSec).toBeLessThanOrEqual(3);
    expect(shots.slice(1).every((s) => !s.hook)).toBe(true);
    // Section identity survives the split.
    expect(shots.every((s) => s.sectionIndex === 0 && s.sectionLabel === 'Verse' && s.shotCount === shots.length)).toBe(true);
    expect(shots.map((s) => s.shotIndex)).toEqual(shots.map((_, i) => i));
    // Deterministic: the same inputs plan the same shots.
    expect(planShots(VERSE, { ...GRID, clipCapacitySec: 5, pacing: { maxShotSec: 5 } }).shots).toEqual(shots);
  });

  it('cuts about once a bar by default, even when one clip could hold a longer shot', () => {
    const { shots, pacing } = planShots(VERSE, { ...GRID, clipCapacitySec: 10 });
    expect(pacing).toEqual({ minShotSec: 1.5, maxShotSec: 3, hookSec: 3 });
    expectTiles(shots, 0, 24);
    expect(shots.every((s) => s.endSec - s.startSec <= 3)).toBe(true);
    expect(shots.length).toBeGreaterThanOrEqual(8);
  });

  it('uses a Grok clip capacity and a project pacing ceiling when given', () => {
    const grok = planShots(VERSE, { ...GRID, clipCapacitySec: 10, pacing: { maxShotSec: 10 } }).shots;
    expect(grok.every((s) => s.endSec - s.startSec <= 10)).toBe(true);
    expect(grok.length).toBeLessThan(planShots(VERSE, { ...GRID, clipCapacitySec: 5, pacing: { maxShotSec: 5 } }).shots.length);
    const paced = planShots(VERSE, { ...GRID, clipCapacitySec: 10, pacing: { maxShotSec: 4 } }).shots;
    expect(paced.every((s) => s.endSec - s.startSec <= 4)).toBe(true);
    expectTiles(paced, 0, 24);
    // A ceiling above the clip capacity cannot plan shots no clip can cover.
    const over = planShots(VERSE, { ...GRID, clipCapacitySec: 5, pacing: { maxShotSec: 12 } });
    expect(over.pacing.maxShotSec).toBe(5);
    expect(over.shots.every((s) => s.endSec - s.startSec <= 5)).toBe(true);
  });

  it('holds the pacing floor at half the ceiling so any span can still be tiled', () => {
    const { shots, pacing } = planShots([{ label: 'Long', startSec: 0, endSec: 25 }], {
      ...GRID, clipCapacitySec: 10, pacing: { minShotSec: 8, maxShotSec: 10 },
    });
    expect(pacing.minShotSec).toBe(5);
    expectTiles(shots, 0, 25);
    expect(shots.every((s) => s.endSec - s.startSec >= 5 && s.endSec - s.startSec <= 10)).toBe(true);
  });

  it('cuts on timed lyric lines (snapped to the beat) and attaches the lines each shot spans', () => {
    const lyricCues = [
      { text: 'line one', startSec: 4.1, endSec: 7.8 },
      { text: 'line two', startSec: 9.9, endSec: 13.5 },
      { text: 'line three', startSec: 14.05, endSec: 17 },
      { text: 'untimed line', startSec: null, endSec: null },
    ];
    const sections = [
      { label: 'Verse', startSec: 0, endSec: 20, energy: 0.5 },
      { label: 'Solo', startSec: 20, endSec: 30, energy: 0.8 },
    ];
    const { shots } = planShots(sections, { ...GRID, lyricCues, clipCapacitySec: 5 });
    expectTiles(shots, 0, 30);
    const cuts = shots.map((s) => s.startSec);
    // 4.1 / 9.9 / 14.05 are sung slightly off the beat; the cuts land on it.
    expect(cuts).toEqual(expect.arrayContaining([4, 10, 14]));
    const at = (t) => shots.find((s) => s.startSec === t);
    expect(at(4).lyricText).toBe('line one');
    expect(at(10).lyricText).toBe('line two');
    expect(at(14).lyricText).toBe('line three');
    // An untimed line is never placed, and the instrumental section invents nothing.
    expect(shots.some((s) => s.lyricText?.includes('untimed'))).toBe(false);
    const solo = shots.filter((s) => s.sectionLabel === 'Solo');
    expect(solo.length).toBeGreaterThan(1);
    expect(solo.every((s) => s.lyricText === null && s.sectionIndex === 1)).toBe(true);
  });

  // The render honors a planned span only for a beatAligned shot; an off-grid
  // cut would hand both neighbours back to their raw clip length and break the
  // planned timeline. A line sung between beats still cuts on the grid.
  it('keeps every planned span honored when lyric lines and the hook fall between beats', async () => {
    const slowBeats = Array.from({ length: 31 }, (_, i) => i * 1.25); // 48 BPM
    const { shots } = planShots([{ label: 'Verse', startSec: 0, endSec: 30 }], {
      beats: slowBeats,
      downbeats: slowBeats.filter((_, i) => i % 4 === 0),
      lyricCues: [{ text: 'between beats', startSec: 8.1, endSec: 11 }],
      pacing: { minShotSec: 2.1, hookSec: 2.4 },
      clipCapacitySec: 5,
    });
    expectTiles(shots, 0, 30);
    expect(shots.every((s) => s.beatAligned)).toBe(true);
    expect(shots.every((s) => slowBeats.includes(s.startSec))).toBe(true);
    expect(shots.map((s) => s.startSec)).toContain(7.5);
  });

  it('carries phrase-level visual intent onto the shots it covers', () => {
    const phrases = [{ label: 'Lift', startSec: 20, endSec: 30, intent: 'slow push toward the sun' }];
    const { shots } = planShots(SECTIONS, { ...GRID, phrases, clipCapacitySec: 5 });
    const outro = shots.filter((s) => s.startSec >= 20);
    expect(outro.length).toBeGreaterThan(0);
    expect(outro.every((s) => s.visualIntent === 'slow push toward the sun' && s.phraseLabel === 'Lift')).toBe(true);
    expect(shots.filter((s) => s.endSec <= 18).every((s) => s.visualIntent === null)).toBe(true);
  });

  // Section edges still come from snapSectionsToGrid (#4664). A ceiling wider
  // than every section keeps one shot per section so the edges are observable.
  describe('section edges', () => {
    const WIDE = { clipCapacitySec: 60, pacing: { hookSec: 60, maxShotSec: 60 } };

    it('snaps off-grid section boundaries onto the beat grid, keeping the timeline contiguous', () => {
      const { shots } = planShots([
        { label: 'A', startSec: 0, endSec: 10.3 },
        { label: 'B', startSec: 10.3, endSec: 18.2 },
        { label: 'C', startSec: 18.2, endSec: 30 },
      ], { ...GRID, ...WIDE });
      expect(shots.map((s) => [s.startSec, s.endSec])).toEqual([[0, 10.5], [10.5, 18], [18, 30]]);
      expect(shots.every((s) => s.beatAligned)).toBe(true);
    });

    it('reports beatAligned:false on a shot whose section edge could not snap', () => {
      const { shots } = planShots([
        { label: 'A', startSec: 0, endSec: 10.3 },
        { label: 'B', startSec: 10.3, endSec: 30 },
      ], { ...GRID, ...WIDE, toleranceSec: 0.05 });
      expect(shots.every((s) => s.beatAligned === false)).toBe(true);
      expect(shots.map((s) => [s.startSec, s.endSec])).toEqual([[0, 10.3], [10.3, 30]]);
    });

    it('keeps planned spans honored when the track has no usable tempo', () => {
      const { shots } = planShots(SECTIONS, { beats: [], downbeats: [], clipCapacitySec: 5 });
      expectTiles(shots, 0, 30);
      expect(shots.every((s) => s.beatAligned === true && s.endSec - s.startSec <= 5)).toBe(true);
    });
  });
});

describe('buildScenePlanPrompt', () => {
  it('carries the complete treatment brief and constraints into first-pass planning', () => {
    const mustHave = `Show a paper bird. ${'A'.repeat(600)} Do not lose the ending.`;
    const brief = { premise: 'A traveler comes home', graphicLanguage: 'Use hand-drawn captions', mustHave,
      avoid: 'No fireworks', destination: 'Festival', referenceNotes: [{ note: 'A muted palette', url: 'https://example.com/reference' }] };
    const prompt = buildScenePlanPrompt(makeProject({ treatment: { brief } }), []);
    for (const value of [brief.premise, brief.graphicLanguage, mustHave, brief.avoid, brief.destination, brief.referenceNotes[0].note]) expect(prompt).toContain(value);
    expect(prompt).toContain('never fetch reference URLs');
    // Catches the planner asking for full picture descriptions again instead of a short, one-action shot prompt.
    expect(prompt).toContain(FRAME_PROMPT_WRITING);
    expect(prompt).toContain(CLIP_PROMPT_WRITING);
  });

  it('carries the reviewed energy plan and actual musical anchors into autopilot shot choreography', () => {
    const project = makeProject({ productionReview: { draft: { motionLanguage: 'Energy: playful. 0–4s: unfold on the downbeat; second chorus doubles the prop scale.', implementationPlan: 'Use a hinged prop and an analytic camera arc.' } } });
    const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
    const prompt = buildScenePlanPrompt(project, shots);
    expect(prompt).toContain('SAVED ENERGY AND CHOREOGRAPHY DRAFT (planning does not grant approval)');
    expect(prompt).toContain(project.productionReview.draft.motionLanguage);
    expect(prompt).toContain(project.productionReview.draft.implementationPlan);
    expect(prompt).toContain(`absolute time: ${shots[0].startSec}–${shots[0].endSec}s`);
    expect(prompt).toContain('beats (seconds):');
    expect(prompt).toContain('Repeated choruses must develop');
    expect(prompt).toContain('motivated holds and long takes are valid');
  });

  it('quotes the MIDI transcription per shot only when the project has one', async () => {
    const { buildMidiDigest } = await import('../../lib/musicVideo/musicVideoMidiDigest.js');
    const project = makeProject();
    const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
    const notes = shots.flatMap((shot, i) => [0, 1, 2, 3].map((k) => ({ track: 0, midi: 30 + (i % 3), startSec: shot.startSec + k * 0.1, durationSec: 0.1, velocity: 1 })));
    const midi = buildMidiDigest({ notes, tracks: [{ index: 0, name: 'Sub bass', program: 38, drums: false }] });
    const withMidi = buildScenePlanPrompt(project, shots, { midi });
    expect(withMidi).toContain('Audio-to-MIDI transcription of the song (a machine estimate');
    expect(withMidi).toContain('what the transcription shows in the shot');
    expect(withMidi).toContain('; transcription: ');
    expect(withMidi).toContain('strong low hits at');
    expect(withMidi).toContain('land an impact or cut on a strong low hit');
    const without = buildScenePlanPrompt(project, shots);
    expect(without).not.toContain('transcription');
  });

  it('carries the automation brief guidance into the plan prompt', () => {
    const base = makeProject({ concept: {} });
    expect(buildScenePlanPrompt(base, [])).not.toContain('Director guidance');
    const prompt = buildScenePlanPrompt({ ...base, automation: { tools: [], guidance: '  one long take,\n no cuts ', budgetUsd: null } }, []);
    expect(prompt).toContain('Director guidance: one long take, no cuts');
  });

  it('gives a short run’s target and the master timing to first-pass planning', () => {
    const project = makeProject({ autonomousRun: { brief: { targetDurationSec: 40 } } });
    const prompt = buildScenePlanPrompt(project, []);
    expect(prompt).toContain('Target duration: 40 seconds. Fit the shot plan to the measured audio timings below.');
  });

  it('bounds a maximal production bible without dropping cast identities', () => {
    const subjects = Array.from({ length: 24 }, (_, index) => ({
      id: `subject-${index}`, kind: 'character', role: 'protagonist',
      name: `Subject ${index} ${'n'.repeat(105)}`, description: 'd'.repeat(1000),
    }));
    const base = makeProject({ concept: {} });
    const prompt = buildScenePlanPrompt({ ...base, concept: {
      universeStyle: 'u'.repeat(4000), moodBoardStyle: 'm'.repeat(4000), subjects,
    } }, []);
    expect(prompt.length - buildScenePlanPrompt(base, []).length).toBeLessThanOrEqual(6000);
    for (const subject of subjects) expect(prompt).toContain(subject.name);
    expect(prompt).toContain('descriptions may be abbreviated');
  });

  it('includes the concept, style, and per-shot section/duration/energy/lyrics/intent', () => {
    const { shots } = planShots(SECTIONS, {
      beats: BEATS,
      downbeats: DOWNBEATS,
      clipCapacitySec: 10,
      lyricCues: [{ text: 'we run the night', startSec: 10, endSec: 14 }],
      phrases: [{ label: 'Lift', startSec: 18, endSec: 30, intent: 'the city falls away' }],
    });
    const prompt = buildScenePlanPrompt(makeProject({ concept: {
      prompt: 'cyberpunk chase', style: 'neon, rain-slicked streets', universeStyle: 'Ink silhouettes', moodBoardStyle: 'Watercolor',
      subjects: [{ id: 'lead', kind: 'character', role: 'protagonist', name: 'Example singer', description: 'Silver coat' }],
    } }), shots);
    expect(prompt).toContain('Universe style: Ink silhouettes');
    expect(prompt).toContain('Mood board look (palette, lighting and texture only; never its locations, objects or poses): Watercolor');
    expect(prompt).toContain('character (protagonist): Example singer — Silver coat');
    expect(prompt).toContain('Neon Nights');
    expect(prompt).toContain('cyberpunk chase');
    expect(prompt).toContain('neon, rain-slicked streets');
    expect(prompt).toMatch(/0\. "Intro" shot 1\/\d+ — \d+\.\ds, energy 0\.20; instrumental; OPENING HOOK/);
    expect(prompt).toContain('"Drop" shot 1/');
    expect(prompt).toContain('lyrics: "we run the night"');
    expect(prompt).toContain('intent: the city falls away');
    expect(prompt).toContain('Never render the lyrics as on-screen text');
    expect(prompt).toContain('JSON array');
  });

  it('omits the lyric guidance for a track with no lyrics', () => {
    const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
    const prompt = buildScenePlanPrompt(makeProject(), shots);
    expect(prompt).not.toContain('lyrics:');
    expect(prompt).not.toContain('on-screen text');
  });
});

describe('planProject', () => {
  it('404s when the project does not exist', async () => {
    getProject.mockResolvedValue(null);
    await expect(planProject('mv-x')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('422s when the project has no cached analysis', async () => {
    getProject.mockResolvedValue(makeProject({ audioAnalysis: null }));
    await expect(planProject('mv-1')).rejects.toMatchObject({ status: 422, code: 'NOT_ANALYZED' });
  });

  it('422s when every section is malformed', async () => {
    getProject.mockResolvedValue(makeProject({
      audioAnalysis: { sections: [{ label: 'bad', startSec: 5, endSec: 1 }] },
    }));
    await expect(planProject('mv-1')).rejects.toMatchObject({ status: 422, code: 'NOT_ANALYZED' });
  });

  // addProjectScenes returns the project it just persisted (read fresh under
  // its own lock/transaction), NOT a value the caller derives from the
  // pre-mutation `getProject` snapshot — so the mock's returned project here
  // deliberately differs from `makeProject()` (an extra `renderHistoryId`) to
  // prove `planProject` uses what addProjectScenes hands back, not a stale
  // composition of its own.
  const FRESH_SCENES = [{ sceneId: 's1' }, { sceneId: 's2' }, { sceneId: 's3' }];
  function freshProjectResult(overrides = {}) {
    return { project: { ...makeProject(), renderHistoryId: 'rh-fresh', scenes: FRESH_SCENES, ...overrides }, scenes: FRESH_SCENES };
  }

  it('seeds several non-looping shots per section, calls getProject exactly once, and returns the freshly-persisted project from addProjectScenes', async () => {
    const project = makeProject();
    getProject.mockResolvedValue(project);
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: null, selectedModel: null });

    const result = await planProject('mv-1');

    expect(getProject).toHaveBeenCalledTimes(1);
    // Default pacing (3 s shots): 30s of sections → more shots than sections,
    // each labeled within its section and never looping by default.
    const seeded = addProjectScenes.mock.calls[0][1];
    expect(seeded.length).toBeGreaterThan(3);
    expect(seeded[0]).toMatchObject({ label: expect.stringMatching(/^Intro · 1\/\d+$/), sectionLabel: 'Intro', sectionIndex: 0, startSec: 0, loop: false });
    expect(seeded.every((scene) => scene.loop === false && scene.endSec - scene.startSec <= 3)).toBe(true);
    expect(seeded.at(-1)).toMatchObject({ sectionLabel: 'Outro', sectionIndex: 2, endSec: 30 });
    expect(result.pacing).toEqual({ minShotSec: 1.5, maxShotSec: 3, hookSec: 3 });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(result.project.renderHistoryId).toBe('rh-fresh');
    expect(result.scenesAdded).toBe(3);
    expect(result.promptsSeeded).toBe(false);
    expect(result.promptsSkippedReason).toBe('no-provider');
  });

  it('409s PLAN_MODE_REQUIRED before any LLM or write when the board has scenes and the caller must choose', async () => {
    getProject.mockResolvedValue(makeProject({ scenes: [{ sceneId: 'old-1' }, { sceneId: 'old-2' }] }));
    await expect(planProject('mv-1', { mode: 'require' })).rejects.toMatchObject({ status: 409, code: 'PLAN_MODE_REQUIRED' });
    expect(addProjectScenes).not.toHaveBeenCalled();
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('409s PLAN_FOLLOWS_STORYBOARD before any LLM or write when the shots follow a storyboard', async () => {
    getProject.mockResolvedValue(makeProject({ storyboardId: 'sb-1', storyboardSync: true }));
    await expect(planProject('mv-1', { seedPrompts: true })).rejects.toMatchObject({ status: 409, code: 'PLAN_FOLLOWS_STORYBOARD' });
    expect(addProjectScenes).not.toHaveBeenCalled();
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('plans a video whose storyboard is linked but not kept in sync', async () => {
    getProject.mockResolvedValue(makeProject({ storyboardId: 'sb-1', storyboardSync: false }));
    addProjectScenes.mockResolvedValue(freshProjectResult());
    const result = await planProject('mv-1', { seedPrompts: false });
    expect(addProjectScenes).toHaveBeenCalledTimes(1);
    expect(result.scenesAdded).toBe(3);
  });

  it('plans normally under mode "require" when the board is empty', async () => {
    getProject.mockResolvedValue(makeProject({ scenes: [] }));
    addProjectScenes.mockResolvedValue(freshProjectResult());
    await planProject('mv-1', { mode: 'require', seedPrompts: false });
    expect(addProjectScenes).toHaveBeenCalledTimes(1);
  });

  it('replace swaps the board through the record mutation, keeping work on scenes with a reused span', async () => {
    const old = [{ sceneId: 'old-1', startSec: 0, endSec: 2, videoHistoryId: 'v1', referenceImageId: 'r1', takes: [{ takeId: 't' }] }, { sceneId: 'old-2', startSec: 99, endSec: 100 }];
    getProject.mockResolvedValue(makeProject({ scenes: old }));
    let outcome;
    mutateProjectRecord.mockImplementation(async (_id, transform) => { outcome = transform(makeProject({ scenes: old })); return outcome; });

    const result = await planProject('mv-1', { mode: 'replace', seedPrompts: false });

    expect(addProjectScenes).not.toHaveBeenCalled();
    const scenes = outcome.project.scenes;
    expect(scenes.some((sc) => sc.sceneId === 'old-2')).toBe(false);
    const kept = scenes.find((sc) => sc.sceneId === 'old-1');
    if (kept) expect(kept).toMatchObject({ videoHistoryId: 'v1', referenceImageId: 'r1', takes: [{ takeId: 't' }] });
    expect(scenes.map((sc) => sc.order)).toEqual(scenes.map((_, i) => i));
    expect(result.scenesAdded).toBe(scenes.length);
  });

  it('does not replace shots when their selected frame changes during planning', async () => {
    let current = makeProject({ scenes: [{ sceneId: 'old-1', startSec: 0, endSec: 2, referenceImageId: 'old.png' }] });
    getProject.mockResolvedValue(structuredClone(current));
    mutateProjectRecord.mockImplementation(async (_id, transform) => transform(current));
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    const reply = Promise.withResolvers();
    runPromptThroughProvider.mockReturnValue(reply.promise);
    const planning = planProject('mv-1', { mode: 'replace' });
    await vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalled());
    current = { ...current, scenes: [{ ...current.scenes[0], referenceImageId: 'director-choice.png' }] };
    reply.resolve({ text: JSON.stringify([{ index: 0, framePrompt: 'a new plan' }]) });
    await expect(planning).rejects.toMatchObject({ status: 409, code: 'SHOT_PLAN_STALE' });
    expect(current.scenes[0].referenceImageId).toBe('director-choice.png');
  });

  it('skips the LLM call entirely when seedPrompts is false', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());

    const result = await planProject('mv-1', { seedPrompts: false });

    expect(resolveProviderAndModel).not.toHaveBeenCalled();
    expect(result.promptsSeeded).toBe(false);
    expect(result.promptsSkippedReason).toBe('not-requested');
  });

  it('merges first-pass framePrompt/prompt into the matching scenes when the LLM call succeeds', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify([
        { index: 0, framePrompt: 'wide establishing shot of a neon alley', prompt: 'slow dolly in' },
        { index: 1, framePrompt: 'close-up under strobing lights', prompt: 'rapid cuts, handheld shake' },
        { index: 2, framePrompt: 'empty street at dawn', prompt: 'static, lingering' },
      ]),
    });

    const result = await planProject('mv-1');

    const seededInputs = addProjectScenes.mock.calls[0][1];
    expect(seededInputs[0].framePrompt).toBe('wide establishing shot of a neon alley');
    expect(seededInputs[0].prompt).toBe('slow dolly in');
    expect(seededInputs[1].framePrompt).toBe('close-up under strobing lights');
    expect(result.promptsSeeded).toBe(true);
    expect(result.promptsSkippedReason).toBeNull();
  });

  // A CLI-style provider can echo its own input (including this prompt's
  // JSON schema example, which uses literal `<...>` placeholders) ahead of
  // its real answer. extractJson's shapePredicate must skip the all-
  // placeholder echoed block and pick the later, genuine response — not
  // persist the placeholder text as if it were a real scene plan.
  it('skips an echoed placeholder array and uses the real response that follows it', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({
      text: `Respond with ONLY a JSON array...
[{ "index": 0, "framePrompt": "<the opening reference still, ready to render>", "prompt": "<the shot's motion, ready to render>" }]

Here is my answer:
[{ "index": 0, "framePrompt": "actual neon alley shot", "prompt": "slow dolly in" }]`,
    });

    const result = await planProject('mv-1');

    const seededInputs = addProjectScenes.mock.calls[0][1];
    expect(seededInputs[0].framePrompt).toBe('actual neon alley shot');
    expect(seededInputs[0].prompt).toBe('slow dolly in');
    expect(result.promptsSeeded).toBe(true);
  });

  it('treats a wholly placeholder response (no real answer anywhere) as unparsable', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({
      text: '[{ "index": 0, "framePrompt": "<the opening reference still, ready to render>", "prompt": "<the shot\'s motion, ready to render>" }]',
    });

    const result = await planProject('mv-1');

    expect(result.promptsSeeded).toBe(false);
    expect(result.promptsSkippedReason).toBe('unparsable-response');
  });

  it('degrades to plain scenes when the LLM call throws', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockRejectedValue(new Error('boom'));

    const result = await planProject('mv-1');

    const seededInputs = addProjectScenes.mock.calls[0][1];
    expect(seededInputs[0].framePrompt).toBeUndefined();
    expect(result.promptsSeeded).toBe(false);
    expect(result.promptsSkippedReason).toBe('llm-failed');
  });

  it('degrades to plain scenes when the LLM response is unparsable', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: 'not json at all' });

    const result = await planProject('mv-1');

    expect(result.promptsSeeded).toBe(false);
    expect(result.promptsSkippedReason).toBe('unparsable-response');
  });

  it('runs the saved brief LLM pin with its effort and records the effective route on the brief (#9545)', async () => {
    const automation = { tools: [], guidance: '', budgetUsd: null, llm: { providerId: 'claude-tui', model: 'opus', effort: 'high' } };
    getProject.mockResolvedValue(makeProject({ automation }));
    addProjectScenes.mockResolvedValue(freshProjectResult({ automation }));
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'claude-tui', type: 'tui', command: 'claude' }, selectedModel: 'opus' });
    runPromptThroughProvider.mockResolvedValue({ text: '[]' });
    vi.mocked(loadMeta).mockResolvedValueOnce({
      documents: [],
      settings: { activePersonaId: 'example' },
      personas: [{ id: 'example', name: 'Example', instructions: 'Favor practical lighting.' }],
    });
    mutateProjectRecord.mockImplementation(async (_id, transform) => transform({ automation }));

    const result = await planProject('mv-1');

    expect(resolveProviderAndModel).toHaveBeenCalledWith({ providerId: 'claude-tui', model: 'opus' });
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: expect.objectContaining({ id: 'claude-tui' }), model: 'opus', effort: 'high', source: 'music-video-plan',
      prompt: expect.stringContaining('Favor practical lighting.'),
    }));
    expect(result.llmRoute).toMatchObject({ providerId: 'claude-tui', model: 'opus', effort: 'high', transport: 'tui', source: 'brief' });
    expect(result.project.automation.routes.plan).toMatchObject({ providerId: 'claude-tui', transport: 'tui', effort: 'high' });
  });

  it('lets a request pin outrank the brief pin, and sends no effort to an API provider', async () => {
    const automation = { tools: [], guidance: '', budgetUsd: null, llm: { providerId: 'claude-tui', effort: 'high' } };
    getProject.mockResolvedValue(makeProject({ automation }));
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'cloud', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: '[]' });

    const result = await planProject('mv-1', { providerId: 'cloud', model: 'gpt', effort: 'low' });

    expect(runPromptThroughProvider.mock.calls[0][0]).not.toHaveProperty('effort');
    expect(result.llmRoute).toMatchObject({ providerId: 'cloud', transport: 'api', source: 'pinned', effort: null });
  });

  it('skips prompt-seeding when the resolved provider is disabled', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    // The resolver refuses a disabled provider (PROVIDER_DISABLED); the planner degrades to plain scenes.
    resolveProviderAndModel.mockRejectedValue(Object.assign(new Error('AI provider "p1" is disabled'), { code: 'PROVIDER_DISABLED' }));

    const result = await planProject('mv-1');

    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(result.promptsSkippedReason).toBe('provider-disabled');
  });

  it('logs and falls through to no-provider when resolveProviderAndModel itself throws', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockRejectedValue(new Error('toolkit not initialized'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await planProject('mv-1');

    expect(result.promptsSkippedReason).toBe('no-provider');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('toolkit not initialized'));
    warnSpy.mockRestore();
  });

  it('threads the cached beat grid, lyrics, and pacing into the plan', async () => {
    getProject.mockResolvedValue(makeProject({
      audioAnalysis: {
        bpm: 120,
        beats: BEATS,
        downbeats: DOWNBEATS,
        durationSec: 30,
        sections: [
          { label: 'A', startSec: 0, endSec: 10.3, energy: 0.2 },
          { label: 'B', startSec: 10.3, endSec: 30, energy: 0.9 },
        ],
      },
      videoSettings: { backend: 'grok', grokDuration: 10 },
      pacing: { maxShotSec: 8 },
      lyricCues: [{ id: 'lc-1', text: 'hold on', startSec: 12.1, endSec: 15 }],
    }));
    addProjectScenes.mockResolvedValue(freshProjectResult());

    await planProject('mv-1', { seedPrompts: false });

    const seededInputs = addProjectScenes.mock.calls[0][1];
    // Section B starts on the snapped 10.5s beat; the project ceiling (8s)
    // wins over the Grok clip length (10s).
    expect(seededInputs.find((i) => i.sectionIndex === 1).startSec).toBe(10.5);
    expect(seededInputs.every((i) => i.beatAligned && i.endSec - i.startSec <= 8)).toBe(true);
    const lyricShots = seededInputs.filter((i) => i.lyricText === 'hold on');
    expect(lyricShots).toHaveLength(1);
    expect(lyricShots[0].startSec).toBeLessThanOrEqual(12.1);
    expect(lyricShots[0].endSec).toBeGreaterThanOrEqual(15);
  });

  it('hands the lyric sheet\'s delivery directions to the first-pass prompt for the shot they fall in', async () => {
    getProject.mockResolvedValue(makeProject({
      lyricCues: [
        { id: 'lc-1', text: 'come closer', startSec: 2, endSec: 4 },
        { id: 'lc-2', text: 'let it out', startSec: 12, endSec: 14 },
      ],
      lyricMarkers: [
        { type: 'direction', label: 'Whispered spoken', kind: 'whispered', line: 0 },
        { type: 'direction', label: 'Shouts', kind: 'shouted', line: 1 },
      ],
    }));
    addProjectScenes.mockResolvedValue(freshProjectResult());
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: '[]' });

    await planProject('mv-1');

    const { prompt } = runPromptThroughProvider.mock.calls[0][0];
    const lines = prompt.split('\n');
    expect(lines.find((line) => line.includes('"come closer"'))).toMatch(/delivery: Whispered spoken/);
    expect(lines.find((line) => line.includes('"let it out"'))).toMatch(/delivery: Shouts/);
    expect(prompt).toMatch(/whispered lines play as intimate close-ups/);
  });

  // Uniquely catches a section edge snapped onto an automatic grid the analysis refused to trust (#14240),
  // and a manual tempo losing the snap.
  it.each([
    ['ignored automatic grid', 'ignore', 10.3, false],
    ['trusted or manual grid', 'use', 10.5, true],
  ])('plans against a %s', async (_name, gridDecision, secondStart, aligned) => {
    getProject.mockResolvedValue(makeProject({
      audioAnalysis: {
        bpm: 120, beats: BEATS, downbeats: DOWNBEATS, durationSec: 30, gridDecision,
        sections: [
          { label: 'A', startSec: 0, endSec: 10.3, energy: 0.2 },
          { label: 'B', startSec: 10.3, endSec: 30, energy: 0.9 },
        ],
      },
    }));
    addProjectScenes.mockResolvedValue(freshProjectResult());

    await planProject('mv-1', { seedPrompts: false });

    const seededInputs = addProjectScenes.mock.calls[0][1];
    expect(seededInputs.find((i) => i.sectionIndex === 1).startSec).toBe(secondStart);
    expect(seededInputs.every((i) => i.beatAligned === aligned)).toBe(true);
  });

  it('still honors the planned spans when the cached analysis has no beat grid', async () => {
    getProject.mockResolvedValue(makeProject({
      audioAnalysis: { bpm: null, beats: [], downbeats: [], sections: SECTIONS, durationSec: 30 },
    }));
    addProjectScenes.mockResolvedValue(freshProjectResult());

    await planProject('mv-1', { seedPrompts: false });

    const seededInputs = addProjectScenes.mock.calls[0][1];
    expect(seededInputs.every((i) => i.beatAligned === true)).toBe(true);
    expect(seededInputs[0].startSec).toBe(0);
    expect(seededInputs.at(-1).endSec).toBe(30);
    for (let i = 1; i < seededInputs.length; i++) expect(seededInputs[i].startSec).toBe(seededInputs[i - 1].endSec);
  });
});

// Regression: direction must affect persisted render-facing scenes, including
// provider failure, rather than merely adding advice to an LLM prompt.
describe('directed planner', () => {
  function directedProject(backend = 'fal') {
    return makeProject({
      videoSettings: { backend }, pacing: { hookSec: 5, maxShotSec: 5 },
      concept: { moodBoardStyle: 'Amber light in an example greenhouse' },
      audioAnalysis: {
        durationSec: 80, beats: Array.from({ length: 161 }, (_, i) => i / 2),
        sections: [
          { label: 'Verse', startSec: 0, endSec: 20 },
          { label: 'Chorus', startSec: 20, endSec: 30 },
          { label: 'Bridge', startSec: 30, endSec: 80 },
        ],
      },
      lyricCues: Array.from({ length: 16 }, (_, i) => ({
        text: i === 10 ? 'Rise' : `We follow the signal ${i}`, startSec: i * 5, endSec: (i + 1) * 5,
      })),
      lyricMarkers: [
        { type: 'section', kind: 'chorus', label: 'Chorus', line: 4 },
        { type: 'section', kind: 'bridge', label: 'Bridge', line: 6 },
        { type: 'direction', kind: 'whispered', label: 'Whispered', line: 6 },
        { type: 'direction', kind: 'spoken', label: 'Spoken, close', line: 7 },
        { type: 'direction', kind: 'silence', label: 'Stop — silence', line: 8 },
        { type: 'direction', kind: 'shouted', label: 'Shouts', line: 9 },
        { type: 'direction', kind: 'note', label: 'Title moment', line: 11 },
      ],
      castAndSets: { status: 'approved', direction: {
        protagonist: { name: 'Signal keeper', description: 'A solitary explorer', signature: 'silver badge' },
        sets: [
          { id: 'tower', name: 'Signal tower', description: 'An open steel platform', lighting: 'Dawn' },
          { id: 'hall', name: 'Echo hall', description: 'A vaulted stone chamber', lighting: 'Blue lamps' },
        ],
        looks: [
          { name: 'Field', description: 'Ochre coat', chapters: 'Verse, Bridge' },
          { name: 'Stage', description: 'Silver jacket', chapters: 'Chorus' },
        ],
        songMap: [{ section: 0, setId: 'tower' }, { section: 1, setId: 'hall' }, { section: 2, setId: 'tower' }],
      } },
    });
  }

  async function runDirected(project, options = { seedPrompts: false }) {
    getProject.mockResolvedValue(project);
    const { addScenes } = await import('./projects/projectsLogic.js');
    addProjectScenes.mockImplementation(async (_id, inputs) => addScenes(project, inputs));
    // Exercise the real validated addScenes transform on a fresh record. A
    // concurrent composition edit must survive the same atomic persistence.
    mutateProjectRecord.mockImplementation(async (_id, transform) => transform({
      ...project, composition: { mode: 'concat', style: { color: '#abcdef' } },
    }));
    return planProject('mv-1', options);
  }

  it('plans picture shots when lyric overlays are off without banning supported performance', async () => {
    const project = { ...directedProject(), lyricOverlayEnabled: false };
    const { project: planned } = await runDirected(project);
    expect(planned.scenes.some((scene) => scene.visualLayer === 'card')).toBe(false);
    expect(planned.scenes.some((scene) => scene.shotMode === 'performance')).toBe(true);
    expect(planned.scenes.map((scene) => [scene.startSec, scene.endSec])).toEqual(Array.from({ length: 16 }, (_, i) => [i * 5, (i + 1) * 5]));
    expect(planned.lyricCues).toEqual(project.lyricCues);
  });

  it('persists mapped sets/looks, supported performances and renderable cards without changing cuts', async () => {
    const project = directedProject();
    const { project: planned } = await runDirected(project);
    const scenes = planned.scenes;
    expect(scenes.map((s) => [s.startSec, s.endSec])).toEqual(Array.from({ length: 16 }, (_, i) => [i * 5, (i + 1) * 5]));
    expect(scenes.slice(4, 8).every((s) => s.shotMode === 'performance')).toBe(true);
    for (const scene of scenes.filter((s) => s.shotMode === 'performance')) {
      expect(scene.framePrompt).toMatch(/Frontal medium close-up.*mouth fully visible/);
    }
    expect(scenes.slice(8, 12).every((s) => s.visualLayer === 'card')).toBe(true);
    // #11185: a silence card keeps the shot's own line; only a wordless silence stays blank.
    expect(scenes[8].cardText).toBe(scenes[8].lyricText || '');
    expect(scenes[10].cardText).toBe('Rise');
    expect(scenes[0].framePrompt).toMatch(/Signal keeper.*Signal tower.*Ochre coat/);
    expect(scenes[4].framePrompt).toMatch(/Echo hall.*Silver jacket/);
    expect(scenes.every((s) => !s.framePrompt.includes('greenhouse'))).toBe(true);
    // The fallback motion never quotes the lyric: a silent video model acts it out.
    expect(scenes[0].prompt).toMatch(/^Stage a readable subject action/);
    expect(scenes[0].prompt).not.toContain('We follow the signal');
    expect(planned.composition).toMatchObject({ mode: 'composed', style: { color: '#abcdef' } });
  });

  it('caps performances by footage seconds and never assigns them to unsupported backends', async () => {
    const project = directedProject();
    project.lyricMarkers = [{ type: 'section', kind: 'chorus', label: 'Chorus', line: 0 }];
    // Retain a card to exercise persisted output through the real transform.
    for (const backend of ['fal', 'grok', 'local', null]) {
      project.videoSettings.backend = backend;
      const { project: planned } = await runDirected(project);
      const duration = (list) => list.reduce((sum, s) => sum + s.endSec - s.startSec, 0);
      const performances = planned.scenes.filter((s) => s.shotMode === 'performance');
      expect(duration(performances)).toBeLessThanOrEqual(duration(planned.scenes.filter((s) => s.visualLayer === 'footage')) * 0.4);
      expect(performances.length > 0).toBe(backend === 'fal' || backend === 'local');
    }
  });

  it('gives the provider per-shot direction and preserves keyframe requirements after partial seeding', async () => {
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'example' }, selectedModel: 'example' });
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify([{ index: 4, framePrompt: 'Soft light', prompt: 'Gentle camera arc' }]) });
    const { project } = await runDirected(directedProject(), { seedPrompts: true });
    const prompt = runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(prompt).toContain('mood board is LOOK-ONLY');
    expect(prompt).toContain('Protagonist: Signal keeper');
    expect(prompt).toContain('assigned set: Echo hall');
    expect(prompt).toContain('assigned look: Stage');
    expect(prompt).toContain('delivery: Whispered');
    expect(project.scenes[4].framePrompt).toMatch(/mouth fully visible.*Echo hall.*Soft light/);
    expect(project.scenes[4].prompt).toBe('Gentle camera arc');
    expect(project.scenes[5].framePrompt).toContain('mouth fully visible');
  });

  it('plans a code-only brief as code shots with short intents and no generation prose', async () => {
    const project = { ...directedProject(), productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } };
    const { project: planned } = await runDirected(project);
    const code = planned.scenes.filter((s) => s.visualLayer === 'code');
    expect(code.length).toBeGreaterThan(0);
    expect(planned.scenes.some((s) => s.visualLayer === 'footage')).toBe(false);
    for (const scene of code) {
      expect(scene.shotMode).toBe('cutaway');
      expect(scene.framePrompt).toBeNull();
      expect(scene.visualIntent.length).toBeLessThanOrEqual(120);
    }
    expect(planned.composition.mode).toBe('composed');
  });

  it('keeps footage and flags a code overlay when the brief still allows generated video', async () => {
    const project = { ...directedProject(), productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 60 } };
    const { project: planned } = await runDirected(project);
    const footage = planned.scenes.filter((s) => s.visualLayer === 'footage');
    expect(footage.length).toBeGreaterThan(0);
    expect(footage.every((s) => s.codeOverlay === true)).toBe(true);
    expect(planned.scenes.filter((s) => s.visualLayer === 'code')).toHaveLength(0);
    expect(planned.scenes.filter((s) => s.visualLayer === 'card').every((s) => !s.codeOverlay)).toBe(true);
  });

  // Uniquely catches the lead and their wardrobe being stamped on every frame, including cards and shots the planner leaves empty.
  it('names the lead only in shots that show them, and lets the planner empty, recast or move a shot', async () => {
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'example' }, selectedModel: 'example' });
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify([
      { index: 0, framePrompt: 'An empty platform', prompt: 'Wind', subject: 'none' },
      { index: 1, framePrompt: 'A clerk stamps forms', prompt: 'Stamp', subject: 'a desk clerk', set: 'echo hall' },
      { index: 2, framePrompt: 'She climbs', prompt: 'Climb', subject: 'lead' },
    ]) });
    const { project } = await runDirected(directedProject(), { seedPrompts: true });
    const [empty, clerk, lead] = project.scenes;
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain('"subject": who the frame shows');
    expect(empty.framePrompt).toMatch(/^No people in frame\. Location: Signal tower.*An empty platform$/);
    expect(clerk.framePrompt).toMatch(/^Subject: a desk clerk Location: Echo hall.*A clerk stamps forms$/);
    expect(lead.framePrompt).toMatch(/^Subject: Signal keeper.*Location: Signal tower.*Wardrobe: Field.*She climbs$/);
    for (const card of project.scenes.filter((s) => s.visualLayer === 'card')) expect(card.framePrompt).not.toMatch(/Signal keeper|Wardrobe/);
    expect(project.scenes.filter((s) => s.shotMode === 'performance').every((s) => s.framePrompt.includes('Subject: Signal keeper'))).toBe(true);
  });

  // Uniquely catches a storyboard revision putting the lead back into a shot that was emptied, which no reviser could undo.
  it('keeps a revised shot\'s subject and set unless the revision changes them', async () => {
    const project = directedProject();
    project.scenes = [
      { sceneId: 'scene-empty', label: 'Verse', startSec: 0, endSec: 5, visualLayer: 'footage', shotMode: 'cutaway',
        framePrompt: 'No people in frame. Location: Echo hall. A vaulted stone chamber. Blue lamps. An empty platform', prompt: 'Wind' },
      { sceneId: 'scene-lead', label: 'Verse 2', startSec: 5, endSec: 10, visualLayer: 'footage', shotMode: 'cutaway',
        framePrompt: 'Subject: Signal keeper; A solitary explorer; silver badge Location: Signal tower. An open steel platform. Dawn. Wardrobe: Field. Ochre coat She climbs', prompt: 'Climb' },
    ];
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'example' }, selectedModel: 'example' });
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify([
      { index: 0, framePrompt: 'Dust drifts over the platform', prompt: 'Wind rises' },
      { index: 1, framePrompt: 'Only the badge on the floor', prompt: 'Hold', subject: 'none' },
    ]) });
    const updates = await proposeShotRevisions(project, [{ id: 'fb', stage: 'storyboard', target: 'overall', text: 'Tighten', decision: 'request-changes', basis: 'b' }]);
    expect(updates.get('scene-empty').framePrompt).toBe('No people in frame. Location: Echo hall. A vaulted stone chamber. Blue lamps Dust drifts over the platform');
    expect(updates.get('scene-lead').framePrompt).toBe('No people in frame. Location: Signal tower. An open steel platform. Dawn Only the badge on the floor');
  });

  it('leaves skipped-stage projects on the legacy scene path even with retained direction', async () => {
    const project = directedProject();
    project.castAndSets.status = 'skipped';
    addProjectScenes.mockResolvedValue({ project, scenes: [] });
    await runDirected(project);
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    const inputs = addProjectScenes.mock.calls[0][1];
    expect(inputs.every((s) => s.shotMode === undefined && s.visualLayer === undefined && s.framePrompt === undefined)).toBe(true);
  });
});

describe('review feedback in shot planning', () => {
  const feedback = (target, text, extra = {}) => ({ id: `fb-${target}`, stage: 'storyboard', target, text, decision: 'request-changes', basis: 'b', ...extra });

  it('carries unresolved review feedback into the plan prompt and drops resolved feedback', () => {
    const project = makeProject({ productionReview: { feedback: [
      feedback('shot: Drop', 'Let the figure leap on the drop instead of walking'),
      feedback('shot: Intro', 'Already handled', { resolvedAt: '2026-01-01T00:00:00.000Z' }),
    ] } });
    const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
    const prompt = buildScenePlanPrompt(project, shots);
    expect(prompt).toContain('UNRESOLVED REVIEW FEEDBACK');
    expect(prompt).toContain('storyboard / shot: Drop / request-changes: Let the figure leap on the drop instead of walking');
    expect(prompt).not.toContain('Already handled');
  });

  it('revises only the named shots in place, showing the model their current prompts', async () => {
    const scenes = [
      { sceneId: 'scene-intro', label: 'Intro', startSec: 0, endSec: 10, framePrompt: 'quiet alley', prompt: 'slow push' },
      { sceneId: 'scene-drop', label: 'Drop', startSec: 10, endSec: 18, framePrompt: 'crowded rooftop', prompt: 'figure walks' },
      { sceneId: 'scene-outro', label: 'Outro', startSec: 18, endSec: 30, framePrompt: 'dawn street', prompt: 'static' },
    ];
    const requests = [feedback('frame: 12.5s', 'Let the figure leap on the drop')];
    const project = makeProject({ scenes, productionReview: { feedback: requests } });
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify([{ index: 0, framePrompt: 'rooftop at the peak', prompt: 'figure leaps on the downbeat' }]) });

    const updates = await proposeShotRevisions(project, requests);

    const prompt = runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(prompt).toContain('current frame: crowded rooftop; current motion: figure walks');
    expect(prompt).not.toContain('quiet alley');
    expect(prompt).toContain('Let the figure leap on the drop');
    expect([...updates]).toEqual([['scene-drop', { framePrompt: 'rooftop at the peak', prompt: 'figure leaps on the downbeat' }]]);
  });

  it('treats a request that names no shot as addressing every shot, and fails loudly when nothing usable returns', async () => {
    const scenes = [
      { sceneId: 'scene-a', label: 'Intro', startSec: 0, endSec: 10 },
      { sceneId: 'scene-b', label: 'Drop', startSec: 10, endSec: 18 },
    ];
    const requests = [feedback('overall pacing', 'Everything feels too slow')];
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: 'no json here' });
    await expect(proposeShotRevisions(makeProject({ scenes }), requests)).rejects.toMatchObject({ status: 422, code: 'SHOT_REVISION_FAILED' });
    const prompt = runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(prompt).toContain('"Intro"');
    expect(prompt).toContain('"Drop"');
  });
});

describe('shot camera planning (#10589)', () => {
  const freshProjectResult = () => ({ project: makeProject(), scenes: [{ sceneId: 's1' }] });
  const llm = (entries) => {
    resolveProviderAndModel.mockResolvedValue({ provider: { id: 'p1', type: 'api' }, selectedModel: 'gpt' });
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify(entries) });
  };

  it('puts the camera vocabulary and variety rules in the plan prompt and asks for a camera per shot', () => {
    const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
    const prompt = buildScenePlanPrompt(makeProject(), shots);
    expect(prompt).toContain('CAMERA VOCABULARY');
    expect(prompt).toContain('- whip-pan (Whip pan) [rotate, high, snap]');
    expect(prompt).toContain('- powers-of-ten');
    expect(prompt).toContain('At most 2 consecutive shots may use moves from the same family');
    expect(prompt).toContain('must give its "reason"');
    expect(prompt).toContain('"camera": { "move": "<camera move id>"');
  });

  it('keeps valid model cameras, drops unknown ids and reasonless lock-offs, and fills every shot', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    llm([
      { index: 0, framePrompt: 'neon alley', prompt: 'a courier waits', camera: { move: 'pedestal-up', speed: 'slow', endFraming: 'wide', onBeat: false } },
      { index: 1, framePrompt: 'rooftop', prompt: 'the courier leaps', camera: { move: 'teleport-cam', speed: 'fast' } },
      { index: 2, framePrompt: 'dawn street', prompt: 'the courier walks away', camera: { move: 'locked-off' } },
    ]);
    await planProject('mv-1');
    const inputs = addProjectScenes.mock.calls[0][1];
    expect(inputs[0].camera).toEqual({ move: 'pedestal-up', speed: 'slow', endFraming: 'wide' });
    for (const input of inputs) expect(typeof input.camera?.move).toBe('string');
    expect(inputs.slice(1).some((input) => input.camera.move === 'teleport-cam' || input.camera.move === 'locked-off')).toBe(false);
  });

  it('plans catalog cameras without a provider, snapping the drop and never running one family three times', async () => {
    getProject.mockResolvedValue(makeProject());
    addProjectScenes.mockResolvedValue(freshProjectResult());
    await planProject('mv-1', { seedPrompts: false });
    const inputs = addProjectScenes.mock.calls[0][1];
    const { getCameraMovement } = await import('../../lib/cameraMovements.js');
    const families = inputs.map((input) => getCameraMovement(input.camera.move).family);
    for (let i = 2; i < families.length; i++) expect(families[i] === families[i - 1] && families[i] === families[i - 2]).toBe(false);
    const drop = inputs.find((input) => input.sectionLabel === 'Drop');
    expect(getCameraMovement(drop.camera.move).snap).toBe(true);
    expect(drop.camera.onBeat).toBe(true);
  });

  describe('Restrained camera energy (#25027)', () => {
    const restrained = () => makeProject({ productionReview: { draft: { cameraEnergy: 'restrained' } } });

    it('swaps the camera rules for restrained ones and leaves the default prompt alone', () => {
      const { shots } = planShots(SECTIONS, { beats: BEATS, downbeats: DOWNBEATS });
      const quiet = buildScenePlanPrompt(restrained(), shots);
      expect(quiet).toContain('RESTRAINED video');
      expect(quiet).not.toContain('use high-energy moves');
      expect(quiet).not.toContain('take a snap move');
      const normal = buildScenePlanPrompt(makeProject(), shots);
      expect(normal).toContain('take a snap move');
      expect(normal).not.toContain('RESTRAINED');
    });

    it('plans no snap or high-energy move without a provider, and the review lists no missing-snap notes', async () => {
      getProject.mockResolvedValue(restrained());
      addProjectScenes.mockResolvedValue(freshProjectResult());
      await planProject('mv-1', { seedPrompts: false });
      const inputs = addProjectScenes.mock.calls[0][1];
      const { getCameraMovement } = await import('../../lib/cameraMovements.js');
      for (const input of inputs) {
        const move = getCameraMovement(input.camera.move);
        expect(move.snap || move.energy === 'high' || input.camera.speed === 'snap').toBe(false);
      }
      const drop = inputs.find((input) => input.sectionLabel === 'Drop');
      expect(drop.camera.onBeat).toBe(true);
      const { cameraVarietyReport } = await import('./shots/shotCamera.js');
      const report = cameraVarietyReport(inputs.map((i) => ({ label: i.label, move: i.camera.move, sectionLabel: i.sectionLabel, sectionKey: i.sectionIndex })), { cameraEnergy: 'restrained' });
      expect(report.notes.some((note) => /no snap move/.test(note))).toBe(false);
    });

    it('replaces a model snap move and notes it on the shot', async () => {
      getProject.mockResolvedValue(restrained());
      addProjectScenes.mockResolvedValue(freshProjectResult());
      llm([{ index: 0, framePrompt: 'a', prompt: 'b', camera: { move: 'crash-zoom', speed: 'snap', onBeat: true } },
        { index: 1, framePrompt: 'c', prompt: 'd', camera: { move: 'pedestal-up', speed: 'slow' } }]);
      await planProject('mv-1');
      const inputs = addProjectScenes.mock.calls[0][1];
      expect(inputs[0].camera.move).not.toBe('crash-zoom');
      expect(inputs[0].camera.reason).toBe('softened by the Restrained camera setting');
      expect(inputs[1].camera).toEqual({ move: 'pedestal-up', speed: 'slow' });
    });

    it('softens a revised snap camera but keeps shots the model left alone', async () => {
      const scenes = [{ sceneId: 'scene-drop', label: 'Drop', startSec: 10, endSec: 18, framePrompt: 'rooftop', prompt: 'figure walks', camera: { move: 'truck-left' } }];
      const requests = [{ id: 'fb', stage: 'storyboard', target: 'Drop', text: 'Hit the drop harder', decision: 'request-changes', basis: 'b' }];
      llm([{ index: 0, framePrompt: 'rooftop', prompt: 'figure leaps', camera: { move: 'crash zoom', speed: 'snap', onBeat: true } }]);
      const project = makeProject({ scenes, productionReview: { feedback: requests, draft: { cameraEnergy: 'restrained' } } });
      const updates = await proposeShotRevisions(project, requests);
      const camera = updates.get('scene-drop').camera;
      expect(camera.move).not.toBe('crash-zoom');
      expect(camera.speed).toBeUndefined();
      expect(camera.reason).toContain('Restrained');
    });
  });

  it('shows the current camera when revising and returns a valid revised camera', async () => {
    const scenes = [{ sceneId: 'scene-drop', label: 'Drop', startSec: 10, endSec: 18, framePrompt: 'rooftop', prompt: 'figure walks', camera: { move: 'truck-left' } }];
    const requests = [{ id: 'fb', stage: 'storyboard', target: 'Drop', text: 'Hit the drop harder', decision: 'request-changes', basis: 'b' }];
    llm([{ index: 0, framePrompt: 'rooftop', prompt: 'figure leaps', camera: { move: 'crash zoom', speed: 'snap', onBeat: true } }]);
    const updates = await proposeShotRevisions(makeProject({ scenes, productionReview: { feedback: requests } }), requests);
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toContain('current camera: truck-left');
    expect(updates.get('scene-drop').camera).toEqual({ move: 'crash-zoom', speed: 'snap', onBeat: true });
  });
});
