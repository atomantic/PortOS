// Reads PortOS CSS theme tokens into RGBA instrument palettes with live dark/paper adaptation.
// Visual grammar adapted from Greeble Systems (MIT License · https://labs.sntx.co/greeble-systems/LICENSE.txt).

const FALLBACK_RGB = {
  bg: [15, 15, 15],
  card: [26, 26, 26],
  border: [48, 48, 52],
  accent: [37, 99, 235],
  accent2: [168, 85, 247],
  accentText: [96, 165, 250],
  success: [34, 197, 94],
  warning: [245, 158, 11],
  error: [239, 68, 68],
  text: [212, 212, 216],
  textMuted: [148, 148, 158],
};

const DEFAULT_MONO_FONT = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

export function parseRgbToken(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hexMatch) {
    const n = parseInt(hexMatch[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const nums = trimmed.match(/\d+/g);
  if (nums && nums.length >= 3) {
    return [
      Math.max(0, Math.min(255, Number(nums[0]))),
      Math.max(0, Math.min(255, Number(nums[1]))),
      Math.max(0, Math.min(255, Number(nums[2]))),
    ];
  }
  return fallback;
}

function parseAlphaToken(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
}

function relativeLuminance([r, g, b]) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixRgb(a, b, ratio) {
  const k = Math.max(0, Math.min(1, ratio));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

export function rgba([r, g, b], alpha = 1) {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r},${g},${b},${a})`;
}

export function readGreeblePalette() {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return buildPalette(FALLBACK_RGB, { modeAttr: null, borderAlpha: 0.72, cardAlpha: 1, fontMono: DEFAULT_MONO_FONT });
  }
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const read = (name, fallback) => parseRgbToken(style.getPropertyValue(name), fallback);
  const rawFont = style.getPropertyValue('--port-font-mono').trim();
  return buildPalette(
    {
      bg: read('--port-bg', FALLBACK_RGB.bg),
      card: read('--port-card', FALLBACK_RGB.card),
      border: read('--port-border', FALLBACK_RGB.border),
      accent: read('--port-accent', FALLBACK_RGB.accent),
      accent2: read('--port-accent-2', FALLBACK_RGB.accent2),
      accentText: read('--port-accent-text', FALLBACK_RGB.accentText),
      success: read('--port-success', FALLBACK_RGB.success),
      warning: read('--port-warning', FALLBACK_RGB.warning),
      error: read('--port-error', FALLBACK_RGB.error),
      text: read('--port-text', FALLBACK_RGB.text),
      textMuted: read('--port-text-muted', FALLBACK_RGB.textMuted),
    },
    {
      modeAttr: root.dataset?.portThemeMode || root.getAttribute?.('data-port-theme-mode') || null,
      borderAlpha: parseAlphaToken(style.getPropertyValue('--port-border-alpha'), 0.72),
      cardAlpha: parseAlphaToken(style.getPropertyValue('--port-card-alpha'), 1),
      fontMono: rawFont || DEFAULT_MONO_FONT,
    },
  );
}

function buildPalette(tokens, meta) {
  // Prefer PortOS's explicit `data-port-theme-mode` stamp when present; fall
  // back to surface luminance for custom/unattributed hosts or isolated tests.
  const paper = meta.modeAttr === 'day'
    ? true
    : meta.modeAttr === 'night'
      ? false
      : relativeLuminance(tokens.card) > 0.35;

  // Recessed instrument faceplate: slightly darker than bg in night mode, and
  // softly tinted toward bg (recessed below bright card surfaces) in day mode.
  const panelBg = paper
    ? mixRgb(tokens.bg, tokens.card, 0.2)
    : mixRgb(tokens.bg, [0, 0, 0], 0.28);

  // Day themes hand-tune `--port-accent-text` for crisp daylight contrast;
  // night themes lift `--port-accent-text` slightly toward white for phosphor peaks.
  const bright = paper
    ? tokens.accentText
    : mixRgb(tokens.accentText, [255, 255, 255], 0.35);

  const guide = paper
    ? mixRgb(tokens.textMuted, tokens.text, 0.25)
    : mixRgb(tokens.accentText, tokens.textMuted, 0.45);

  const ink = paper
    ? tokens.text
    : mixRgb(tokens.text, tokens.accentText, 0.22);

  // Honor per-theme border translucency (neon/glass/blueprint themes use vivid
  // border hues with lower `--port-border-alpha`) while keeping the bezel legible.
  const borderAlpha = Math.max(paper ? 0.32 : 0.28, Math.min(paper ? 0.92 : 0.78, meta.borderAlpha));
  const panelAlpha = Math.max(paper ? 0.82 : 0.74, Math.min(0.96, meta.cardAlpha));

  return {
    paper,
    bg: tokens.bg,
    card: tokens.card,
    panelBg,
    panelAlpha,
    border: tokens.border,
    borderAlpha,
    accent: tokens.accent,
    accent2: tokens.accent2,
    bright,
    guide,
    ink,
    success: tokens.success,
    warning: tokens.warning,
    error: tokens.error,
    muted: tokens.textMuted,
    text: tokens.text,
    fontMono: meta.fontMono,
  };
}

export function toneRgb(palette, tone = 'accent') {
  if (tone === 'success') return palette.success;
  if (tone === 'warning') return palette.warning;
  if (tone === 'error') return palette.error;
  if (tone === 'accent2') return palette.accent2;
  if (tone === 'muted') return palette.muted;
  return palette.accent;
}

export function subscribeGreebleTheme(onChange) {
  if (typeof document === 'undefined' || typeof MutationObserver !== 'function') {
    return () => {};
  }
  const observer = new MutationObserver(() => onChange(readGreeblePalette()));
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-port-theme', 'data-port-theme-mode', 'style', 'class'],
  });
  return () => observer.disconnect();
}
