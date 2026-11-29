/**
 * Enhanced prompt template engine — Mustache-flavored, dot-notation aware.
 *
 * This replaces the templating in `portos-ai-toolkit`'s prompts service so
 * PortOS templates can reference nested objects naturally:
 *
 *   {{project.name}}                — looks up `data.project.name`
 *   {{#scene}}{{intent}}{{/scene}}  — opens scope into `data.scene`, then
 *                                      `intent` resolves against the scene
 *   {{#frames}} {{label}} {{/frames}} — iterates the array, opening scope
 *                                      into each item per iteration
 *   {{^frames}}fallback{{/frames}}   — renders only when frames is empty/falsy
 *   {{{html}}}                       — emits the value as-is (no future-proof
 *                                      escaping; aligns with markdown prompts)
 *
 * Why this exists: the upstream toolkit engine matches `\w+` for keys, which
 * silently drops every `{{a.b}}` reference and leaves the literal text in
 * the output — a real bug today (`{{metadata.context}}` is
 * dead code). Routing every prompt through this engine fixes those legacy
 * templates AND lets new templates author dotted lookups directly.
 *
 * The engine is intentionally small: lookups, sections, inverted sections,
 * triple-mustache. No partials, no lambdas, no caching — prompts are built
 * once per agent task, the cost is negligible, and a smaller surface keeps
 * the templates predictable for users editing them in the Prompts Manager.
 */

// Resolve a dotted key path against a context, walking one segment at a
// time. Returns `undefined` for any miss so the caller can decide whether
// to render an empty string (variable miss) or skip a section (falsy guard).
const resolveKey = (context, key) => {
  if (!context || typeof context !== 'object') return undefined;
  if (key === '.') {
    // During primitive-array iteration the engine stashes the current item
    // under the literal `'.'` key on a wrapper object — return that
    // ahead of the wrapper itself. For object-array iteration no `'.'` is
    // set; fall back to the spread context.
    return Object.hasOwn(context, '.') ? context['.'] : context;
  }
  const segments = key.split('.');
  let cursor = context;
  for (const segment of segments) {
    if (cursor == null || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
};

// Mustache-truthy: empty arrays and empty strings are falsy (matches Mustache
// spec; deliberately stricter than JS truthiness so optional sections behave
// intuitively when a list comes back empty).
const isTruthySectionValue = (value) => {
  if (value == null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.length > 0;
  return true;
};

const TAG_RE = /\{\{\{([\w.]+)\}\}\}|\{\{([#^/]?)([\w.]+)\}\}/g;

function parseTemplate(template) {
  const body = [];
  const stack = [{ body }];
  let offset = 0;

  for (const match of template.matchAll(TAG_RE)) {
    const [tag, tripleKey, mode, key] = match;
    const section = stack.at(-1);
    if (match.index > offset) section.body.push(template.slice(offset, match.index));
    offset = match.index + tag.length;

    if (mode === '#' || mode === '^') {
      stack.push({ key, mode, opener: tag, body: [] });
    } else if (mode === '/') {
      if (section.key === key) {
        stack.pop();
        stack.at(-1).body.push(section);
      } else {
        section.body.push(tag);
      }
    } else {
      section.body.push({ key: tripleKey ?? key });
    }
  }

  if (offset < template.length) stack.at(-1).body.push(template.slice(offset));
  // Unmatched openers in drafts are literal text. Their bodies still render
  // in the enclosing context, alongside any intervening complete sections.
  for (const section of stack.slice(1)) {
    body.push(section.opener);
    for (const node of section.body) body.push(node);
  }
  return body;
}

function renderBody(body, data) {
  return body.map((node) => {
    if (typeof node === 'string') return node;
    const value = resolveKey(data, node.key);
    // Both variable forms emit raw text. Only the original template is parsed.
    if (!node.body) return value == null ? '' : String(value);
    if (node.mode === '^') return isTruthySectionValue(value) ? '' : renderBody(node.body, data);
    if (!isTruthySectionValue(value)) return '';

    if (Array.isArray(value)) {
      return value.map((item) => {
        const itemContext = item && typeof item === 'object' ? { ...data, ...item } : { ...data, '.': item };
        return renderBody(node.body, itemContext);
      }).join('');
    }
    // Child keys shadow parent keys while other ambient variables stay visible.
    const context = typeof value === 'object' ? { ...data, ...value } : data;
    return renderBody(node.body, context);
  }).join('');
}

export function applyTemplate(template, data = {}) {
  if (typeof template !== 'string') return '';
  return renderBody(parseTemplate(template), data);
}
