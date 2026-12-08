/**
 * `universeStyleLines(universe)` / `moodBoardSection(board)` / `moodBoardTasteKit(taste)` — a
 * resolved universe style guide or mood board (`services/creativeStyleSources.js`) as prompt text.
 *
 * Shared by every surface that uses a universe / mood board as its look (Code Animation's coding
 * prompt and brief writer, Creative Commissions' art-direction base, Music Video snapshots and
 * Cast & Sets direction), so the prompts describing one universe or board can't drift in what
 * they show the model. Pure; no I/O.
 */

import { isNonBlankStr } from './textUtils.js';

export const TASTE_KIT_MARKUP_MAX = 12_000;
const TASTE_TOKEN_KEYS = ['ground', 'surface', 'ink', 'inkSoft', 'line', 'accent', 'font', 'radius'];

const bulletList = (values) => values.map((value) => `- ${value}`).join('\n');

function extractScopedCss(demoHtml) {
  const styles = [...String(demoHtml).matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1].trim());
  if (styles.length >= 2) return styles[1];
  return styles[0] || '';
}

function extractApplicationMarkup(demoHtml) {
  const source = String(demoHtml);
  const open = /<section\b[^>]*\bclass\s*=\s*(?:"[^"]*\bapplication\b[^"]*"|'[^']*\bapplication\b[^']*')[^>]*>/i.exec(source);
  if (!open) return '';
  const start = open.index + open[0].length;
  const tagRe = /<\/?section\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(source))) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return source.slice(start, match.index).trim();
    } else if (!/\/\s*>$/.test(match[0])) {
      depth += 1;
    }
  }
  return source.slice(start).trim();
}

function trimCssToBoundary(css, limit) {
  if (limit <= 0 || !css) return '';
  if (css.length <= limit) return css;
  const cut = css.lastIndexOf('}', limit);
  return cut >= 0 ? css.slice(0, cut + 1).trim() : '';
}

function trimHtmlToTagBoundary(html, limit) {
  if (limit <= 0 || !html) return '';
  if (html.length <= limit) return html;
  const cut = html.lastIndexOf('>', limit);
  return cut >= 0 ? html.slice(0, cut + 1).trim() : '';
}

/**
 * The board's saved taste (`board.taste`) rendered as a labeled "Board reference kit"
 * section (`''` when there is no taste). Defaults to rule sheet + tokens only; pass
 * `{ includeMarkup: true }` for HTML-authoring consumers (Code Animation) to also
 * include the demo's scoped CSS and Application section markup, bounded to 12,000 chars.
 */
export function moodBoardTasteKit(taste, { includeMarkup = false, maxMarkupChars = TASTE_KIT_MARKUP_MAX } = {}) {
  if (!taste || typeof taste !== 'object') return '';
  const lines = [];
  if (isNonBlankStr(taste.feels)) lines.push(`Feels: ${taste.feels.trim()}`);
  const rules = (Array.isArray(taste.rules) ? taste.rules : [])
    .map((rule) => (typeof rule === 'string' ? rule.trim() : ''))
    .filter(Boolean);
  if (rules.length) {
    lines.push('Rules:');
    lines.push(bulletList(rules));
  }
  const avoid = (Array.isArray(taste.avoid) ? taste.avoid : [])
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  if (avoid.length) lines.push(`Avoid: ${avoid.join('; ')}`);
  if (isNonBlankStr(taste.signature)) lines.push(`Signature: ${taste.signature.trim()}`);
  const tokenParts = taste.tokens && typeof taste.tokens === 'object'
    ? TASTE_TOKEN_KEYS.filter((key) => isNonBlankStr(taste.tokens[key])).map((key) => `${key} ${taste.tokens[key].trim()}`)
    : [];
  if (tokenParts.length) lines.push(`Tokens: ${tokenParts.join(', ')}`);

  if (includeMarkup && maxMarkupChars > 0 && isNonBlankStr(taste.demoHtml)) {
    let remaining = maxMarkupChars;
    const css = trimCssToBoundary(extractScopedCss(taste.demoHtml), remaining);
    if (css) {
      lines.push(`Kit CSS (scoped to .taste-root):\n${css}`);
      remaining -= css.length;
    }
    if (remaining > 0) {
      const markup = trimHtmlToTagBoundary(extractApplicationMarkup(taste.demoHtml), remaining);
      if (markup) lines.push(`Kit markup (Application section):\n${markup}`);
    }
  }

  if (!lines.length) return '';
  return `Board reference kit:\n${lines.join('\n')}`;
}

/**
 * The universe's curated style, as prompt lines. Excludes the free-text
 * `styleNotes`, which each caller frames itself.
 */
export function universeStyleLines(universe) {
  const lines = [];
  if (universe.embrace?.length) lines.push(`Visual style to embrace: ${universe.embrace.join(', ')}`);
  if (universe.avoid?.length) lines.push(`Visual style to avoid: ${universe.avoid.join(', ')}`);
  if (universe.styleReferences?.length) {
    lines.push('Style references curated for this universe:');
    lines.push(bulletList(universe.styleReferences.map((ref) => (ref.title ? `${ref.title}: ${ref.prompt}` : ref.prompt))));
  }
  return lines;
}

/**
 * The board's style context as prompt text (`''` when there is no board).
 * Appends `moodBoardTasteKit(board.taste)` (text-only by default; pass
 * `{ includeMarkup: true }` for HTML-authoring consumers). When `maxChars` is
 * given, reserves room for the rule sheet and drops markup before the rule
 * sheet if over budget.
 */
export function moodBoardSection(board, { includeMarkup = false, maxChars } = {}) {
  if (!board) return '';
  const headerLines = [`Mood board: "${board.name || 'Untitled board'}" — distill its through-line (palette, texture, lighting, rhythm, mood), not any single item.`];
  if (isNonBlankStr(board.description)) headerLines.push(`Board description: ${board.description}`);
  // The composite prompt is the board's canonical look, already distilled from
  // per-item analyses. Lead with it so a later item fragment can't outrank it.
  if (isNonBlankStr(board.stylePrompt)) {
    headerLines.push(`Composite board style (the canonical look distilled from the item analyses): ${board.stylePrompt}`);
  }
  if (isNonBlankStr(board.styleNegative)) headerLines.push(`Composite board style to avoid: ${board.styleNegative}`);
  const fragments = (board.items || []).map((item) => {
    const parts = [];
    if (item.note) parts.push(`note: ${item.note}`);
    if (item.caption) parts.push(`caption: ${item.caption}`);
    if (item.analyzedPrompt) parts.push(`visual analysis: ${item.analyzedPrompt}`);
    if (item.analyzedNegative) parts.push(`avoid: ${item.analyzedNegative}`);
    return parts.join('; ');
  }).filter(Boolean);

  if (typeof maxChars !== 'number') {
    const lines = [...headerLines];
    if (fragments.length) lines.push(bulletList(fragments));
    if (board.droppedItems) lines.push(`(${board.droppedItems} more board items omitted for length.)`);
    const kit = moodBoardTasteKit(board.taste, { includeMarkup });
    if (kit) lines.push(kit);
    return lines.join('\n');
  }

  // Budgeted path: reserve room for the text-only rule sheet first, fit item
  // fragments into what remains, and spend any leftover room on kit markup so
  // markup is always dropped before the rule sheet.
  const textKit = moodBoardTasteKit(board.taste, { includeMarkup: false });
  const headerText = headerLines.join('\n');
  const kitReserve = textKit ? textKit.length + 1 : 0;
  const itemsBudget = Math.max(0, maxChars - headerText.length - kitReserve);
  const kept = [];
  let used = 0;
  for (let i = 0; i < fragments.length; i++) {
    const line = `- ${fragments[i]}`;
    const extra = line.length + 1;
    const omittedAfter = (board.droppedItems || 0) + (fragments.length - i - 1);
    const footerReserve = omittedAfter > 0 ? `\n(${omittedAfter} more board items omitted for length.)`.length : 0;
    if (used + extra + footerReserve > itemsBudget) break;
    used += extra;
    kept.push(fragments[i]);
  }
  const totalDropped = (board.droppedItems || 0) + (fragments.length - kept.length);
  const baseLines = [...headerLines];
  if (kept.length) baseLines.push(bulletList(kept));
  if (totalDropped) baseLines.push(`(${totalDropped} more board items omitted for length.)`);
  const baseText = baseLines.join('\n');

  let kit = textKit;
  if (includeMarkup && textKit) {
    // Allow markup only when it fits alongside the rule sheet inside maxChars.
    const markupHeadersReserve = 72;
    const markupRoom = maxChars - baseText.length - 1 - textKit.length - markupHeadersReserve;
    if (markupRoom > 0) {
      const candidate = moodBoardTasteKit(board.taste, {
        includeMarkup: true,
        maxMarkupChars: Math.min(TASTE_KIT_MARKUP_MAX, markupRoom),
      });
      if (baseText.length + 1 + candidate.length <= maxChars) kit = candidate;
    }
  }
  return [baseText, kit].filter(Boolean).join('\n');
}
