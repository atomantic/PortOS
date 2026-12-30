import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expandPartials } from '../lib/promptPartials.js';
import { applyTemplate } from '../lib/promptTemplate.js';
import { CLOUD_VIDEO_GEN_MODES, GENERATION_MODE_LABELS } from '../lib/generationModes.js';

// Resolve the templates from disk so the tests exercise the real Prompts
// Manager templates — if a future edit breaks an unwrapped {{var}} or a
// mistyped section name, the test catches it.
//
// data/ is gitignored (populated on first boot via `npm run setup:data`),
// so on a fresh CI checkout only data.reference/ exists. Prefer the runtime
// copy (catches drift from local edits) and fall back to the committed
// seed so CI works without running setup first.
const __HERE = import.meta.dirname;
const RUNTIME_STAGES_DIR = join(__HERE, '..', '..', 'data', 'prompts', 'stages');
const SAMPLE_STAGES_DIR = join(__HERE, '..', '..', 'data.reference', 'prompts', 'stages');
const loadStage = async (stageName) => {
  const filename = `${stageName}.md`;
  const runtimeTemplate = await readFile(join(RUNTIME_STAGES_DIR, filename), 'utf-8').catch((err) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  const stagesDir = runtimeTemplate === null ? SAMPLE_STAGES_DIR : RUNTIME_STAGES_DIR;
  const template = runtimeTemplate ?? await readFile(join(stagesDir, filename), 'utf-8');
  return expandPartials(template, { partialsDir: join(stagesDir, '..', '_partials') });
};

// Mock the prompt-service buildPrompt to render the on-disk template through
// the same engine production uses, without needing a live aiToolkit instance.
vi.mock('./promptService.js', () => ({
  buildPrompt: vi.fn(async (stageName, view) => {
    const template = await loadStage(stageName);
    return applyTemplate(template, view);
  }),
}));

const { buildTreatmentPrompt, buildEvaluatePrompt, buildEvaluateVisionPrompt, buildPlanPrompt, buildVisualCommissionPlanPrompt } = await import('./creativeDirectorPrompts.js');

const baseProject = {
  id: 'cd-1',
  name: 'Test Project',
  aspectRatio: '16:9',
  quality: 'standard',
  modelId: 'ltx-video',
  targetDurationSeconds: 30,
  styleSpec: 'neon noir',
  collectionId: 'col-1',
  startingImageFile: null,
  userStory: null,
  treatment: { scenes: [{}, {}, {}] },
};

const baseScene = {
  sceneId: 'scene-2',
  order: 1,
  intent: 'archway opens to reveal city',
  prompt: 'long shot, archway opens',
  durationSeconds: 5,
  useContinuationFromPrior: false,
  retryCount: 0,
  renderedJobId: 'job-abc-123',
};

beforeEach(() => {
  // Templates are loaded fresh from disk — no state to reset.
});

describe('buildPlanPrompt — locked render settings', () => {
  const planProject = { ...baseProject, aspectRatio: '9:16', quality: 'high', directive: { goal: 'make a surreal clip', deliverables: [], constraints: {} } };
  const toolSpecs = [{ type: 'function', function: { name: 'media_enqueueVideoJob', description: 'render', parameters: { type: 'object' } } }];

  it('surfaces the project preset (9:16 → 432×768) so the planner stops guessing dimensions', async () => {
    const out = await buildPlanPrompt(planProject, { toolSpecs });
    expect(out).toContain('## Locked render settings');
    expect(out).toContain('**9:16** (432×768)');
    expect(out).toContain('**high** quality');
    // Instructs the planner not to author the enforced params.
    expect(out).toContain('Do not set or override backend, model, aspect ratio, width, height, FPS, frame count, steps');
  });
});

describe('buildPlanPrompt — a length left to the Creative Director', () => {
  const plan = (durationMode, over, options) => buildPlanPrompt({
    ...baseProject, targetDurationSeconds: 10, ...over,
    directive: { goal: 'a drifting city', deliverables: [], constraints: { targetAbility: 'music-video', generation: { durationMode, targetDurationSeconds: 10 } } },
  }, { toolSpecs: [], ...options });

  it('names what the renderer can make instead of a ten-second target', async () => {
    const out = await plan('auto');
    expect(out).toContain('one clip of 5 to 42 seconds');
    expect(out).toContain('the same length as `durationSec`');
    expect(out).not.toMatch(/target ~|"targetDurationSeconds"/);
    expect(out).not.toMatch(/{{[#/^]?render/);
  });

  it.each([
    ['grok', '6 to 10 seconds'],
    ['google', '6 to 8 seconds'],
    ['gemini', '10 seconds, the only length it has'],
  ])('offers %s, which costs money, no clip above ten seconds', async (videoBackend, range) => {
    expect(await plan('auto', {}, { videoBackend })).toContain(`one clip of ${range}`);
  });

  // This machine's default model does not render these, so its name and frame counts are not theirs.
  it.each(CLOUD_VIDEO_GEN_MODES)('names the renderer of %s, not the local model of the project', async (videoBackend) => {
    const out = await plan('auto', { modelId: 'minimax_h3_8bit' }, { videoBackend });
    expect(out).toMatch(new RegExp(`using \\*\\*.*${GENERATION_MODE_LABELS[videoBackend].replace('.', '\\.')}\\*\\*`));
    expect(out).not.toMatch(/minimax_h3|frameCounts/);
    expect(out).toContain('"clipSeconds":[');
  });

  it('keeps the target of a set length', async () => {
    const out = await plan('manual');
    expect(out).toContain('target ~10s');
    expect(out).not.toContain('left the length to you');
  });
});

// The agent's PATCH target must stay a token: buildAgentPrompt expands it at
// spawn time to the loopback origin that actually speaks HTTP on this install
// (the mirror when :5555 is TLS-only), which a load-time URL cannot know (#12405).
describe('Creative Director stage prompts — API write-back', () => {
  it.each([
    ['treatment', () => buildTreatmentPrompt(baseProject), '/api/creative-director/cd-1/treatment'],
    ['plan', () => buildPlanPrompt(baseProject, { toolSpecs: [] }), '/api/creative-director/cd-1/plan'],
    ['evaluate', () => buildEvaluatePrompt(baseProject, baseScene), '/api/creative-director/cd-1/scene/scene-2'],
  ])('%s documents authenticated write-back using {portosApiUrl}', async (_stage, render, path) => {
    const out = await render();
    expect(out).toContain(`PATCH {portosApiUrl}${path}\nAuthorization: Bearer $PORTOS_API_TOKEN`);
    expect(out).toContain('`401 AUTH_REQUIRED` means you should check for a missing, invalid, or expired token');
    if (path.endsWith('/scene/scene-2')) {
      expect(out).toContain('POST {portosApiUrl}/api/media/collections/col-1/items\nAuthorization: Bearer $PORTOS_API_TOKEN');
    }
    expect(out).not.toMatch(/https?:\/\/localhost:5555/);
  });
});

describe('buildTreatmentPrompt — template-rendered output', () => {
  it('tells the Video writer the pinned model’s clip lengths and maximum shot length', async () => {
    const out = await buildTreatmentPrompt({ ...baseProject, workspace: 'video', renderBackend: { video: { mode: 'google' } } });
    expect(out).toContain('{"minSeconds":1,"maxSeconds":8,"renderedClipSeconds":[4,6,8]}');
  });

  it('passes resolved Video source descriptions and the matching revision in the treatment output contract', async () => {
    const revision = 'a'.repeat(32);
    const out = await buildTreatmentPrompt({ ...baseProject, workspace: 'video', videoPlanningContext: { revision }, resolvedVideoSources: [{ kind: 'universe', id: 'example-universe', summary: { canon: 'The traveler wears a silver cloak.' } }] });
    expect(out).toContain('The traveler wears a silver cloak.');
    expect(out).toContain(`"sourceContextRevision": "${revision}"`);
    expect(out).toContain('changed or deleted sources require planning again');
  });
  it('renders project header and resolves aspect/quality dimensions', async () => {
    const out = await buildTreatmentPrompt(baseProject);
    expect(out).toContain('# Creative Director — Treatment task');
    expect(out).toContain('"Test Project" (id: cd-1)');
    // Aspect dims come from ASPECT_PRESETS['16:9'] = 768×432.
    expect(out).toContain('Aspect ratio: 16:9 (768×432)');
    // Quality dims from QUALITY_PRESETS.standard = { steps: 20, guidance: 3, fps: 24 }.
    expect(out).toContain('Quality: standard (20 denoising steps, guidance 3, 24fps)');
    expect(out).toContain('Target episode duration: 30s (~1 min)');
  });

  it('uses the "Story" branch when no userStory provided', async () => {
    const out = await buildTreatmentPrompt(baseProject);
    expect(out).toContain('## Story');
    expect(out).toContain('The user did not supply a story');
    expect(out).not.toContain('## User-supplied story');
  });

  it('uses the "User-supplied story" branch when userStory is set', async () => {
    const out = await buildTreatmentPrompt({ ...baseProject, userStory: 'A heist on Mars.' });
    expect(out).toContain('## User-supplied story');
    expect(out).toContain('A heist on Mars.');
    expect(out).not.toContain('The user did not supply a story');
  });

  it('renders sourceImageFile literal as JSON null when no starting image', async () => {
    const out = await buildTreatmentPrompt(baseProject);
    expect(out).toContain('"sourceImageFile": null');
  });

  it('renders sourceImageFile literal as a quoted filename when starting image is set', async () => {
    const out = await buildTreatmentPrompt({ ...baseProject, startingImageFile: 'hero.png' });
    expect(out).toContain('"sourceImageFile": "hero.png"');
    expect(out).toContain('Starting image: /data/images/hero.png');
  });

  it('hides the Cast section + per-scene cast field when no cast is seeded (#1808)', async () => {
    const out = await buildTreatmentPrompt(baseProject);
    expect(out).not.toContain('## Cast & ingredients');
    expect(out).not.toContain('"cast"');
  });

  it('renders the Cast section + per-scene cast field when ingredients are seeded (#1808)', async () => {
    const out = await buildTreatmentPrompt({
      ...baseProject,
      cast: [
        { ingredientId: 'cat-c', name: 'Mara', type: 'character', role: 'cast', summary: 'A tall figure in a grey coat.' },
        { ingredientId: 'cat-p', name: 'The Spire', type: 'place', role: 'location' },
      ],
    });
    expect(out).toContain('## Cast & ingredients');
    // Member lines render name, type · role, id, and the optional summary.
    expect(out).toContain('**Mara** (character · cast, id `cat-c`): A tall figure in a grey coat.');
    // No summary → the `{{#summary}}` block stays empty (no trailing colon).
    expect(out).toContain('**The Spire** (place · location, id `cat-p`)');
    expect(out).not.toContain('**The Spire** (place · location, id `cat-p`):');
    // The header + intro render exactly once, not per member.
    expect(out.match(/## Cast & ingredients/g)).toHaveLength(1);
    // The per-scene cast field appears in the JSON output contract.
    expect(out).toContain('"cast": [{ "ingredientId":');
  });
});

describe('buildEvaluatePrompt — multi-frame sampling', () => {
  it('lists every sampled frame with timeline-position tags when frames are present', async () => {
    const scene = {
      ...baseScene,
      evaluationFrames: [
        'job-abc-123-f1.jpg',
        'job-abc-123-f2.jpg',
        'job-abc-123-f3.jpg',
        'job-abc-123-f4.jpg',
        'job-abc-123-f5.jpg',
      ],
    };
    const out = await buildEvaluatePrompt(baseProject, scene);
    for (const f of scene.evaluationFrames) {
      expect(out).toContain(`/data/video-thumbnails/${f}`);
    }
    expect(out).toContain('start (0%)');
    expect(out).toContain('end (~100%)');
    expect(out).toContain('~50% through');
    expect(out).toContain('Read EACH ONE');
    expect(out).toContain('Read every sampled frame');
    expect(out).toContain('Intent that arrives late still counts as delivered');
  });

  it('falls back to the single thumbnail line when no frames were extracted', async () => {
    const scene = { ...baseScene, evaluationFrames: [] };
    const out = await buildEvaluatePrompt(baseProject, scene);
    expect(out).toContain(`/data/video-thumbnails/${scene.renderedJobId}.jpg`);
    expect(out).toContain('Read the thumbnail using your vision capability');
    expect(out).not.toContain('Read EACH ONE');
  });

  it('falls back when evaluationFrames is missing entirely (legacy projects)', async () => {
    const scene = { ...baseScene };
    delete scene.evaluationFrames;
    const out = await buildEvaluatePrompt(baseProject, scene);
    expect(out).toContain(`/data/video-thumbnails/${scene.renderedJobId}.jpg`);
    expect(out).not.toContain('Sampled frames across the timeline');
  });
});

describe('buildEvaluatePrompt — scene metadata', () => {
  it('includes scene position label, retry budget, and quote-escaped prompt', async () => {
    const scene = {
      ...baseScene,
      evaluationFrames: [],
      retryCount: 1,
      prompt: 'a "smart" prompt with quotes',
    };
    const out = await buildEvaluatePrompt(baseProject, scene);
    expect(out).toContain('Scene id: `scene-2` (2/3)');
    expect(out).toContain('Retry count: 1 (max 3)');
    // promptJson view value is JSON.stringify so embedded quotes are escaped.
    expect(out).toContain('"a \\"smart\\" prompt with quotes"');
    expect(out).toContain('"retryCount": 2');
  });

  it('reports text-to-video strategy when no continuation and no source image', async () => {
    const out = await buildEvaluatePrompt(baseProject, { ...baseScene, evaluationFrames: [] });
    expect(out).toContain('Strategy: text-to-video');
  });

  it('reports continuation strategy when useContinuationFromPrior is true', async () => {
    const out = await buildEvaluatePrompt(baseProject, {
      ...baseScene,
      evaluationFrames: [],
      useContinuationFromPrior: true,
    });
    expect(out).toContain('Strategy: continued from prior scene last-frame');
  });

  it('reports seeded-image strategy when sourceImageFile is set', async () => {
    const out = await buildEvaluatePrompt(baseProject, {
      ...baseScene,
      evaluationFrames: [],
      sourceImageFile: 'hero.png',
    });
    expect(out).toContain('Strategy: seeded from image `hero.png`');
  });
});

describe('evaluate prompts — scene retry limit', () => {
  const video = (maxRetries) => ({ ...baseProject, workspace: 'video', videoExecution: { limits: { maxRetries } } });

  it.each([
    ['a Video project on its last allowed attempt', video(1), 1, 1, false],
    ['a Video project that allows no retry', video(0), 0, 0, false],
    ['a Video project with a retry to spare', video(1), 0, 1, true],
    ['another project before its third retry', baseProject, 2, 3, true],
    ['another project after its third retry', baseProject, 3, 3, false],
  ])('both follow the limit for %s', async (_label, project, retryCount, limit, retriesLeft) => {
    const scene = { ...baseScene, retryCount };
    const agent = await buildEvaluatePrompt(project, scene);
    const vision = buildEvaluateVisionPrompt(project, scene, 1);

    expect(agent).toContain(`Retry count: ${retryCount} (max ${limit})`);
    expect(agent.includes(`retries are still available** (\`retryCount < ${limit}\`)`)).toBe(retriesLeft);
    expect(agent.includes('"prompt": "<refined render prompt>"')).toBe(retriesLeft);
    expect(agent.includes(`retries are exhausted** (\`retryCount >= ${limit}\``)).toBe(!retriesLeft);
    expect(agent.includes('"status": "failed"')).toBe(!retriesLeft);
    expect(agent).not.toMatch(/{{[#/^]?[a-zA-Z]/);

    expect(vision).toContain(`Attempt: ${retryCount + 1} of ${limit + 1} (${retriesLeft ? 'a retry is still available' : 'this is the final attempt'}`);
    expect(vision.includes('"refinedPrompt"')).toBe(retriesLeft);
  });
});

describe('buildEvaluatePrompt — imageStrength surfacing', () => {
  it('shows the explicit imageStrength when the scene has one set', async () => {
    const out = await buildEvaluatePrompt(baseProject, {
      ...baseScene,
      evaluationFrames: [],
      imageStrength: 0.6,
    });
    expect(out).toContain('Image strength: 0.6');
    expect(out).not.toContain('Image strength: default');
  });

  it('falls back to "default" wording when imageStrength is unset', async () => {
    const out = await buildEvaluatePrompt(baseProject, {
      ...baseScene,
      evaluationFrames: [],
    });
    expect(out).toContain('Image strength: default');
  });

  it('treats null imageStrength like unset (use defaults)', async () => {
    const out = await buildEvaluatePrompt(baseProject, {
      ...baseScene,
      evaluationFrames: [],
      imageStrength: null,
    });
    expect(out).toContain('Image strength: default');
  });
});

describe('negative prompts on a backend that takes none', () => {
  it.each([['gemini', 'Gemini'], ['reactor', 'Reactor.inc']])('tells the treatment writer to omit it on %s', async (videoBackend, label) => {
    const prompt = await buildTreatmentPrompt(baseProject, { videoBackend });
    expect(prompt).toContain(`(${label}) has no negative-prompt field`);
    expect(prompt).not.toContain('"negativePrompt": "<optional>"');
    expect(prompt).toMatch(/"prompt": "<full render prompt with style spec inlined>",\n {6}"durationSeconds": 5,/);
    expect(prompt).not.toMatch(/{{[#/^]?[a-zA-Z]/);
  });

  it('keeps the option in treatment prompts for local and fal', async () => {
    for (const other of [await buildTreatmentPrompt(baseProject), await buildTreatmentPrompt(baseProject, { videoBackend: 'fal' })]) {
      expect(other).not.toContain('has no negative-prompt field');
      expect(other).toMatch(/"negativePrompt": "<optional>",\n {6}"durationSeconds": 5,/);
    }
  });

  it.each(['gemini', 'reactor'])('tells the planner to omit it on %s', async (videoBackend) => {
    const prompt = await buildPlanPrompt({ ...baseProject, aspectRatio: '9:16' }, { toolSpecs: [], videoBackend });
    expect(prompt).toContain('Do NOT set `negativePrompt`');
    expect(prompt).not.toContain('You may also set `negativePrompt`');
  });

  it('tells the planner how long a Reactor prompt may be', async () => {
    expect(await buildPlanPrompt({ ...baseProject, aspectRatio: '9:16' }, { toolSpecs: [], videoBackend: 'reactor' })).toContain('"promptMaxChars":800');
  });

  it('keeps the option in local plan prompts', async () => {
    expect(await buildPlanPrompt({ ...baseProject, aspectRatio: '9:16' }, { toolSpecs: [] })).toContain('You may also set `negativePrompt`');
  });
});

describe('standalone Video treatment planning', () => {
  it('requires an exact timed script and preserves revision context without authorizing renders', async () => {
    const project = {
      ...baseProject, workspace: 'video', targetDurationSeconds: 120,
      renderBackend: { video: { mode: 'reactor' } },
      videoDraft: { durationRange: { min: 60, max: 180 }, sources: [{ kind: 'universe', id: 'example-universe', revision: 'rev-2' }] },
      treatment: { script: 'A visitor returns.', scenes: [{ sceneId: 'scene-retained', order: 0 }], artifact: { scriptId: 'script-example', revision: 2 } },
    };
    const out = await buildTreatmentPrompt(project);
    expect(out).toContain('exactly 120 seconds');
    expect(out).toContain('"script": "<complete production script>"');
    expect(out).toContain('"minSeconds":5.167');
    expect(out).toContain('"maxPromptCharacters":800');
    expect(out).toContain('"sceneId":"scene-retained"');
    expect(out).toContain('"scriptId":"script-example"');
    expect(out).toContain('"revision":"rev-2"');
    expect(out).toContain('Do not start production');
    expect(out).not.toContain('produce fewer scenes');
    expect(out).not.toContain('automatically begin rendering');
    expect(out).not.toMatch(/{{[#/^]?[a-zA-Z]/);
  });

  it('distinguishes pinned Grok durations from unresolved inherited capabilities', async () => {
    const project = { ...baseProject, workspace: 'video' };
    const grok = await buildTreatmentPrompt({ ...project, renderBackend: { video: { mode: 'grok' } } });
    expect(grok).toContain('"durationSeconds":[6,10,15]');
    const gemini = await buildTreatmentPrompt({ ...project, renderBackend: { video: { mode: 'gemini' } } }, { videoBackend: 'gemini' });
    expect(gemini).toContain('"maxSeconds":10,"aspectRatios":["16:9","9:16"]}');
    expect(gemini).toContain('(Gemini) has no negative-prompt field');
    const inherited = await buildTreatmentPrompt(project);
    expect(inherited).toContain('"backendCompatibility":"unresolved"');
    expect(inherited).toContain('source record IDs are not image filenames');
  });
});

describe('visual commission data-only prompts', () => {
  it('names the exact deck cards that still need art', async () => {
    const project = { ...baseProject, directive: { goal: 'Nautical', constraints: { targetAbility: 'image', generation: { imageCount: 2 } } },
      commissionProduction: { destination: 'playing', subjects: [] }, plan: { steps: [{ stepId: 'render-1', status: 'done' }] } };
    const { prompt } = await buildVisualCommissionPlanPrompt(project, { toolName: 'media_enqueueImageJob', remaining: 1, prior: [] });
    expect(prompt).toContain('Two of Spades');
    expect(prompt).not.toContain('Ace of Spades');
  });

  it('asks for a screenplay draft and first frame grounded in the selected universe and cast', async () => {
    const project = { ...baseProject, directive: { goal: 'A crossing', constraints: { targetAbility: 'video' } },
      commissionProduction: { destination: 'film', openingFrame: true, subjects: [{ name: 'Keeper', type: 'character' }],
        universeName: 'Islands', canon: 'Ships fly.' } };
    const { prompt } = await buildVisualCommissionPlanPrompt(project, { toolName: 'media_enqueueVideoJob', remaining: 1, prior: [] });
    for (const word of ['projectText', 'screenplay', 'openingPrompt', 'Ships fly.', 'Keeper']) expect(prompt).toContain(word);
    expect(prompt).not.toMatch(/\d+ characters/);
  });

  it('names the prompt limit of the image models the commission picked', async () => {
    const zImage = { mode: 'higgsfield', modelId: 'z-image/turbo' };
    const still = { ...baseProject, renderBackend: { image: zImage }, directive: { goal: 'Go', constraints: { targetAbility: 'image' } } };
    const { prompt: image } = await buildVisualCommissionPlanPrompt(still, { toolName: 'media_enqueueImageJob', remaining: 1, prior: [] });
    expect(image).toContain('"promptMaxChars":800');
    const clip = { ...baseProject, directive: { goal: 'Go', constraints: { targetAbility: 'video' } },
      commissionProduction: { openingFrame: true, references: zImage, subjects: [] } };
    const { prompt: video } = await buildVisualCommissionPlanPrompt(clip, { toolName: 'media_enqueueVideoJob', remaining: 1, prior: [] });
    expect(video).toContain('Its renderer takes at most 800 characters.');
  });

  it('includes the locked model constraints and creative brief without HTTP, credentials, or agent instructions', async () => {
    const project = { ...baseProject, directive: { goal: 'A changing garden', constraints: { targetAbility: 'video', generation: { durationMode: 'manual' } } } };
    const { prompt, supportsNegativePrompt } = await buildVisualCommissionPlanPrompt(project, { toolName: 'media_enqueueVideoJob', remaining: 1, prior: [], videoBackend: 'gemini', videoModelId: null });
    expect(prompt).toContain('A changing garden');
    expect(prompt).toContain('media_enqueueVideoJob');
    expect(prompt).toContain('Do not include negativePrompt');
    expect(supportsNegativePrompt).toBe(false);
    expect(prompt).not.toMatch(/PORTOS_API_TOKEN|PATCH \/api|Authorization: Bearer/);
  });
});
