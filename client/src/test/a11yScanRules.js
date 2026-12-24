import { trackedJsxFiles, maskedSourceOf, rawSourceOf, forEachOpeningTag, skipString, matchingBraceEnd } from './a11yScanCore.js';
import { attributeValue, normalizedAttributeValue } from './a11yScanNames.js';
import { isNamedByWrapper, hasAccessibleControlName, controlSourceAnchor } from './a11yScanWrappers.js';

// The <select>/<textarea> allowlist. The four rows are the limit of a source-level scan, which cannot follow a name across a component boundary:
//   * ArtistPicker / AuthorPicker forward an `id` prop to their <select>; call sites render them inside a FormField whose <label htmlFor> names it.
//   * AutoSizeTextarea / ProseEditor spread `{...rest}` onto their <textarea>, so the caller supplies the name; hardcoding one would mask a caller that passes none.
// Empty the list by teaching the scan to follow `id`/`{...rest}`, not by inventing names. A new unnamed control is named, not listed.
export const PREEXISTING_SELECT_TEXTAREA_NAME_ALLOWLIST = new Set([
  "src/components/music/ArtistPicker.jsx|select|id=id|value=value || ''",
  "src/components/pipeline/AuthorPicker.jsx|select|id=id|value=value || ''",
  "src/components/ui/AutoSizeTextarea.jsx|textarea|value=value|ref=ref",
  "src/components/ui/ProseEditor.jsx|textarea|placeholder=placeholder|value=value|ref=ref",
]);

// --- keyboard activation on non-interactive elements ---
// A `<div onClick>` takes no focus and ignores Enter/Space; `lib/a11yKeyboard.js`'s `clickableProps(handler)` (role + tabIndex + Enter/Space `onKeyDown`) is the repair.
export const CLICKABLE_HOST_TAGS = ['div', 'span', 'li', 'tr', 'td', 'section', 'article'];

// An `onClick` whose whole body is `e.stopPropagation()` is a propagation shim (e.g. a drag handle inside a clickable row), not an
// activation target; a role plus tab stop would add a dead stop.
export const PROPAGATION_SHIM_HANDLER = /^\(?\s*\w*\s*\)?\s*=>\s*\{?\s*\w+\s*\.\s*stopPropagation\(\)\s*;?\s*\}?$/;
export const BARE_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

// Roles whose keyboard contract does NOT live on the element, so a tab stop would be the defect:
//   - `presentation`/`none` (dismiss scrims under Modal/Drawer/palette; Esc on the owner is the keyboard route).
//   - `option`, focus-managed by its composite parent (CmdKSearch result rows).
//   - `dialog`/`alertdialog` on a click-to-dismiss surface (media/MediaLightbox), closed with Esc.
// Only roles the tree renders: seeding `tab`/`menuitem`/... early would exempt a `<div role="tab" onClick>` with no focus-managing parent.
// `button` and `link` are excluded permanently; they promise activation ON the element.
export const SELF_MANAGED_CLICK_ROLES = new Set([
  'presentation', 'none', 'dialog', 'alertdialog', 'option',
]);

// Attribute NAMES written on an opening tag, treating quoted values and brace expressions as opaque so `title=" alt="` is not accepted as an alt.
export function tagAttributes(tag) {
  const names = new Set();
  // Every SPREAD expression on the tag: `clickableProps` only counts when spread onto the element, not named in a `title` string or built and dropped.
  let spreads = '';
  for (let i = 0; i < tag.length; i++) {
    const char = tag[i];
    if (char === '"' || char === "'" || char === '`') { i = skipString(tag, i); continue; }
    if (char === '{') {
      const end = matchingBraceEnd(tag, i);
      if (end === -1) break;
      const body = tag.slice(i + 1, end);
      if (body.trimStart().startsWith('...')) spreads += `${body}\n`;
      i = end;
      continue;
    }
    const name = /^[A-Za-z_$][\w$:.-]*/.exec(tag.slice(i))?.[0];
    if (!name) continue;
    let after = i + name.length;
    while (/\s/.test(tag[after])) after++;
    if (tag[after] === '=') names.add(name);
    i = after - 1;
  }
  return { names, spreads };
}

// The shim inline, or hoisted to a named arrow in the same file. Resolved by name across the file, so a name declared more than once resolves to nothing and the element is reported.
export function isPropagationShim(src, handler) {
  if (PROPAGATION_SHIM_HANDLER.test(handler)) return true;
  if (!BARE_IDENTIFIER.test(handler)) return false;
  const declarations = [...src.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${handler}\\s*=\\s*([^;\\n]+)`, 'g'))];
  return declarations.length === 1 && PROPAGATION_SHIM_HANDLER.test(declarations[0][1].trim());
}

function hasReachableClickTarget(src, name, tag) {
  const { names, spreads } = tagAttributes(tag);
  if (!names.has('onClick')) return true;
  // Biome's useKeyWithClickEvents already catches bare clicks on these hosts
  // except table rows. Keep the checks that require a reachable keyboard
  // target even if a key handler is present, or custom roles manage focus.
  if (name !== 'tr' && !names.has('role') && !names.has('aria-hidden')
    && !['onKeyDown', 'onKeyUp', 'onKeyPress'].some((key) => names.has(key))) return true;
  if (isPropagationShim(src, normalizedAttributeValue(attributeValue(tag, 'onClick')) ?? '')) return true;
  // `clickableProps(` is the canonical spelling.
  if (/\bclickableProps\s*\(/.test(spreads)) return true;
  if (normalizedAttributeValue(attributeValue(tag, 'aria-hidden')) === 'true') return true;
  const role = normalizedAttributeValue(attributeValue(tag, 'role'));
  if (role !== null && SELF_MANAGED_CLICK_ROLES.has(role)) return true;
  // The explicit role+tabIndex+onKeyDown triple is the escape hatch. A PARTIAL triple is not (`role="button"` with no tab stop is unreachable), nor is `tabIndex={-1}`.
  if (!names.has('role') || !names.has('tabIndex') || !names.has('onKeyDown')) return false;
  return !(normalizedAttributeValue(attributeValue(tag, 'tabIndex')) ?? '').startsWith('-');
}

// Bare table-row clicks and click targets with incomplete custom keyboard semantics.
export function* unreachableClickTargets(src) {
  if (!src.includes('onClick') || !/<tr(?=[\s/>{])|onKey|role\s*=|aria-hidden\s*=/.test(src)) return;
  for (const name of CLICKABLE_HOST_TAGS) {
    for (const node of forEachOpeningTag(src, name)) {
      if (node.tag.includes('onClick') && !hasReachableClickTarget(src, name, node.tag)) yield node;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Conditional error renders must announce themselves (#7266): an inert <div> announces nothing (WCAG 4.1.3); use <Banner> or an explicit role.

// Host elements that carry the failure text; links/buttons are reached by tabbing and components own their semantics.
export const ERROR_TEXT_HOST_TAGS = new Set(['div', 'p', 'span', 'section', 'article']);
// Block-level host containers that carry error-toned banners/validation text even when the guard doesn't name `err`.
export const ERROR_TONED_CONTAINER_TAGS = new Set(['div', 'p', 'section', 'article']);
export const ERROR_TONE_CLASS = /\b(?:border|bg|text)-port-error\b/;

// role="alert"/"status" carry implicit live semantics; aria-live is the
// explicit spelling. Any of the three (including dynamic role ternaries such as
// `role={ok ? 'status' : 'alert'}`) satisfies the rule.
export const LIVE_REGION_ATTRIBUTE = /(?:^|\s)(?:aria-live\s*=|role\s*=\s*(?:["'{]\s*)?["']?(?:alert|status|log|progressbar)\b)/;
export const hasLiveRegion = (tag) => {
  if (LIVE_REGION_ATTRIBUTE.test(tag)) return true;
  const roleAttr = attributeValue(tag, 'role');
  return roleAttr !== null && /['"](?:alert|status|log|progressbar)['"]/.test(roleAttr);
};

// The expression directly guarding the element at `index`, or null when it is not the direct result of a `{… && <tag>}` render.
export const guardExpressionBefore = (src, index) => {
  let i = index - 1;
  while (i >= 0 && /[\s(]/.test(src[i])) i -= 1;
  if (i < 1 || src[i] !== '&' || src[i - 1] !== '&') return null;
  const end = i - 1;
  let start = end;
  // Walk back to the `{` opening the JSX expression container. `>` does NOT stop the walk: inside a guard it is a comparison or arrow tail.
  while (start > 0 && !'{};'.includes(src[start - 1])) start -= 1;
  if (start === 0 || src[start - 1] !== '{') return null;
  const expression = src.slice(start, end).trim();
  // A guard holds no `<`; its presence means the walk crossed the enclosing element's opening tag (JSX text with a bare `&&`).
  return expression.includes('<') ? null : expression;
};

// The last path segment names the value (`status.error`), so `preferredTone` nested in a live section isn't matched by substring.
export const ERROR_NAMED_SEGMENT = /(?:error|^errs?$)/i;
export const guardsOnError = (expression) => {
  // `{a && b && <div>}` guards on the LAST operand, `{c ? x : y && <div>}` on the last ternary arm. `?(?!\.)` keeps the peel from eating optional chaining.
  const operand = expression.split('&&').pop().split(/\?(?!\.)|:/).pop().trim();
  // A NEGATED error guard renders the SUCCESS path, which must not be announced as a status.
  if (operand.startsWith('!') && !operand.startsWith('!=')) return false;
  const segments = operand.split(/[.[\]()]/).map((part) => part.trim()).filter(Boolean);
  const namesError = (text) => Boolean(text) && ERROR_NAMED_SEGMENT.test(text);
  // Only a truthiness check counts: `status !== 'error'` is a SUCCESS guard.
  const comparison = operand.match(/(!|=)==?/);
  if (comparison) {
    // `x !== y` is the success path or a detail beside an already-visible error.
    if (comparison[1] === '!') return false;
    const right = operand.slice(comparison.index + comparison[0].length).trim();
    // `error === null` is the success branch spelled the other way round.
    if (/^(?:null|undefined|false|''|""|0)$/.test(right)) return false;
    return namesError(right) || namesError(segments[0]) || namesError(segments.at(-1));
  }
  // The tail names the value (`status.error`), but a standard Error is read through its properties, so the ROOT names it too (`error.message`).
  return namesError(segments.at(-1)) || namesError(segments[0]);
};

// Shared UI primitives that own their own live region role.
export const LIVE_REGION_COMPONENTS = new Set([
  'Banner',
  'InlineStatus',
  'BrailleSpinner',
  'ListLoadError',
  'LoadFailedState',
]);

// A live region already covers the element (an ancestor, or one it renders); otherwise the text is silent.
export const announcesTag = (node) => Boolean(node.tag && (hasLiveRegion(node.tag) || LIVE_REGION_COMPONENTS.has(node.name)));

export const isCoveredByLiveRegion = (node, nodes) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (announcesTag(parent)) return true;
  }
  return nodes.some((other) => announcesTag(other) && isDescendantOf(other, node));
};

export const isDescendantOf = (node, ancestor) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
};

// Conditional renders deliberately not announced, keyed by guard EXPRESSION so an edit above can't retire or resurrect an entry.
export const JUSTIFIED_SILENT_ERROR_RENDERS = new Map([
  // A truncation qualifier inside the <p> that already reports the count; a clause, not a message.
  ['src/components/apps/tabs/DatadogTab.jsx', new Set(['errors.length >= 100'])],
  // Guards the whole ingest-history section; the error text renders inside <InfiniteScrollFooter>, which declares role="alert" (invisible to a one-file walk).
  ['src/components/brain/YoutubeIngestSettings.jsx', new Set([
    '(ingests.length > 0 || ingestsPage.loading || Boolean(ingestsPage.error))',
  ])],
  // Static fork ahead/behind comparison; only styled red when diverged.
  ['src/components/apps/tabs/RepositoryCard.jsx', new Set([
    'showForkComparison && fork?.available && (fork.ahead > 0 || fork.behind > 0)',
  ])],
  // Live character counters styled red when over limit, not error banners.
  ['src/components/catalog/ingredient/SheetFields.jsx', new Set(['showVideoCount'])],
  ['src/components/universe/CharacterDetailEditor.jsx', new Set(['showVideoCount'])],
  // Static historical list item details / task metadata / dashboard counts / analytics summaries.
  ['src/components/cos/AutomationOptimizerChanges.jsx', new Set(['change.rejection'])],
  ['src/components/creative-commission/RenderHistory.jsx', new Set(['launchProblem && (r.reason || r.error)'])],
  ['src/components/cos/tabs/TaskItemDetails.jsx', new Set(["task.metadata.blockedCategory === 'task-approval'"])],
  ['src/components/dashboard/widgets/CosDashboardWidget.jsx', new Set(['learningSummary?.skipped > 0'])],
  ['src/components/meatspace/post/PostAnalyticsSection.jsx', new Set(['trendDelta != null'])],
  // Inline delete confirmation bar with action buttons (user-initiated disclosure).
  ['src/components/digital-twin/tabs/PersonasTab.jsx', new Set(['confirmDeleteId === persona.id'])],
  // Displays a preset's negative prompt string, not an error.
  ['src/components/media/UniverseStylePicker.jsx', new Set(['activePreset?.negativePrompt'])],
  // Diff "before" removed line in red strikethrough.
  ['src/components/projectReview/ProjectReviewCard.jsx', new Set(['edit.before'])],
  // Interactive RPG "Roll Damage" action panel.
  ['src/pages/CharacterSheet.jsx', new Set(["activeAction === 'damage'"])],
]);

// Cheap prechecks before the walk: a file that never writes `&& <div` cannot hold the shape, and lexing costs a full pass.
export const MAY_GUARD_ERROR_RENDER = /&&\s*\(?\s*<(?:div|p|span|section|article)[\s>/]/;

export function* silentErrorRenders(src, file) {
  if (!MAY_GUARD_ERROR_RENDER.test(src) || !/err/i.test(src)) return;
  // Materialized only once a candidate is found; few files reach it.
  let nodes = null;
  for (const node of forEachOpeningTag(src)) {
    if (!ERROR_TEXT_HOST_TAGS.has(node.name)) continue;
    if (hasLiveRegion(node.tag)) continue;
    const expression = guardExpressionBefore(src, node.index);
    if (!expression) continue;
    const isErrorTonedBlock = ERROR_TONED_CONTAINER_TAGS.has(node.name) && ERROR_TONE_CLASS.test(node.tag);
    if (!guardsOnError(expression) && !isErrorTonedBlock) continue;
    nodes ??= [...forEachOpeningTag(src)];
    if (isCoveredByLiveRegion(node, nodes)) continue;
    if (JUSTIFIED_SILENT_ERROR_RENDERS.get(file)?.has(expression)) continue;
    yield node;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Inline <Loader2> spinners outside interactive controls must sit inside a live region
// (e.g. <InlineStatus> or role="status") so screen readers announce loading transitions (WCAG 4.1.3).

// Interactive controls whose own label/disabled state already owns busy feedback.
export const LOADER_CONTROL_ANCESTORS = new Set([
  'button', 'a', 'Button', 'Link', 'NavLink', 'FilePickerButton',
]);

// Loader2 nodes deliberately exempt because a single-file parent walk cannot see the
// consuming button or sibling/wrapper live region; keyed by normalized opening tag.
export const JUSTIFIED_SILENT_LOADER_RENDERS = new Map([
  // Icon map rendered inside a pre-agent checklist section with aria-busy.
  ['src/components/cos/tabs/PreflightProgress.jsx', new Set([
    '<Loader2 size={13} aria-hidden="true" className="text-port-accent animate-spin" />',
  ])],
  // Helper returning a spinner consumed inside <button> labels.
  ['src/components/music/daw/DawSunoDrawer.jsx', new Set([
    '<Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />',
  ])],
  // Row icon helper consumed inside a <button> label.
  ['src/components/sharing/ShareToButton.jsx', new Set([
    '<Loader2 size={14} className="animate-spin text-port-accent" aria-hidden="true" />',
  ])],
  // Loading icon rendered inside Toast's role="status" live region.
  ['src/components/ui/Toast.jsx', new Set([
    '<Loader2 size={14} aria-hidden="true" className="animate-spin" />',
  ])],
  // Decorative spinner paired with a sibling <span role="status"> so cancel buttons aren't re-announced.
  ['src/components/writers-room/WritersRoomDock.jsx', new Set([
    '<Loader2 size={12} aria-hidden="true" className="animate-spin text-port-accent" />',
  ])],
  // Step status icon helper rendered inside step rows.
  ['src/pages/CatalogIngest.jsx', new Set([
    '<Loader2 className="w-4 h-4 text-port-accent animate-spin flex-shrink-0" aria-hidden="true" />',
  ])],
]);

export const normalizedLoaderTag = (tag) => tag.replace(/\s+/g, ' ').trim();

export function* silentLoaderRenders(src, file) {
  if (!src.includes('<Loader2')) return;
  for (const node of forEachOpeningTag(src, 'Loader2')) {
    let covered = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (LOADER_CONTROL_ANCESTORS.has(parent.name) || announcesTag(parent)) {
        covered = true;
        break;
      }
    }
    if (covered) continue;
    if (JUSTIFIED_SILENT_LOADER_RENDERS.get(file)?.has(normalizedLoaderTag(node.tag))) continue;
    yield node;
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// A live region is read again in full on every change, so what moves while a job runs (a percent, a step count, an elapsed time)
// and the job's own Cancel or Stop button belong beside it: `ui/JobProgress.jsx`. One-time results ("Verified 12 of 12") stay allowed.

const MOVING_VALUE = '\\b(?:percent|pct|progress|step|current|processed|done)\\b';
const MOVING_NUMBER = new RegExp(
  `\\{[^{}]*${MOVING_VALUE}[^{}]*\\}\\s*(?:%|(?:of|/)\\s*\\$?\\{)|\\b(?:elapsed(?:Sec|Seconds)?|eta)\\b|<\\w*Elapsed\\b`,
);
const JOB_CONTROL = /cancel|\bstop(?!Propagation)/i;
const PROGRESS_BAR = /<(?:ProgressBar|progress)\b/;

const isStatusRegion = (node) => ['InlineStatus', 'BrailleSpinner'].includes(node.name)
  // A component's tag also holds the markup of its props; those elements are nodes of their own.
  || (/^[a-z]/.test(node.name) && /\bstatus\b|\bpolite\b/.test(`${attributeValue(node.tag, 'role')} ${attributeValue(node.tag, 'aria-live')}`));

export function* chattyLiveRegions(src) {
  if (!/status|polite|BrailleSpinner/i.test(src)) return;
  let nodes = null;
  for (const node of forEachOpeningTag(src)) {
    if (!node.name || !isStatusRegion(node)) continue;
    nodes ??= [...forEachOpeningTag(src)];
    const inside = nodes.filter((other) => isDescendantOf(other, node));
    const sourceOf = (child) => src.slice(child.index, child.matchingClose?.index ?? child.contentStart);
    // A bar states its value as an attribute, which is not text of the region.
    const text = inside.filter((child) => PROGRESS_BAR.test(child.tag)).reduce((body, bar) => body.replace(bar.tag, ''), sourceOf(node));
    const named = [...text.matchAll(/(?<!\$)\{(\w+)\}/g)].map(([, name]) => src.match(new RegExp(`\\bconst ${name} = ([^;]+);`))?.[1] ?? '');
    const button = inside.find((child) => /button$/i.test(child.name ?? '') && JOB_CONTROL.test(child.name + sourceOf(child)));
    if (button || MOVING_NUMBER.test([text, ...named].join('\n'))) yield node;
  }
}


// Every rule asks the same question of every tracked file, so they share one scan per tag (two copies re-lex ~11MB and could drift on "unnamed").
export const unnamedAnchorsByTag = new Map();
export const unnamedControlAnchors = (tagName) => {
  const cached = unnamedAnchorsByTag.get(tagName);
  if (cached) return cached;
  const anchors = new Set();
  for (const file of trackedJsxFiles()) {
    // Masking only removes text: a raw source that never spells the tag has none masked.
    if (!rawSourceOf(file).includes(`<${tagName}`)) continue;
    const scanSrc = maskedSourceOf(file);
    for (const node of forEachOpeningTag(scanSrc, tagName)) {
      if (hasAccessibleControlName(scanSrc, node, tagName, file)) continue;
      anchors.add(controlSourceAnchor(file, scanSrc, node, tagName));
    }
  }
  unnamedAnchorsByTag.set(tagName, anchors);
  return anchors;
};

// One rule per tag so a failure names the tag. `remedy` rides on the rule because the fix differs (a form control wants a `<label>`, a link
// wants its own text; `aria-label` is the fallback for both). A rule with no `allowlist` has none by design: every <input> and <a> is named
// at the control (never via an `aria-label` that shadows a visible label, and a link's `title` alone is not a name).
export const CONTROL_NAME_RULES = [
  { tag: 'input', issue: '#4297', remedy: 'add aria-label/aria-labelledby or an explicit/implicit <label>, or exclude type="hidden"' },
  { tag: 'select', listName: 'PREEXISTING_SELECT_TEXTAREA_NAME_ALLOWLIST', allowlist: PREEXISTING_SELECT_TEXTAREA_NAME_ALLOWLIST, issue: '#4309', remedy: 'add aria-label/aria-labelledby or an explicit/implicit <label>' },
  { tag: 'textarea', listName: 'PREEXISTING_SELECT_TEXTAREA_NAME_ALLOWLIST', allowlist: PREEXISTING_SELECT_TEXTAREA_NAME_ALLOWLIST, issue: '#4309', remedy: 'add aria-label/aria-labelledby or an explicit/implicit <label>' },
  { tag: 'LimitedTextarea', issue: '#22578', remedy: 'add aria-label/aria-labelledby or an explicit/implicit <label>' },
  { tag: 'a', issue: '#5674', remedy: 'an icon-only link is announced as bare "link" — give it visible text or an aria-label naming the destination; a title alone is not read as the accessible name, and an aria-hidden icon leaves the name empty' },
];

// Fixtures are scanned as if they lived here so relative imports like `../ui/FormField` resolve against real components; only the directory matters.
export const FIXTURE_HOST = 'src/components/settings/FixtureHost.jsx';
// Reads the control off the same tag index as the real scan, so a fixture asks the recognizer what a tracked file would.
export const isNamed = (src, tagName = 'input', file = FIXTURE_HOST) => {
  const [node] = forEachOpeningTag(src, tagName);
  return node !== undefined && hasAccessibleControlName(src, node, tagName, file);
};
// The id-keyed half: is a control with this `id` named by a wrapper the source renders?
export const namesId = (src, id) => isNamedByWrapper(src, { id });

