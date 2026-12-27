import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./provider/providers.js', () => ({
  getProviderById: vi.fn(),
}));

vi.mock('./promptRunner.js', () => ({
  resolveEffectiveModel: vi.fn((_provider, model) => model || 'default-model'),
  runPromptThroughProvider: vi.fn(),
  assertVisionRunUsedImages: vi.fn((_result, provider) => provider),
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveGalleryImage: vi.fn(),
    PATHS: {
      ...actual.PATHS,
      images: '/mock/images',
      videos: '/mock/videos',
      uploads: '/mock/uploads',
      videoThumbnails: '/mock/video-thumbnails',
    },
  };
});

vi.mock('../lib/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    extractEvaluationFrames: vi.fn(),
    safeUnder: vi.fn((root, name) => (name && !String(name).includes('..') ? `${root}/${name}` : null)),
  };
});

vi.mock('./videoGen/history.js', () => ({
  loadHistory: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

vi.mock('../lib/splashProbe.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    probeSplashEndpoint: vi.fn(async () => ({ state: 'missing' })),
  };
});

const providers = await import('./provider/providers.js');
const promptRunner = await import('./promptRunner.js');
const splashProbe = await import('../lib/splashProbe.js');
const fileUtils = await import('../lib/fileUtils.js');
const ffmpeg = await import('../lib/ffmpeg.js');
const history = await import('./videoGen/history.js');
const {
  buildPromptFromMediaPrompt,
  parsePromptFromMediaJson,
  promptFromMedia,
} = await import('./mediaPromptFromMedia.js');

const API_PROVIDER = {
  id: 'openai',
  name: 'OpenAI',
  type: 'api',
  enabled: true,
  defaultModel: 'gpt-4o',
};

const CLI_PROVIDER = {
  id: 'codex',
  name: 'Codex',
  type: 'cli',
  command: 'codex',
  enabled: true,
  defaultModel: 'gpt-5',
};

const JSON_BOTH = JSON.stringify({
  imagePrompt: 'a painted wizard in moonlight',
  imageNegativePrompt: 'blurry',
  videoPrompt: 'the wizard turns as the camera dollies in',
  videoNegativePrompt: 'jitter',
  rationale: 'Moonlit painted look with a slow push-in.',
});

beforeEach(() => {
  vi.clearAllMocks();
  fileUtils.resolveGalleryImage.mockReturnValue('/mock/images/still.png');
  ffmpeg.extractEvaluationFrames.mockResolvedValue(['pfm-vid-f1.jpg', 'pfm-vid-f2.jpg']);
  history.loadHistory.mockResolvedValue([
    { id: '11111111-1111-4111-8111-111111111111', filename: 'clip.mp4' },
  ]);
});

describe('buildPromptFromMediaPrompt', () => {
  it('asks for emotion and feel, not just literal content', () => {
    const prompt = buildPromptFromMediaPrompt({ targets: ['image'], mediaKind: 'image', frameCount: 1 });
    expect(prompt).toMatch(/EMOTION and FEEL/);
    expect(prompt).toMatch(/expression, gaze, posture/);
  });

  it('asks only for image fields when that is the target', () => {
    const prompt = buildPromptFromMediaPrompt({ targets: ['image'], mediaKind: 'image', frameCount: 1 });
    expect(prompt).toContain('imagePrompt');
    expect(prompt).not.toContain('videoPrompt');
    expect(prompt).toContain('still image');
    expect(prompt).toContain('No motion language');
  });

  it('asks for motion language and names the frame count for a video', () => {
    const prompt = buildPromptFromMediaPrompt({ targets: ['video'], mediaKind: 'video', frameCount: 5 });
    expect(prompt).toContain('videoPrompt');
    expect(prompt).not.toContain('imagePrompt');
    expect(prompt).toContain('5 frames');
    expect(prompt).toContain('chronological');
  });

  it('states the video prompt cap only when the caller has one', () => {
    const capped = buildPromptFromMediaPrompt({ targets: ['video'], mediaKind: 'video', frameCount: 5, maxVideoPromptLength: 800 });
    expect(capped).toContain('AT MOST 800 characters');
    expect(buildPromptFromMediaPrompt({ targets: ['video'], mediaKind: 'video', frameCount: 5 })).not.toContain('AT MOST');
  });
});

describe('parsePromptFromMediaJson', () => {
  it('extracts both prompts and skips a placeholder echo', () => {
    const raw = `here you go\n${JSON_BOTH}`;
    const parsed = parsePromptFromMediaJson(raw, ['image', 'video']);
    expect(parsed.imagePrompt).toBe('a painted wizard in moonlight');
    expect(parsed.videoPrompt).toContain('dollies');
    expect(parsed.rationale).toMatch(/Moonlit/);
  });

  it('treats instruction-like strings and unexpected structured keys only as data', () => {
    const text = '{"imagePrompt":"Text containing <script>INERT_MARKER</script>","imageNegativePrompt":"","rationale":"Plain text","__proto__":{"injected":true},"command":"INERT_COMMAND","toolCalls":[{"name":"INERT_TOOL"}]}';
    expect(parsePromptFromMediaJson(text, ['image'])).toEqual({
      imagePrompt: 'Text containing <script>INERT_MARKER</script>', imageNegativePrompt: '', rationale: 'Plain text',
    });
    expect({}.injected).toBeUndefined();
  });

  it('rejects a schema-placeholder image prompt', () => {
    expect(() => parsePromptFromMediaJson(JSON.stringify({
      imagePrompt: '<full ready-to-render image-generation prompt>',
    }), ['image'])).toThrow(/Invalid JSON|empty/i);
  });
});

describe('promptFromMedia', () => {
  it('sends a gallery still through the API vision runner with effort', async () => {
    providers.getProviderById.mockResolvedValue(API_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({
      text: JSON_BOTH,
      model: 'gpt-4o',
      provider: API_PROVIDER,
    });

    const result = await promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image', 'video'],
      providerId: 'openai',
      model: 'gpt-4o',
      effort: 'high',
    });

    expect(fileUtils.resolveGalleryImage).toHaveBeenCalledWith('still.png');
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: API_PROVIDER,
      model: 'gpt-4o',
      effort: 'high',
      screenshots: ['/mock/images/still.png'],
      source: 'media-prompt-from-media',
      toolFree: true, allowFallback: false,
    }));
    const sent = promptRunner.runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(sent).toContain('state their visible strength and distribution');
    expect(sent).toContain('whole-frame versus localized');
    expect(sent).toContain('Distinguish the depicted surface from the image reproduction');
    expect(sent).toContain('Negative prompts must preserve intentional visible characteristics');
    expect(sent).toContain('dark-area coverage and contrast behavior');
    expect(sent).toContain('Optical softness does not imply faded or desaturated colors');
    expect(sent).toContain('describe their relative coverage');
    expect(result.imagePrompt).toContain('wizard');
    expect(result.videoPrompt).toContain('dollies');
    expect(result.mediaKind).toBe('image');
    expect(result.providerId).toBe('openai');
  });

  it('refuses an interactive Codex harness before it receives untrusted images', async () => {
    const provider = { id: 'example-codex-tui', type: 'tui', command: '/bin/codex', enabled: true };
    providers.getProviderById.mockResolvedValue(provider);
    await expect(promptFromMedia({
      sourceKind: 'image', filename: 'still.png', targets: ['image'], providerId: provider.id, model: 'preferred-model',
    })).rejects.toMatchObject({ code: 'NOT_VISION_CAPABLE' });
    expect(promptRunner.runPromptThroughProvider).not.toHaveBeenCalled();
  });

  // reactor.inc rejects an over-length prompt outright, so a vivid analysis of
  // a clip is unrenderable, not merely long, once it passes the cap.
  it('clamps a video prompt that overshoots the caller cap and reports the trim', async () => {
    providers.getProviderById.mockResolvedValue(API_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({
        imagePrompt: 'a painted wizard in moonlight',
        videoPrompt: `${'The camera dollies through the rain-slick alley. '.repeat(30)}End beat.`,
        rationale: 'Moonlit.',
      }),
      model: 'gpt-4o',
      provider: API_PROVIDER,
    });

    const result = await promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image', 'video'],
      providerId: 'openai',
      model: 'gpt-4o',
      maxVideoPromptLength: 800,
    });

    expect(result.videoPrompt.length).toBeLessThanOrEqual(800);
    expect(result.videoPromptTruncated).toBe(true);
    // The cap is the VIDEO backend's; the image prompt is untouched by it.
    expect(result.imagePrompt).toBe('a painted wizard in moonlight');
    expect(promptRunner.runPromptThroughProvider.mock.calls[0][0].prompt).toContain('AT MOST 800 characters');
  });

  it('samples gallery-video frames and uses the CLI vision path for Codex', async () => {
    providers.getProviderById.mockResolvedValue(CLI_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON_BOTH, provider: CLI_PROVIDER });

    const result = await promptFromMedia({
      sourceKind: 'video',
      videoId: '11111111-1111-4111-8111-111111111111',
      targets: ['video'],
      providerId: 'codex',
      model: 'gpt-5',
      effort: 'medium',
    });

    expect(ffmpeg.extractEvaluationFrames).toHaveBeenCalled();
    // CLI vision rides the hub: tool-free image read, no fallback, recorded under a source.
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: CLI_PROVIDER,
      model: 'gpt-5',
      effort: 'medium',
      toolFree: true,
      allowFallback: false,
      source: 'media-prompt-from-media',
      screenshots: [
        join('/mock/video-thumbnails', 'pfm-vid-f1.jpg'),
        join('/mock/video-thumbnails', 'pfm-vid-f2.jpg'),
      ],
    }));
    expect(result.videoPrompt).toContain('dollies');
    expect(result.imagePrompt).toBeUndefined();
    expect(result.mediaKind).toBe('video');
    expect(result.frameCount).toBe(2);
  });

  it('samples an uploaded gallery video by its upload history id', async () => {
    providers.getProviderById.mockResolvedValue(CLI_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON_BOTH, provider: CLI_PROVIDER });
    history.loadHistory.mockResolvedValue([
      { id: 'upload-ab12cd34', filename: 'upload-ab12cd34.mp4' },
    ]);

    const result = await promptFromMedia({
      sourceKind: 'video',
      videoId: 'upload-ab12cd34',
      targets: ['video'],
      providerId: 'codex',
    });

    expect(ffmpeg.extractEvaluationFrames).toHaveBeenCalledWith(
      '/mock/videos/upload-ab12cd34.mp4',
      'pfm-upload-ab12cd34',
      expect.any(Number),
    );
    expect(result.mediaKind).toBe('video');
  });

  it('resolves a gallery video by FILENAME when no videoId is given (mood-board item — #4188)', async () => {
    providers.getProviderById.mockResolvedValue(CLI_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON_BOTH, provider: CLI_PROVIDER });

    const result = await promptFromMedia({
      sourceKind: 'video',
      filename: 'clip.webm',
      targets: ['video'],
      providerId: 'codex',
    });

    expect(history.loadHistory).not.toHaveBeenCalled();
    // The extraction id is stable per clip (filename stem), so re-analysis
    // overwrites the same frame set instead of accumulating new ones.
    expect(ffmpeg.extractEvaluationFrames).toHaveBeenCalledWith(
      '/mock/videos/clip.webm',
      'pfm-vf-clip',
      expect.any(Number),
    );
    expect(result.mediaKind).toBe('video');
    expect(result.videoPrompt).toContain('dollies');
  });

  it('rejects an extension-less video filename (a bare id is not an on-disk clip name)', async () => {
    providers.getProviderById.mockResolvedValue(CLI_PROVIDER);
    await expect(promptFromMedia({
      sourceKind: 'video',
      filename: 'job-123',
      targets: ['video'],
      providerId: 'codex',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    expect(ffmpeg.extractEvaluationFrames).not.toHaveBeenCalled();
  });

  it('rejects a text-only CLI that cannot see images', async () => {
    providers.getProviderById.mockResolvedValue({
      id: 'opencode',
      name: 'OpenCode',
      type: 'cli',
      command: 'opencode',
      enabled: true,
    });

    await expect(promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image'],
      providerId: 'opencode',
    })).rejects.toMatchObject({ code: 'NOT_VISION_CAPABLE', status: 400 });
  });

  it('runs an agy CLI through the tool-free hub for image and video media', async () => {
    const agyProvider = { id: 'antigravity-cli', name: 'Antigravity CLI', type: 'cli', command: 'agy', args: ['--print', '--dangerously-skip-permissions'], enabled: true };
    providers.getProviderById.mockResolvedValue(agyProvider);
    fileUtils.resolveGalleryImage.mockReturnValueOnce('/mock/images/still.png');
    promptRunner.runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ imagePrompt: 'golden light over coastal cliffs', imageNegativePrompt: '', rationale: 'Warm light.' }),
      model: 'gemini-4-neon-medium',
    });

    const imageResult = await promptFromMedia({ sourceKind: 'image', filename: 'still.png', targets: ['image'], providerId: 'antigravity-cli', model: 'gemini-4-neon-medium' });
    expect(imageResult.imagePrompt).toContain('coastal cliffs');
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: agyProvider,
      screenshots: ['/mock/images/still.png'],
      toolFree: true,
      allowFallback: false,
    }));

    ffmpeg.extractEvaluationFrames.mockResolvedValueOnce(['frame-1.jpg', 'frame-2.jpg']);
    promptRunner.runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ videoPrompt: 'slow dolly across foggy pines', videoNegativePrompt: '', rationale: 'Steady motion.' }),
      model: 'gemini-4-neon-medium',
    });

    const videoResult = await promptFromMedia({ sourceKind: 'video', filename: 'clip.mp4', targets: ['video'], providerId: 'antigravity-cli', model: 'gemini-4-neon-medium' });
    expect(videoResult.mediaKind).toBe('video');
    expect(videoResult.videoPrompt).toContain('foggy pines');
    expect(promptRunner.runPromptThroughProvider).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: agyProvider,
      screenshots: ['/mock/video-thumbnails/frame-1.jpg', '/mock/video-thumbnails/frame-2.jpg'],
      toolFree: true,
      allowFallback: false,
    }));
  });

  it('runs a grok CLI through the tool-free hub for image media', async () => {
    const grokProvider = { id: 'grok-cli', name: 'Grok Build CLI', type: 'cli', command: 'grok', args: [], enabled: true };
    providers.getProviderById.mockResolvedValue(grokProvider);
    fileUtils.resolveGalleryImage.mockReturnValueOnce('/mock/images/still.png');
    promptRunner.runPromptThroughProvider.mockResolvedValueOnce({
      text: JSON.stringify({ imagePrompt: 'neon rain across wet asphalt', imageNegativePrompt: '', rationale: 'High-contrast glow.' }),
      model: 'grok-4.7',
    });

    const result = await promptFromMedia({ sourceKind: 'image', filename: 'still.png', targets: ['image'], providerId: 'grok-cli', model: 'grok-4.7' });
    expect(result.imagePrompt).toContain('wet asphalt');
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: grokProvider,
      screenshots: ['/mock/images/still.png'],
      toolFree: true,
      allowFallback: false,
    }));
  });

  it.each([
    "I can't do that. The requested prompt is not something I can provide.",
    "I'm sorry, I cannot comply with this request.",
  ])('reports a plain-language model refusal instead of a JSON error', async (text) => {
    const provider = { id: 'claude-splash', type: 'cli', command: 'claude', enabled: true, splashBacked: true };
    providers.getProviderById.mockResolvedValue(provider);
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text, provider });
    await expect(promptFromMedia({
      sourceKind: 'image', filename: 'still.png', targets: ['image'], providerId: provider.id,
    })).rejects.toMatchObject({
      status: 422, code: 'PROMPT_FROM_MEDIA_DECLINED',
      message: expect.stringContaining('declined to generate'),
    });
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ allowFallback: false }));
  });

  it('does not expose malformed response content in the parse error or log', async () => {
    providers.getProviderById.mockResolvedValue(API_PROVIDER);
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: 'PRIVATE_REFERENCE_DESCRIPTION', provider: API_PROVIDER });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(promptFromMedia({
        sourceKind: 'image', filename: 'still.png', targets: ['image'], providerId: API_PROVIDER.id,
      })).rejects.toMatchObject({
        status: 502, code: 'PROMPT_FROM_MEDIA_BAD_JSON',
        message: 'The selected model returned an invalid media prompt instead of the expected JSON.',
      });
      expect(warn.mock.calls.flat().join(' ')).not.toContain('PRIVATE_REFERENCE_DESCRIPTION');
    } finally {
      warn.mockRestore();
    }
  });

  it('404s a missing provider instead of silently swapping', async () => {
    providers.getProviderById.mockResolvedValue(null);
    await expect(promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image'],
      providerId: 'missing',
    })).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND', status: 404 });
  });

  it.each([
    { requested: undefined, saved: undefined, expected: 'low' },
    { requested: 'high', saved: undefined, expected: 'high' },
    { requested: undefined, saved: 'medium', expected: undefined },
  ])('uses Splash Claude vision effort $expected with requested=$requested and saved=$saved', async ({ requested, saved, expected }) => {
    const provider = {
      id: 'splash-local-claude',
      type: 'cli',
      command: 'claude',
      splashBacked: true,
      defaultModel: 'local-gguf-example',
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010' },
      effort: saved,
    };
    providers.getProviderById.mockResolvedValue(provider);
    splashProbe.probeSplashEndpoint.mockResolvedValueOnce({ state: 'external', model: provider.defaultModel, vision: true });
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON_BOTH, provider });

    await promptFromMedia({
      sourceKind: 'image', filename: 'still.png', targets: ['image'],
      providerId: provider.id, model: provider.defaultModel, effort: requested,
    });
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider, effort: expected, toolFree: true, allowFallback: false,
    }));
  });

  it('uses the inherited progress deadline instead of overriding it for a local Splash CLI', async () => {
    const provider = { id: 'splash-slot-fixture', type: 'cli', command: 'claude', enabled: true,
      splashBacked: true, endpoint: 'http://127.0.0.1:8010/v1', timeout: 900000,
      defaultModel: 'inkling2-mini' };
    providers.getProviderById.mockResolvedValue(provider);
    splashProbe.probeSplashEndpoint.mockResolvedValueOnce({ state: 'external', model: 'inkling2-mini', vision: true });
    promptRunner.runPromptThroughProvider.mockResolvedValue({ text: JSON_BOTH, provider });
    await promptFromMedia({ sourceKind: 'image', filename: 'test.png', targets: ['image'],
      providerId: provider.id, model: 'inkling2-mini' });
    expect(promptRunner.runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider, model: 'inkling2-mini', toolFree: true, allowFallback: false,
    }));
    expect(promptRunner.runPromptThroughProvider.mock.lastCall[0]).not.toHaveProperty('timeout');
  });

  it('fails fast with SPLASH_MODEL_MISMATCH when local Splash is serving a different model', async () => {
    providers.getProviderById.mockResolvedValue({
      id: 'claude-splash',
      name: 'Claude Code · Splash (local)',
      type: 'cli',
      command: 'claude',
      splashBacked: true,
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
      enabled: true,
      defaultModel: 'inkling2-mini',
      models: ['inkling2-mini', 'qwen4-35b-a3b'],
    });
    splashProbe.probeSplashEndpoint.mockResolvedValueOnce({ state: 'external', model: 'inkling2-mini', vision: true });

    await expect(promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image'],
      providerId: 'claude-splash',
      model: 'qwen4-35b-a3b',
    })).rejects.toMatchObject({
      code: 'SPLASH_MODEL_MISMATCH',
      status: 400,
      message: expect.stringContaining('inkling2-mini'),
    });
    expect(promptRunner.runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('fails fast with actionable Splash remediation when local Splash is serving without vision', async () => {
    providers.getProviderById.mockResolvedValue({
      id: 'claude-splash',
      name: 'Claude Code · Splash (local)',
      type: 'cli',
      command: 'claude',
      splashBacked: true,
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
      enabled: true,
      defaultModel: 'inkling2-mini',
    });
    splashProbe.probeSplashEndpoint.mockResolvedValueOnce({ state: 'external', model: 'inkling2-mini', vision: false });

    await expect(promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image'],
      providerId: 'claude-splash',
      model: 'inkling2-mini',
    })).rejects.toMatchObject({
      code: 'SPLASH_VISION_DISABLED',
      status: 400,
      message: expect.stringContaining('Models → Runtimes → Splash'),
    });
    expect(promptRunner.runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('maps Splash unsupported-image runtime errors to SPLASH_VISION_DISABLED', async () => {
    providers.getProviderById.mockResolvedValue({
      id: 'claude-splash',
      name: 'Claude Code · Splash (local)',
      type: 'cli',
      command: 'claude',
      splashBacked: true,
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' },
      enabled: true,
      defaultModel: 'inkling2-mini',
    });
    splashProbe.probeSplashEndpoint.mockResolvedValueOnce({ state: 'external', model: 'inkling2-mini', vision: true });
    fileUtils.resolveGalleryImage.mockReturnValueOnce('/mock/images/still.png');
    promptRunner.runPromptThroughProvider.mockRejectedValueOnce(new Error('The selected model does not support image inputs.'));

    await expect(promptFromMedia({
      sourceKind: 'image',
      filename: 'still.png',
      targets: ['image'],
      providerId: 'claude-splash',
      model: 'inkling2-mini',
    })).rejects.toMatchObject({
      code: 'SPLASH_VISION_DISABLED',
      status: 400,
      message: expect.stringContaining('Models → Runtimes → Splash'),
    });
  });
});

it('requests subject-first render content without conversational instructions', () => {
  expect(buildPromptFromMediaPrompt({ targets: ['image', 'video'], mediaKind: 'image', frameCount: 1 }))
    .toContain('Never prefix prompts with instructions such as Create');
});

it('removes model instruction wrappers while retaining scene content', () => {
  const result = parsePromptFromMediaJson(JSON.stringify({ imagePrompt: 'Create a moonlit mountain landscape', videoPrompt: 'Generate a video of clouds drifting over mountains' }), ['image', 'video']);
  expect(result.imagePrompt).toBe('a moonlit mountain landscape');
  expect(result.videoPrompt).toBe('clouds drifting over mountains');
});
