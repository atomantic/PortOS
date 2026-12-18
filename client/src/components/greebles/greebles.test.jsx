import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { THEME_IDS, getTheme } from '../../themes/portosThemes.js';
import { contrastRatio, parseRgbToken, readGreeblePalette, rgba, toneRgb } from './greebleTheme.js';
import {
  renderGauge,
  renderNetworkTopology,
  renderPressureBank,
  renderRadar,
  renderRelayBank,
  renderRings,
  renderScope,
} from './greebleInstruments.js';
import {
  GreebleGauge,
  GreebleNetworkTopology,
  GreeblePressureBank,
  GreebleRadar,
  GreebleRelayBank,
  GreebleRings,
  GreebleScope,
} from './index.js';

function createMockCtx() {
  const gradient = { addColorStop: vi.fn() };
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
  };
}

function applyThemeTokens(theme) {
  const root = document.documentElement;
  root.setAttribute('data-port-theme', theme.id);
  root.setAttribute('data-port-theme-mode', theme.mode);
  for (const [k, v] of Object.entries(theme.colors || {})) root.style.setProperty(k, v);
  for (const [k, v] of Object.entries(theme.tokens || {})) root.style.setProperty(k, v);
}

function clearThemeTokens() {
  const root = document.documentElement;
  root.removeAttribute('data-port-theme');
  root.removeAttribute('data-port-theme-mode');
  root.removeAttribute('style');
}

describe('greebleTheme', () => {
  afterEach(() => {
    clearThemeTokens();
  });

  it('parses space-separated RGB triplets, hex strings, and falls back safely', () => {
    expect(parseRgbToken('37 99 235', [0, 0, 0])).toEqual([37, 99, 235]);
    expect(parseRgbToken('#ff7b00', [0, 0, 0])).toEqual([255, 123, 0]);
    expect(parseRgbToken('not-a-color', [9, 8, 7])).toEqual([9, 8, 7]);
  });

  it('switches cleanly between dark and paper palettes via mode attribute or luminance fallback', () => {
    document.documentElement.style.setProperty('--port-card', '24 24 28');
    expect(readGreeblePalette().paper).toBe(false);

    document.documentElement.style.setProperty('--port-card', '252 250 245');
    expect(readGreeblePalette().paper).toBe(true);

    document.documentElement.setAttribute('data-port-theme-mode', 'night');
    expect(readGreeblePalette().paper).toBe(false);

    document.documentElement.setAttribute('data-port-theme-mode', 'day');
    expect(readGreeblePalette().paper).toBe(true);
  });

  it('maintains WCAG contrast and valid palette tokens across all 12 PortOS day and night themes', () => {
    expect(THEME_IDS.length).toBeGreaterThanOrEqual(12);
    for (const id of THEME_IDS) {
      clearThemeTokens();
      const theme = getTheme(id);
      applyThemeTokens(theme);
      const palette = readGreeblePalette();

      expect(palette.paper, `${id} paper mode`).toBe(theme.mode === 'day');
      expect(palette.borderAlpha, `${id} borderAlpha`).toBeGreaterThanOrEqual(0.28);
      expect(palette.borderAlpha, `${id} borderAlpha`).toBeLessThanOrEqual(0.92);
      expect(contrastRatio(palette.ink, palette.panelBg), `${id} ink vs panelBg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.accent, palette.panelBg), `${id} accent vs panelBg`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(palette.bright, palette.panelBg), `${id} bright vs panelBg`).toBeGreaterThanOrEqual(3.5);
      expect(contrastRatio(palette.success, palette.panelBg), `${id} success vs panelBg`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(palette.warning, palette.panelBg), `${id} warning vs panelBg`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(palette.error, palette.panelBg), `${id} error vs panelBg`).toBeGreaterThanOrEqual(3);

      // Verify every instrument paints cleanly on this theme's palette.
      const ctx = createMockCtx();
      const frame = { w: 160, h: 72, dpr: 2, palette, t: 0.5, state: {} };
      renderGauge(ctx, frame, { value: 65, warn: 75, critical: 90, label: 'CPU' });
      renderRings(ctx, frame, { rings: [{ value: 40 }, { value: 80 }], active: true });
      renderPressureBank(ctx, frame, { title: 'LOAD', channels: [{ label: 'GPU', ratio: 0.7, active: true }] });
      renderRelayBank(ctx, frame, { title: 'BUS', slots: [{ label: 'A1', state: 'active', pulse: true }] });
      renderScope(ctx, frame, { values: [15, 45, 72], label: 'RATE', unit: '%' });
      renderRadar(ctx, frame, { blips: [{ tone: 'success' }], sweeping: true });
      renderNetworkTopology(ctx, frame, { selfLabel: 'SELF', peers: [{ id: '1', name: 'P1', status: 'online' }] });
      expect(ctx.fillRect).toHaveBeenCalled();
    }
  });

  it('maps semantic tones and clamps rgba alpha', () => {
    const palette = readGreeblePalette();
    expect(toneRgb(palette, 'error')).toEqual(palette.error);
    expect(toneRgb(palette, 'warning')).toEqual(palette.warning);
    expect(toneRgb(palette, 'success')).toEqual(palette.success);
    expect(rgba([10, 20, 30], 2)).toBe('rgba(10,20,30,1)');
    expect(rgba([10, 20, 30], -1)).toBe('rgba(10,20,30,0)');
  });
});

describe('greeble instrument renderers', () => {
  it('draws every instrument cleanly without NaN coordinates, including null sentinels', () => {
    const palette = readGreeblePalette();
    const env = (w = 140, h = 72) => ({ w, h, dpr: 2, palette, t: 1.25, state: {} });

    const cases = [
      [renderGauge, env(72, 72), { value: 78, warn: 70, critical: 90, label: 'DISK' }],
      [renderGauge, env(72, 72), { value: null, warn: 70, critical: 90, label: 'DISK' }],
      [renderRings, env(52, 52), { rings: [{ value: 45 }, { value: 92, warn: 80, critical: 90 }, { value: null }], active: true }],
      [renderPressureBank, env(180, 64), { title: 'LANES', channels: [{ label: 'GPU', ratio: 0.8, active: true }, { label: 'CLOUD', ratio: null }] }],
      [renderRelayBank, env(180, 36), { title: 'BUS', slots: [{ label: 'A1', state: 'active', pulse: true }, { label: 'Q1', state: 'queued' }, { state: 'idle' }] }],
      [renderRelayBank, env(180, 68), { slots: [{ state: 'active', load: 0.7 }, { state: 'warning' }, { state: 'error' }, { state: 'idle' }, { state: 'online' }] }],
      [renderScope, env(140, 44), { values: [20, 55, 42, 88, 76], min: 0, max: 100, label: 'RATE', unit: '%', live: true }],
      [renderScope, env(140, 44), { values: [], label: 'EMPTY' }],
      [renderRadar, env(56, 56), { blips: [{ tone: 'success' }, { tone: 'warning' }], sweeping: true }],
      [renderNetworkTopology, env(260, 110), {
        selfLabel: 'HOST-A',
        peers: [
          { id: 'p1', name: 'PEER-1', status: 'online', mutual: true, syncing: true, latencyMs: 14 },
          { id: 'p2', name: 'PEER-2', status: 'offline', mutual: false, syncing: false, latencyMs: null },
        ],
      }],
    ];

    for (const [fn, frame, props] of cases) {
      const ctx = createMockCtx();
      expect(() => fn(ctx, frame, props)).not.toThrow();
      expect(ctx.fillRect).toHaveBeenCalled();
      for (const call of [...ctx.fillRect.mock.calls, ...ctx.lineTo.mock.calls, ...ctx.arc.mock.calls]) {
        for (const arg of call) {
          if (typeof arg === 'number') expect(Number.isFinite(arg)).toBe(true);
        }
      }
    }
  });
});

describe('greeble React components', () => {
  it('renders accessible role="img" or aria-hidden when decorative and tolerates null 2D context', () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    try {
      render(
        <div>
          <GreebleGauge value={64} ariaLabel="Memory gauge 64%" />
          <GreebleRings rings={[{ value: 50 }]} decorative />
          <GreeblePressureBank channels={[{ label: 'GPU', ratio: 0.5 }]} ariaLabel="GPU load" />
          <GreebleRelayBank slots={[{ state: 'active' }]} decorative />
          <GreebleScope values={[10, 40, 80]} ariaLabel="Recovery trend" />
          <GreebleRadar blips={[{ tone: 'success' }]} decorative />
          <GreebleNetworkTopology peers={[{ id: '1', name: 'Node', status: 'online' }]} ariaLabel="Mesh" />
        </div>,
      );

      expect(screen.getByRole('img', { name: 'Memory gauge 64%' })).toBeInTheDocument();
      expect(screen.getByRole('img', { name: 'GPU load' })).toBeInTheDocument();
      expect(screen.getByRole('img', { name: 'Recovery trend' })).toBeInTheDocument();
      expect(screen.getByRole('img', { name: 'Mesh' })).toBeInTheDocument();
    } finally {
      getContextSpy.mockRestore();
    }
  });

  it('invokes canvas render, repaints on day/night theme switch, and handles click calibration', async () => {
    const mockCtx = createMockCtx();
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);
    try {
      applyThemeTokens(getTheme('kestrel-neon'));
      render(<GreebleGauge value={42} label="CPU" ariaLabel="CPU gauge" />);
      const canvas = screen.getByRole('img', { name: 'CPU gauge' });
      const initialCalls = mockCtx.fillRect.mock.calls.length;
      expect(initialCalls).toBeGreaterThan(0);

      // Switching from night to day theme triggers MutationObserver repaint.
      applyThemeTokens(getTheme('kestrel-neon-day'));
      await waitFor(() => expect(mockCtx.fillRect.mock.calls.length).toBeGreaterThan(initialCalls));

      expect(() => fireEvent.click(canvas)).not.toThrow();
    } finally {
      clearThemeTokens();
      getContextSpy.mockRestore();
    }
  });
});
