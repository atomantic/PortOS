/**
 * Antigravity quota adapter: pure parser for the `/usage` TUI panel text (percent remaining, relative refresh durations).
 */

/**
 * Render an acronym-preserving title label from an ALL-CAPS token: long words
 * become Title Case (`GEMINI` → `Gemini`), short all-caps tokens stay as-is
 * (`GPT` → `GPT`). Pure.
 */
function titleizeToken(token) {
  if (token.length <= 4) return token; // GPT, GPU, etc. — keep the acronym
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/** `GEMINI MODELS` → `Gemini`; `CLAUDE AND GPT MODELS` → `Claude/GPT`. Pure. */
function agyGroupLabel(header) {
  const core = header.replace(/\s*MODELS\s*$/i, '').trim();
  return core
    .split(/\s+AND\s+/i)
    .map((part) => part.split(/\s+/).map(titleizeToken).join(' '))
    .join('/');
}

/** `Weekly Limit` / `Weekly Limit Remaining` → `Weekly`; `Five Hour Limit` → `5-hour`. Pure. */
function agyWindowLabel(raw) {
  // agy 1.1.x renamed the rows from "… Limit" to "… Limit Remaining"; accept both.
  const core = raw.replace(/\s*Limit(?:\s+Remaining)?\s*$/i, '').trim();
  return /^five hour$/i.test(core) ? '5-hour' : core;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * Parse `Refreshes in 167h 57m` / `4h 57m` / `2d 3h` into an absolute ISO reset
 * time (now + duration). Returns null when no duration is found. `now` is
 * injectable for tests. Pure given `now`.
 */
export function agyRefreshToIso(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const d = text.match(/(\d+)\s*d/i);
  const h = text.match(/(\d+)\s*h/i);
  const m = text.match(/(\d+)\s*m(?!o)/i); // `m` but not `mo`(nth)
  if (!d && !h && !m) return null;
  const ms = ((d ? +d[1] : 0) * 86400 + (h ? +h[1] : 0) * 3600 + (m ? +m[1] : 0) * 60) * 1000;
  return new Date(now + ms).toISOString();
}

/**
 * Parse the Antigravity `/usage` panel text into common-shape limit rows.
 * The panel groups models (e.g. `GEMINI MODELS`, `CLAUDE AND GPT MODELS`); each
 * group has one or more window rows — `Weekly Limit` / `Five Hour Limit` on
 * older builds, or `… Limit Remaining` on agy 1.1.x+ — showing a bar `NN.NN%`
 * that is the percent REMAINING (a full bar = full quota), then either
 * `NN% remaining · Refreshes in <dur>` or `Quota available` (full, no reset).
 * Exported for tests. Pure given `now`.
 *
 * @returns {{ limits: Array, groups: number }}
 */
export function parseAgyUsage(text, { now = Date.now() } = {}) {
  const lines = String(text || '').split('\n').map((l) => l.trim());
  // The scraped buffer is an append-only terminal stream: if the TUI repaints
  // the panel, an older and newer copy of each window both survive the ANSI
  // strip. Key by the stable limit key so a repaint OVERWRITES (latest wins)
  // instead of emitting duplicate rows (which would collide on the React key).
  const byKey = new Map();
  const groups = new Set();
  let group = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const g = line.match(/^([A-Z][A-Z0-9 &/+-]*?MODELS|GEMINI \d+ ARGON)$/);
    if (g) { group = agyGroupLabel(g[1]); groups.add(group); continue; }
    if (!group) continue;
    // Optional " Remaining" suffix: agy 1.1.x renamed "Weekly Limit" →
    // "Weekly Limit Remaining" (and same for Five Hour). Capture stops at
    // "Limit" so agyWindowLabel stays agnostic of the suffix.
    // Argon's separate bucket repeats its group name in the window heading.
    const windowLine = line.toLowerCase().startsWith(`${group.toLowerCase()} `)
      ? line.slice(group.length).trim()
      : line;
    const w = windowLine.match(/^([A-Z][A-Za-z ]{0,24}?Limit)(?:\s+Remaining)?$/);
    if (!w) continue;
    // Look ahead a few lines for the bar percentage + reset/quota-available.
    let remaining = null;
    let resetsAt = null;
    let quotaAvailable = false;
    for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
      const pct = lines[j].match(/([\d.]+)\s*%/);
      if (pct && remaining === null) remaining = parseFloat(pct[1]);
      if (/quota available/i.test(lines[j])) quotaAvailable = true;
      const r = lines[j].match(/refreshes in\s+(.+?)(?:\s{2,}|·|$)/i);
      if (r && !resetsAt) resetsAt = agyRefreshToIso(r[1], now);
    }
    if (remaining === null) continue; // not a real limit block
    const windowLabel = agyWindowLabel(w[1]);
    const key = `${slug(group)}-${slug(windowLabel)}`;
    // Round ONE side and derive the other so used + remaining always == 100.
    // Independently rounding both (e.g. 98.50% remaining → 99 left + 2 used)
    // would show a card totalling 101%.
    const percentUsed = Math.min(100, Math.max(0, Math.round(100 - remaining)));
    byKey.set(key, {
      key,
      label: `${group} · ${windowLabel}`,
      scope: slug(windowLabel),
      model: group,
      percentUsed,
      percentRemaining: 100 - percentUsed,
      resetsAt: quotaAvailable ? null : resetsAt,
      timezone: null,
    });
  }
  return { limits: [...byKey.values()], groups: groups.size };
}
