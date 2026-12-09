import { describe, expect, it, vi } from 'vitest';

const providers = vi.hoisted(() => ({
  getProviderById: vi.fn(async () => ({
    id: 'claude-code',
    name: 'Claude Code',
    type: 'cli',
    command: 'claude',
    enabled: true,
    timeout: 300_000,
  })),
}));

const runner = vi.hoisted(() => ({
  assertProvider: vi.fn(),
  assertVisionRunUsedImages: vi.fn(),
  runPromptThroughProvider: vi.fn(async () => ({
    text: JSON.stringify({
      feels: 'dense dusk',
      rules: ['ground covers 60% of the frame', 'horizon sits in the lower 30%', 'grain stays under 8%'],
      avoid: ['pure white'],
      signature: 'a low horizon',
      application: 'a desk called CORE',
      roles: ['ground', 'ink'],
      tokens: {
        ground: '#1a1a1c', surface: '#1a1a1c', ink: '#c8c4b8', inkSoft: '#1a1a1c', line: '#1a1a1c', accent: '#c8c4b8', font: 'mono', radius: '2px',
      },
      css: '.shell { display: grid; }',
      regions: [
        { id: 'palette', name: 'Palette · phosphor', w: 640, html: '<div class="strip">ground</div>' },
        { id: 'fonts', name: 'Fonts · mono', w: 640, html: '<div>Aa</div>' },
        { id: 'type', name: 'Type scale · readout', w: 640, html: '<p>Ready</p>' },
        { id: 'signature', name: 'Signature · bezel', w: 880, html: '<div class="bezel">glass</div>' },
        { id: 'widget', name: 'Widget · command row', w: 420, html: '<div class="prompt">ready</div>' },
        { id: 'application', name: 'Application · CORE', w: 960, html: '<div class="shell"><nav class="nav"><span>CORE</span></nav><main class="screen"><p>ready</p></main></div>' },
      ],
    }),
    provider: { id: 'claude-code', type: 'cli' },
    model: 'claude-opus-4-6',
  })),
}));

vi.mock('../provider/providers.js', () => providers);
vi.mock('../promptRunner.js', () => runner);

const { extractBoardTaste } = await import('./extractTaste.js');

describe('extractBoardTaste run timeout', () => {
  it('runs without a total-runtime cap on CLI/TUI while keeping the API stall bound', async () => {
    await extractBoardTaste({
      board: { id: 'board-123', name: 'Terminal core', description: 'CRT phosphor', items: [] },
      providerId: 'claude-code',
      measure: async () => ({
        palette: [{ hex: '#1a1a1c', share: 0.6 }, { hex: '#c8c4b8', share: 0.2 }],
        measured: true,
        sampledItemCount: 2,
        sourceItemIds: ['a', 'b'],
      }),
    });

    const [{ source, timeout, absoluteTimeoutMs, maxTokens, outputReserveTokens }] = runner.runPromptThroughProvider.mock.calls.at(-1);
    expect({ source, absoluteTimeoutMs, maxTokens, outputReserveTokens }).toEqual({
      source: 'mood-board-extract-taste',
      absoluteTimeoutMs: 0,
      maxTokens: undefined,
      outputReserveTokens: undefined,
    });
    expect(typeof timeout).toBe('function');
    expect(timeout({ type: 'cli', timeout: 300_000 })).toBe(0);
    expect(timeout({ type: 'tui', timeout: 300_000 })).toBe(0);
    expect(timeout({ type: 'api', timeout: 60_000 })).toBe(180_000);
    expect(timeout({ type: 'api', timeout: 600_000 })).toBe(600_000);
  });
});
