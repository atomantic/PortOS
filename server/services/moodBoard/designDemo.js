/**
 * Assemble a mood board's taste into one sandboxed HTML design demo.
 * The page is a reference kit in the board's look: palette, type, signature,
 * the pieces that look is made of, and one composition built from them.
 * Markup and CSS only.
 */

const SCOPE = '.taste-root';
const DEMO_HTML_MAX = 100_000;
const REGION_HTML_MAX = 6_000;
const CSS_MAX = 20_000;

const FONT_STACKS = Object.freeze({
  sans: 'ui-sans-serif, system-ui, sans-serif',
  serif: 'ui-serif, Georgia, serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
});

const DEFAULT_COLORS = Object.freeze({
  ground: '#111111',
  surface: '#1c1c1f',
  ink: '#f2f2f2',
  inkSoft: '#a1a1aa',
  line: '#2e2e32',
  accent: '#f2f2f2',
});

const ALLOWED_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'section', 'header', 'nav', 'main', 'aside', 'footer',
  'article', 'ul', 'ol', 'li', 'button', 'a', 'label', 'small', 'strong', 'em', 'b', 'i', 'code', 'pre',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr', 'br', 'svg', 'path', 'circle', 'rect', 'line',
  'polyline', 'polygon', 'g', 'text', 'title', 'input',
]);
const VOID_TAGS = new Set(['br', 'hr', 'input']);
const ALLOWED_ATTRS = new Set([
  'class', 'id', 'role', 'title', 'style', 'type', 'placeholder', 'value', 'checked', 'disabled', 'href',
  'readonly', 'for', 'colspan', 'rowspan', 'width', 'height', 'viewbox', 'preserveaspectratio', 'xmlns',
  'd', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'cx', 'cy', 'r', 'x', 'y',
  'x1', 'y1', 'x2', 'y2', 'points', 'rx', 'ry', 'transform', 'opacity', 'fill-opacity', 'stroke-opacity',
  'aria-hidden', 'aria-label',
]);
const ATTR_CANONICAL = Object.freeze({
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
});
const INPUT_TYPES = new Set(['text', 'search', 'checkbox', 'radio', 'range', 'button']);
const REQUIRED_KINDS = ['palette', 'fonts', 'type', 'signature', 'application'];
const MAX_REGIONS = 16;
const MAX_KIT_PIECES = MAX_REGIONS - REQUIRED_KINDS.length;
const KIND_ORDER = ['palette', 'fonts', 'type', 'signature'];

function fail(message) {
  throw new Error(message);
}

/** Palette, fonts, type, signature, application, or a widget for any other name. */
export function regionKind(name) {
  const label = String(name || '').trim().toLowerCase();
  if (label.startsWith('palette')) return 'palette';
  if (label.startsWith('font')) return 'fonts';
  if (label.startsWith('type')) return 'type';
  if (label.startsWith('signature')) return 'signature';
  if (label.startsWith('application')) return 'application';
  return 'widget';
}

/** True when a model response has the rule sheet and the pieces a demo is built from. */
export function isDesignDemoResponse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.feels !== 'string' || !value.feels.trim()) return false;
  if (typeof value.signature !== 'string' || !value.signature.trim()) return false;
  if (typeof value.application !== 'string' || !value.application.trim()) return false;
  if (typeof value.css !== 'string') return false;
  if (!value.tokens || typeof value.tokens !== 'object' || Array.isArray(value.tokens)) return false;
  if (!Array.isArray(value.rules) || !Array.isArray(value.regions)) return false;
  const rules = value.rules.filter((rule) => typeof rule === 'string' && rule.trim());
  if (rules.length < 3 || value.regions.length < 6 || value.regions.length > MAX_REGIONS) return false;
  const kinds = new Set(value.regions.map((region) => regionKind(region?.name)));
  if (!REQUIRED_KINDS.every((kind) => kinds.has(kind)) || !kinds.has('widget')) return false;
  const application = value.regions.find((region) => regionKind(region?.name) === 'application');
  return typeof application?.html === 'string' && application.html.trim().length >= 80;
}

function parseHex(hex) {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
  if (!match) return null;
  const h = match[1].length === 3 ? match[1].split('').map((ch) => ch + ch).join('') : match[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function formatHex(rgb) {
  return `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

/** Nearest measured swatch, or the hex itself when nothing was measured. */
export function snapHex(hex, palette) {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  if (!palette?.length) return formatHex(rgb);
  let best = null;
  let bestDistance = Infinity;
  for (const color of palette) {
    const sample = parseHex(color?.hex);
    if (!sample) continue;
    const distance = (rgb[0] - sample[0]) ** 2 + (rgb[1] - sample[1]) ** 2 + (rgb[2] - sample[2]) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = formatHex(sample);
    }
  }
  return best;
}

function snapHexes(text, palette) {
  if (!palette?.length || typeof text !== 'string') return text || '';
  return text.replace(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g, (hex) => snapHex(hex, palette) || hex);
}

function tokenColor(value, palette, fallback) {
  const direct = snapHex(value, palette) || snapHex(String(value || '').match(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/)?.[0], palette);
  if (direct) return direct;
  if (palette?.length) return snapHex(fallback, palette) || String(palette[0].hex || fallback).toLowerCase();
  return fallback;
}

function pickFont(value) {
  const label = String(value || '').toLowerCase();
  if (label === 'mono' || /mono|terminal|console|code|typewriter/.test(label)) return FONT_STACKS.mono;
  if (label === 'serif' || /serif|roman|garamond|didone/.test(label)) return FONT_STACKS.serif;
  if (label === 'sans' || Object.values(FONT_STACKS).includes(String(value || '').trim())) {
    return label === 'sans' ? FONT_STACKS.sans : String(value).trim();
  }
  return FONT_STACKS.sans;
}

function pickRadius(value) {
  const match = /^(\d{1,3})(?:\.\d+)?px$/.exec(String(value || '').trim());
  if (!match) return '8px';
  return `${Math.min(999, Math.max(0, Number(match[1])))}px`;
}

export function normalizeTokens(raw, palette) {
  const tokens = raw && typeof raw === 'object' ? raw : {};
  return {
    ground: tokenColor(tokens.ground, palette, DEFAULT_COLORS.ground),
    surface: tokenColor(tokens.surface, palette, DEFAULT_COLORS.surface),
    ink: tokenColor(tokens.ink, palette, DEFAULT_COLORS.ink),
    inkSoft: tokenColor(tokens.inkSoft, palette, DEFAULT_COLORS.inkSoft),
    line: tokenColor(tokens.line, palette, DEFAULT_COLORS.line),
    accent: tokenColor(tokens.accent, palette, DEFAULT_COLORS.accent),
    font: pickFont(tokens.font),
    radius: pickRadius(tokens.radius),
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function commentSafe(value) {
  return String(value).replace(/--/g, '—').replace(/</g, '‹');
}

function cleanStyleValue(value) {
  return String(value || '')
    .replace(/url\s*\([^)]*\)/gi, 'none')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/javascript\s*:/gi, '')
    .replace(/<\/?/g, '');
}

function parseAttributes(source) {
  const attrs = [];
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(re)) {
    attrs.push({ name: match[1], value: match[2] ?? match[3] ?? match[4] ?? '' });
  }
  return attrs;
}

function cleanAttribute(tag, attr, prefix) {
  const rawName = attr.name.toLowerCase();
  if (!ALLOWED_ATTRS.has(rawName) || /[<>]/.test(attr.value)) return '';
  const name = ATTR_CANONICAL[rawName] || rawName;
  let value = attr.value;
  if (name === 'style') {
    value = cleanStyleValue(value).trim();
    if (!value) return '';
  } else if (name === 'class' && !/^[A-Za-z0-9_:\-\s]+$/.test(value)) {
    return '';
  } else if (name === 'id' || name === 'for') {
    const slug = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 40);
    if (!slug) return '';
    value = `${prefix}-${slug}`;
  } else if (name === 'href') {
    if (tag !== 'a' || !/^#[A-Za-z0-9_-]*$/.test(value)) return '';
  } else if (tag === 'input' && name === 'type') {
    value = INPUT_TYPES.has(value) ? value : 'text';
  }
  if (value.length > 240) value = value.slice(0, 240);
  return ` ${name}="${escapeHtml(value)}"`;
}

function cleanTag(raw, prefix) {
  const nameMatch = raw.match(/^<\s*(\/?)\s*([a-zA-Z0-9]+)/);
  if (!nameMatch) return '';
  const name = nameMatch[2].toLowerCase();
  if (!ALLOWED_TAGS.has(name)) return '';
  if (nameMatch[1]) return VOID_TAGS.has(name) ? '' : `</${name}>`;
  const selfClosing = VOID_TAGS.has(name) || /\/\s*>$/.test(raw);
  const attrText = raw.slice(nameMatch[0].length).replace(/\/?\s*>$/, '');
  let attrs = '';
  for (const attr of parseAttributes(attrText)) attrs += cleanAttribute(name, attr, prefix);
  return `<${name}${attrs}${selfClosing ? ' />' : '>'}`;
}

/** Drop scripts, handlers, and remote URLs. `prefix` keeps ids unique per piece. */
export function sanitizeFragment(html, prefix) {
  const stripped = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?(?:iframe|object|embed|link|meta|base|form)\b[^>]*>/gi, '');
  const cleaned = stripped.replace(/<\/?[a-zA-Z][^>]*>/g, (tag) => cleanTag(tag, prefix || 'piece'));
  if (cleaned.length <= REGION_HTML_MAX) return cleaned.trim();
  const cut = cleaned.lastIndexOf('>', REGION_HTML_MAX);
  return (cut > 0 ? cleaned.slice(0, cut + 1) : '').trim();
}

function matchingBrace(css, open) {
  let depth = 0;
  let quote = '';
  for (let i = open; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

function prefixSelectorList(prelude) {
  return prelude.split(',').map((part) => {
    let selector = part.trim();
    if (!selector || selector.startsWith('@')) return '';
    selector = selector
      .replace(/^\.taste-root\b\s*/i, '')
      .replace(/^:root\b/i, '')
      .replace(/^(?:html|body)\b/i, '')
      .trim();
    return selector ? `${SCOPE} ${selector}` : SCOPE;
  }).filter(Boolean).join(',');
}

function rewriteAnimations(css, keyframes) {
  if (!keyframes.size) return css;
  return css.replace(/animation(-name)?\s*:\s*([^;}{]+)/gi, (full, nameOnly, value) => {
    const mapPart = (part) => part.replace(/^\s*([A-Za-z_][\w-]*)/, (original, ident) => (
      keyframes.get(ident) || original
    ));
    const mapped = value.split(',').map(mapPart).join(',');
    return nameOnly ? `animation-name:${mapped}` : `animation:${mapped}`;
  });
}

/** Prefix selectors with `.taste-root` and drop remote loads. Exported for tests. */
export function scopeCss(css) {
  const source = String(css || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import[^;]*;/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/javascript\s*:/gi, '')
    .replace(/-moz-binding\s*:[^;}{]+/gi, '')
    .replace(/behavior\s*:[^;}{]+/gi, '')
    .replace(/url\s*\([^)]*\)/gi, 'none')
    .replace(/</g, '\\3C ');
  const capped = source.length <= CSS_MAX ? source : source.slice(0, source.lastIndexOf('}', CSS_MAX) + 1);
  const keyframes = new Map();
  const scoped = scopeBlock(capped, keyframes);
  return rewriteAnimations(scoped, keyframes);
}

function scopeBlock(css, keyframes) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i])) i += 1;
    const next = css.indexOf('{', i);
    if (next === -1) break;
    const prelude = css.slice(i, next).trim();
    const close = matchingBrace(css, next);
    const body = css.slice(next + 1, close);
    if (/^@(?:media|supports)\b/i.test(prelude)) out += `${prelude}{${scopeBlock(body, keyframes)}}`;
    else if (/^@keyframes\b/i.test(prelude)) {
      const raw = prelude.replace(/^@keyframes\s+/i, '').trim();
      // A refined demo sends back names this scoper already wrote; unwrap them so
      // each refinement does not grow `taste-taste-…-0-0`.
      const safe = raw.replace(/^taste-(.+)-\d+$/, '$1').replace(/[^A-Za-z0-9_-]/g, '') || 'motion';
      const name = `taste-${safe}-${keyframes.size}`;
      if (raw) keyframes.set(raw, name);
      out += `@keyframes ${name}{${body}}`;
    } else if (prelude && !prelude.startsWith('@')) {
      const selectors = prefixSelectorList(prelude);
      if (selectors) out += `${selectors}{${body}}`;
    }
    i = close + 1;
  }
  return out;
}

function slug(value, fallback) {
  const next = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return next || fallback;
}

function regionWidth(region, kind) {
  const max = kind === 'signature' ? 960 : 720;
  const width = Number(region?.w);
  if (!Number.isFinite(width)) return kind === 'signature' ? 720 : 480;
  return Math.min(max, Math.max(200, Math.round(width)));
}

function takeRegions(regions) {
  const kept = [];
  const seen = new Set();
  for (const region of Array.isArray(regions) ? regions : []) {
    if (!region || typeof region !== 'object') continue;
    const kind = regionKind(region.name);
    if (kind !== 'widget') {
      if (seen.has(kind)) continue;
      seen.add(kind);
    }
    kept.push({ ...region, kind });
  }
  const missing = REQUIRED_KINDS.filter((kind) => !seen.has(kind));
  if (missing.length) fail(`The design demo is missing: ${missing.join(', ')}`);
  if (!kept.some((region) => region.kind === 'widget')) fail('The design demo has no widget from the references');
  const widgets = kept.filter((region) => region.kind === 'widget').slice(0, MAX_KIT_PIECES);
  const ordered = [
    ...KIND_ORDER.map((kind) => kept.find((region) => region.kind === kind)),
    ...widgets,
  ];
  return {
    application: kept.find((region) => region.kind === 'application'),
    cards: ordered,
  };
}

/**
 * Build the stored demo document and the tokens it uses.
 * Throws a short Error when the pieces cannot make a page.
 */
export function assembleDesignDemo({ feels, rules, avoid, signature, application, tokens, css, regions, palette }) {
  const colors = Array.isArray(palette) ? palette : [];
  const resolved = normalizeTokens(tokens, colors);
  const { application: applicationRegion, cards } = takeRegions(regions);
  const applicationHtml = snapHexes(sanitizeFragment(applicationRegion.html, 'application'), colors);
  if (applicationHtml.length < 40) fail('The application piece had no usable markup');
  const cardHtml = cards.map((region, index) => {
    const id = slug(region.id || region.name, `piece-${index}`);
    const html = snapHexes(sanitizeFragment(region.html, id), colors);
    return {
      id,
      name: String(region.name || region.kind).trim().slice(0, 120),
      w: regionWidth(region, region.kind),
      html,
    };
  });
  const scoped = snapHexes(scopeCss(css), colors);
  const ruleLines = (Array.isArray(rules) ? rules : []).map((rule) => `- ${commentSafe(rule)}`).join('\n');
  const avoidLine = (Array.isArray(avoid) ? avoid : []).map(commentSafe).join('; ');
  const title = escapeHtml(String(application || 'Design demo').slice(0, 120));
  const page = (sheet) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<!--
Feels: ${commentSafe(feels || '')}
Rules:
${ruleLines}
Avoid: ${avoidLine}
Signature: ${commentSafe(signature || '')}
-->
<style>
:root {
  --taste-ground: ${resolved.ground};
  --taste-surface: ${resolved.surface};
  --taste-ink: ${resolved.ink};
  --taste-ink-soft: ${resolved.inkSoft};
  --taste-line: ${resolved.line};
  --taste-accent: ${resolved.accent};
  --taste-font: ${resolved.font};
  --taste-radius: ${resolved.radius};
  --canvas: #141416;
  --canvas-ink: #9a9aa3;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--canvas-ink); font: 13px/1.45 ui-sans-serif, system-ui, sans-serif; }
.feel { margin: 0; padding: 22px 28px 0; color: #d6d6dc; font-size: 15px; }
.application { min-height: 640px; }
.taste-root { background: var(--taste-ground); color: var(--taste-ink); font-family: var(--taste-font); }
.sheet { display: flex; flex-wrap: wrap; gap: 28px; align-items: flex-start; padding: 28px; }
.card { width: min(100%, var(--w)); }
.card h2 { margin: 0 0 8px; font: 600 11px/1.3 ui-sans-serif, system-ui, sans-serif; letter-spacing: .04em; text-transform: uppercase; color: var(--canvas-ink); }
.stage { overflow: hidden; border-radius: 12px; }
.rules { margin: 0 28px 28px; color: var(--canvas-ink); }
.rules summary { cursor: pointer; }
.rules li { margin: 4px 0; }
</style>
<style>${scoped}</style>
</head>
<body>
<p class="feel">${escapeHtml(feels || '')}</p>
<section class="application taste-root">${applicationHtml}</section>
<section class="sheet">
${sheet}
</section>
<details class="rules"><summary>Rules</summary><ul>${(Array.isArray(rules) ? rules : []).map((rule) => `<li>${escapeHtml(rule)}</li>`).join('')}</ul>${avoidLine ? `<p>Avoid: ${escapeHtml(avoid.join('; '))}</p>` : ''}<p>${escapeHtml(signature || '')}</p></details>
</body>
</html>`;
  // The required cards always ship. Kit pieces are added in order while the
  // page fits, so a long answer loses its last pieces instead of failing.
  const articles = cardHtml.map((card) => `<article class="card" style="--w: ${card.w}px"><h2>${escapeHtml(card.name)}</h2><div class="stage taste-root">${card.html}</div></article>`);
  const kept = articles.slice(0, KIND_ORDER.length);
  let size = page(kept.join('\n')).length;
  for (const article of articles.slice(KIND_ORDER.length)) {
    if (size + article.length + 1 > DEMO_HTML_MAX) break;
    kept.push(article);
    size += article.length + 1;
  }
  if (kept.length === KIND_ORDER.length || size > DEMO_HTML_MAX) fail('The design demo was too large');
  const html = page(kept.join('\n'));
  if (/<\s*script/i.test(html) || /javascript\s*:/i.test(html)) fail('The design demo included a script');
  return { html, tokens: resolved };
}
