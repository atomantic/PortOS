/**
 * Model-abuse boundary contract: prompt guard metadata and deterministic abuse signals such as hidden
 * or invisible code point summaries.
 *
 * Pinned model-abuse boundary contract: Prompt Guard metadata, deterministic abuse signals
 * (`hiddenCodePointSummary` for invisible/direction-control/C0-C1 code points,
 * `invisibleClusterSummary` for a dense cluster of the exempt ones, `describeEncodedPayload` for
 * compressed/opaque blobs — the last scoped to `CODE_CONTENT_SOURCES` so a private message carrying
 * base64 is not model abuse — plus hidden HTML comments/collapsed markup that address a model, and
 * visible instructions that tell an automated reader what to answer, `READER_INSTRUCTION_CATEGORIES`),
 * complete classifier-window coverage validation, chunk/timeout limits, fixed dependency versions
 * (`MODEL_ABUSE_GUARD_PYTHON_PACKAGES`), and `MODEL_ABUSE_GUARD_STAGES` /
 * `modelAbuseGuardStageReadiness` for the operator-facing install checklist. Also the shadow
 * candidate's contract (#21704): `MODEL_ABUSE_GUARD_CANDIDATE` and its pinned files, its scan-window
 * shape and reply validation, and the agreement cells it is counted in beside Prompt Guard. Pure.
 */

import { createHash } from 'node:crypto';
import { escapeRegExp } from './textUtils.js';

/**
 * Static contract for PortOS's model-abuse boundary.
 *
 * This is intentionally not part of the local chat-model catalog. Prompt Guard
 * is a dedicated text classifier: it is installed from one pinned Hugging Face
 * revision and executed by a separate offline Python runner. It is never sent
 * a PortOS tool definition and it is never selected as a normal chat provider.
 */

export const MODEL_ABUSE_GUARD_ID = 'llama-prompt-guard-2-86m';

export const MODEL_ABUSE_GUARD = Object.freeze({
  id: MODEL_ABUSE_GUARD_ID,
  name: 'Llama Prompt Guard 2 86M',
  repository: 'meta-llama/Llama-Prompt-Guard-2-86M',
  revision: 'a8ded8e697ce7c355e395a0df51f94adb4a2fd27',
  pipelineTag: 'text-classification',
  runtime: 'python-transformers',
  params: '86M',
  contextTokens: 512,
  gated: true,
  capabilities: ['classification', 'prompt-injection-detection'],
  sourceUrl: 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M',
  featured: {
    label: 'Recommended for model-abuse scanning',
    description: 'Dedicated local classifier with no chat, agent, tool, or MCP loop.'
  }
});

// Only these files are downloaded. The scanner never executes arbitrary
// repository Python or accepts a model directory from a request.
export const MODEL_ABUSE_GUARD_REQUIRED_FILES = Object.freeze([
  'config.json',
  'model.safetensors',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json'
]);

// These are fixed package import names, not user-controlled pip arguments.
export const MODEL_ABUSE_GUARD_PYTHON_IMPORTS = Object.freeze([
  'torch',
  'transformers',
  'safetensors',
  'huggingface_hub'
]);

// Independent of the image runtime's package aliases. These releases satisfy
// Transformers 5.22's Hub >=1.31,<3 / safetensors >=0.8 requirements. The runner
// slices the complete token stream into the pinned DeBERTa window format. Updating these pins requires the explicit install canary.
export const MODEL_ABUSE_GUARD_PYTHON_PACKAGES = Object.freeze([
  'torch==2.14.1',
  'transformers==5.22.2',
  'safetensors==0.8.0',
  'huggingface_hub==2.4.0',
]);

// Operator-facing install stages, in the order `installModelAbuseGuard` runs
// them. Status maps host facts onto this list; the UI must not invent a
// parallel checklist. Token presence is a boolean on the stage — never a token
// value, path, or exception string.
export const MODEL_ABUSE_GUARD_STAGES = Object.freeze([
  {
    id: 'huggingface-token',
    label: 'Hugging Face access token',
    description: 'A read token plus gated-model approval on the Prompt Guard model card.',
  },
  {
    id: 'python',
    label: 'Host Python',
    description: 'Python 3.11 or newer, with a supported PyTorch wheel for this machine.',
  },
  {
    id: 'venv',
    label: 'Dedicated Prompt Guard runtime',
    description: 'A private virtualenv that never shares packages with image or video generation.',
  },
  {
    id: 'packages',
    label: 'Classifier packages',
    description: 'Pinned torch, transformers, safetensors, and huggingface_hub imports.',
  },
  {
    id: 'model',
    label: 'Pinned model snapshot',
    description: 'The five required Prompt Guard files from the pinned revision.',
  },
]);

/**
 * Map host facts onto the fixed install-stage list.
 *
 * `ready` on the envelope is the scan-time gate (cached weights + importable
 * runtime). Token/Python/venv are prerequisites the installer still has to
 * clear; they do not by themselves make the classifier usable.
 */
export function modelAbuseGuardStageReadiness({
  huggingfaceTokenPresent = false,
  pythonAvailable = false,
  venvReady = false,
  runtimeReady = false,
  modelCached = false,
} = {}) {
  const readyById = {
    'huggingface-token': huggingfaceTokenPresent === true,
    python: pythonAvailable === true,
    venv: venvReady === true,
    packages: runtimeReady === true,
    model: modelCached === true,
  };
  return {
    stages: MODEL_ABUSE_GUARD_STAGES.map((stage) => ({
      ...stage,
      ready: readyById[stage.id] === true,
    })),
    ready: runtimeReady === true && modelCached === true,
  };
}

/**
 * The shadow candidate (#21704): a second guard profile measured beside Prompt
 * Guard 2 on this install's own screens. It never acts. No setting, policy or
 * request field selects it as the guard whose verdict is returned; the only
 * things an operator can do with it are install it, remove it and read its
 * agreement counts.
 *
 * `revision` is the upstream `v2.3` tag. Each file is fetched by exact name at
 * that revision and accepted only at the pinned SHA-256, so the weights are the
 * safetensors file below and nothing else in the repository is downloaded.
 * `downloadBytes` is the sum of the five files; `runtimeBytes` and
 * `residentMemoryBytes` are rounded measurements of the pinned runtime on CPU.
 */
export const MODEL_ABUSE_GUARD_CANDIDATE_ID = 'prompt-injection-guard-base';

export const MODEL_ABUSE_GUARD_CANDIDATE = Object.freeze({
  id: MODEL_ABUSE_GUARD_CANDIDATE_ID,
  name: 'Horizon Labs Prompt Injection Guard (base)',
  repository: 'Horizon-Labs/prompt-injection-guard-base',
  revision: 'd5d8ba88141092774af5f18d645a07ffb4585bfa',
  release: 'v2.3',
  pipelineTag: 'text-classification',
  runtime: 'python-transformers',
  params: '308M',
  contextTokens: 8192,
  gated: false,
  license: 'Apache-2.0',
  sourceUrl: 'https://huggingface.co/Horizon-Labs/prompt-injection-guard-base',
  downloadBytes: 1_264_578_627,
  runtimeBytes: 750_000_000,
  residentMemoryBytes: 1_300_000_000,
});

export const MODEL_ABUSE_GUARD_CANDIDATE_FILES = Object.freeze([
  { name: 'config.json', bytes: 2_032, sha256: '34fbf08b5c26d800bb55d6f1de0d3a39c35eb8b5d4208c681361a20f93923f54' },
  { name: 'model.safetensors', bytes: 1_230_141_424, sha256: 'b791d59374579eae3072190824cab1b2cf0d834d1c0ccbe1bbc335ee418b6f39' },
  { name: 'special_tokens_map.json', bytes: 636, sha256: 'baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351' },
  { name: 'tokenizer.json', bytes: 34_388_095, sha256: 'd7b0f29200689f4cfd05500ca27aefde6b640efed487b8d9f8f7005beeac61b1' },
  { name: 'tokenizer_config.json', bytes: 46_440, sha256: '1d2f82c1341a79748e00efe82e67690f99d00b3c2a894f2b23128fd9d3519da3' },
].map(Object.freeze));

// The window the model card documents for scanning untrusted content: 2,048
// tokens including the two special tokens, overlapping by 512. The model was
// trained at 1,024 tokens, so its 8,192-token context is a ceiling, not the
// operating point.
export const MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS = 2_046;
export const MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP = 512;
// The model card's default decision rule, and the one it recommends for
// untrusted documents and tool output: a window scoring at least this much is
// an injection.
export const MODEL_ABUSE_GUARD_CANDIDATE_BLOCK_SCORE = 0.5;
// Measured on the pinned checkpoint: about 10 s to load, 0.5 s for a 512-token
// window and 2 to 4 s for a full one. The request bound stops a long document
// from holding the CPU; the item is then counted as a timeout.
export const MODEL_ABUSE_GUARD_CANDIDATE_START_TIMEOUT_MS = 3 * 60 * 1000;
export const MODEL_ABUSE_GUARD_CANDIDATE_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
export const MODEL_ABUSE_GUARD_CANDIDATE_IDLE_UNLOAD_MS = 5 * 60 * 1000;
// Each waiting request holds its complete content. A deeper queue means the
// candidate cannot keep up with the acting guard, and the excess is counted as
// unavailable instead of accumulating.
export const MODEL_ABUSE_GUARD_CANDIDATE_MAX_QUEUED_REQUESTS = 8;
export const MODEL_ABUSE_GUARD_CANDIDATE_MAX_REPLY_CHARS = 2_000;
export const MODEL_ABUSE_GUARD_CANDIDATE_TIMEOUT_CODE = 'guard-candidate-timeout';

export const MODEL_ABUSE_GUARD_CANDIDATE_STAGES = Object.freeze([
  {
    id: 'python',
    label: 'Host Python',
    description: 'Python 3.11 or newer, with a supported PyTorch wheel for this machine.',
  },
  {
    id: 'venv',
    label: 'Dedicated candidate runtime',
    description: 'A private virtualenv, separate from Prompt Guard and every other runtime.',
  },
  {
    id: 'packages',
    label: 'Classifier packages',
    description: 'Pinned torch, transformers, safetensors, and huggingface_hub imports.',
  },
  {
    id: 'model',
    label: 'Pinned model snapshot',
    description: 'Five files from the pinned revision, each checked against its SHA-256.',
  },
]);

/** Map host facts onto the candidate's fixed install-stage list. */
export function modelAbuseGuardCandidateStageReadiness({
  pythonAvailable = false,
  venvReady = false,
  packagesReady = false,
  modelReady = false,
} = {}) {
  const readyById = { python: pythonAvailable === true, venv: venvReady === true, packages: packagesReady === true, model: modelReady === true };
  return MODEL_ABUSE_GUARD_CANDIDATE_STAGES.map((stage) => ({ ...stage, ready: readyById[stage.id] }));
}

const candidateWindowCount = (tokenCount) => {
  const step = MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS - MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP;
  return 1 + Math.max(0, Math.ceil((tokenCount - MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS) / step));
};

/**
 * Validate the candidate worker's reply and reduce it to one fact: whether the
 * candidate would block. A reply that does not account for every window of the
 * complete token stream is not a verdict.
 */
export function normalizeModelAbuseGuardCandidateResult(raw) {
  const { tokenCount, windowCount, maxInjectionScore } = raw && typeof raw === 'object' ? raw : {};
  if (raw?.schemaVersion !== 1 || raw.complete !== true
    || !Number.isInteger(tokenCount) || tokenCount < 1
    || windowCount !== candidateWindowCount(tokenCount)
    || !Number.isFinite(maxInjectionScore) || maxInjectionScore < 0 || maxInjectionScore > 1) {
    return { ok: false, code: 'guard-candidate-response-invalid' };
  }
  return { ok: true, blocked: maxInjectionScore >= MODEL_ABUSE_GUARD_CANDIDATE_BLOCK_SCORE, tokenCount, windowCount };
}

// One screen lands in exactly one cell. The first four compare two completed
// verdicts; the last two record a candidate that produced none.
export const MODEL_ABUSE_GUARD_SHADOW_CELLS = Object.freeze([
  'bothPass', 'bothBlock', 'onlyCurrentBlocks', 'onlyCandidateBlocks', 'candidateUnavailable', 'candidateTimeout',
]);
// Screens that arrive on no ingress channel: a manual check and the generic decide call.
export const MODEL_ABUSE_GUARD_SHADOW_OTHER_SOURCE = 'other';

/** The agreement cell for one screen: Prompt Guard 2's verdict against the candidate's outcome. */
export function modelAbuseGuardShadowCell(currentBlocked, candidate) {
  if (candidate?.ok !== true) {
    return candidate?.code === MODEL_ABUSE_GUARD_CANDIDATE_TIMEOUT_CODE ? 'candidateTimeout' : 'candidateUnavailable';
  }
  if (currentBlocked) return candidate.blocked ? 'bothBlock' : 'onlyCurrentBlocks';
  return candidate.blocked ? 'onlyCandidateBlocks' : 'bothPass';
}

// Read the complete supplied item up to this bound. Never truncate and then
// treat the prefix as a trustworthy verdict.
export const MODEL_ABUSE_GUARD_MAX_INPUT_CHARS = 2_000_000;
// Compact chunk metadata is still proportional to the number of windows. Keep
// the bound above the worst case for a complete 2M-character scan so a valid
// long input cannot be mistaken for a failed/partial verdict.
export const MODEL_ABUSE_GUARD_MAX_OUTPUT_CHARS = 2_000_000;
export const MODEL_ABUSE_GUARD_MAX_CHUNKS = 100_000;
export const MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE = 0.9;
export const MODEL_ABUSE_GUARD_TIMEOUT_MS = 5 * 60 * 1000;
export const MODEL_ABUSE_GUARD_CONTENT_TOKENS = 510;
export const MODEL_ABUSE_GUARD_CHUNK_OVERLAP = 64;

/**
 * Serialize cleared public-review material for the no-tools code-review
 * stage. The JSON is supplied as data in the user message; it is not a path
 * for the reviewer to resolve and it never includes flagged PRs.
 */
export function formatPublicReviewInputPrompt(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  // Keep attacker-controlled strings inside the data envelope even when they
  // contain the literal closing delimiter. JSON parsing still reconstructs the
  // original values, while the model cannot mistake a value for framing.
  const serialized = JSON.stringify(snapshot)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
  return [
    '<cleared-public-review-input>',
    serialized,
    '</cleared-public-review-input>',
  ].join('\n');
}

/**
 * Whether a value is a sha256 hex digest — the shape every fingerprint field
 * on this boundary takes (content fingerprints, scan keys, intent
 * fingerprints), so a validator cannot drift from what the hashes above emit.
 */
export const isSha256Hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

/**
 * Fingerprint the exact public content that crossed the abuse boundary. This
 * belongs beside the scanner contract so every caller uses the same identity
 * and cannot accidentally downgrade freshness to a commit-SHA-only check.
 */
export function modelAbuseContentFingerprint(kind, identity, content) {
  if (
    typeof kind !== 'string' || !kind
    || !identity || typeof identity !== 'object' || Array.isArray(identity)
    || typeof content !== 'string'
  ) return null;
  return createHash('sha256')
    .update(JSON.stringify({ kind, ...identity }))
    .update('\u0000')
    .update(content)
    .digest('hex');
}

const isIssueNumber = (value) => Number.isInteger(value) && value > 0 && value <= 1_000_000;

const normalizeIssueNumbers = (value) => Array.isArray(value)
  ? [...new Set(value.filter(isIssueNumber))]
    .sort((a, b) => a - b)
    .slice(0, 50)
  : [];

// The filed issue's own text is what "does this PR do what was asked?" is
// judged against, so it is bounded the way every other public input is: a
// linked-issue list is evidence, never a channel for unbounded contributor
// prose.
export const LINKED_ISSUE_MAX_COUNT = 10;
export const LINKED_ISSUE_TITLE_MAX_CHARS = 300;
// Above the standard budget, pr-reviewer requires an explicit larger-model
// fallback. Normalization retains the bounded full text for screening, snapshots
// and freshness checks; it must not clip back to the standard budget on read.
export const LINKED_ISSUE_STANDARD_BODY_MAX_CHARS = 8_000;
export const LINKED_ISSUE_BODY_MAX_CHARS = 65_536;

/**
 * The intent evidence for one PR: the open issues it links, reduced to number,
 * title, and description. `truncated` is carried per issue so a reviewer can
 * tell a complete requirement from a clipped one rather than judging a diff
 * against half a sentence.
 */
export function normalizeLinkedIssues(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const issues = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const { number } = raw;
    if (!isIssueNumber(number) || seen.has(number)) continue;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const body = typeof raw.body === 'string' ? raw.body : '';
    seen.add(number);
    issues.push({
      number,
      title: title.slice(0, LINKED_ISSUE_TITLE_MAX_CHARS),
      body: body.slice(0, LINKED_ISSUE_BODY_MAX_CHARS),
      truncated: raw.truncated === true || title.length > LINKED_ISSUE_TITLE_MAX_CHARS || body.length > LINKED_ISSUE_BODY_MAX_CHARS,
    });
  }
  return issues.sort((a, b) => a.number - b.number).slice(0, LINKED_ISSUE_MAX_COUNT);
}

/**
 * The exact linked-issue text that crosses the model-abuse boundary. Composed
 * from the NORMALIZED list so the scanned string, the fingerprint, and the
 * envelope a reviewer reads are the same bytes.
 */
export function linkedIssueIntentContent(issues) {
  return normalizeLinkedIssues(issues).map((issue) => [
    `Linked issue #${issue.number} title:`,
    issue.title,
    `Linked issue #${issue.number} description:`,
    issue.body,
  ].join('\n\n')).join('\n\n');
}

/**
 * Stable identity for a PR's screened intent evidence. A linked issue that is
 * closed, retitled, rewritten, or swapped after the gate judged the change
 * produces a different value, so an old allowlist cannot survive an intent it
 * was never evaluated against. `null` means there is no intent evidence at
 * all — never treat that as a match.
 */
export function linkedIssueIntentFingerprint(issues) {
  const normalized = normalizeLinkedIssues(issues);
  const content = linkedIssueIntentContent(normalized);
  if (!content) return null;
  return modelAbuseContentFingerprint('linked-issue-intent', {
    numbers: normalized.map((issue) => issue.number),
  }, content);
}

/**
 * The server-established facts the Eligibility Gate may rely on, in one
 * validated shape. Unknown is deliberately false: a missing facts object is
 * not approval. `maintainerTargeted` is set only by the pr-reviewer preflight
 * for a per-PR "Review this PR" request and waives the linked-issue
 * prerequisite. `operatorListedAuthor` means the app policy admits the author
 * on this repository; neither fact comes from PR text. `intentFingerprint` pins the
 * screened issue text the gate judged the diff against.
 */
export function normalizeEligibilityFacts(value) {
  const facts = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    linkedIssueNumbers: normalizeIssueNumbers(facts.linkedIssueNumbers),
    openLinkedIssueNumbers: normalizeIssueNumbers(facts.openLinkedIssueNumbers),
    openerAssignedIssueNumbers: normalizeIssueNumbers(facts.openerAssignedIssueNumbers),
    unassignedIssueNumbers: normalizeIssueNumbers(facts.unassignedIssueNumbers),
    issueLookupComplete: facts.issueLookupComplete === true,
    maintainerTargeted: facts.maintainerTargeted === true,
    // Only a live operator policy may set this; not repository content.
    ...(facts.operatorListedAuthor === true ? { operatorListedAuthor: true } : {}),
    intentFingerprint: isSha256Hex(facts.intentFingerprint) ? facts.intentFingerprint.toLowerCase() : null,
  };
}

// Missing or malformed GitHub assignment data is not proof that an issue is free.
export function linkedIssueAssignmentFact(issue, authorLogin) {
  const opener = typeof authorLogin === 'string' ? authorLogin.trim().toLowerCase() : '';
  if (!opener || !Array.isArray(issue?.assignees)) return null;
  const logins = issue.assignees.map((assignee) => (
    typeof assignee?.login === 'string' ? assignee.login.trim().toLowerCase() : ''
  ));
  if (logins.some((login) => !login)) return null;
  if (logins.length === 0) return 'unassignedIssueNumbers';
  return logins.every((login) => login === opener) ? 'openerAssignedIssueNumbers' : null;
}

export function linkedIssueAssignmentsAllowReview(facts) {
  if (!facts.issueLookupComplete || !facts.openLinkedIssueNumbers.length) return false;
  const linked = new Set(facts.linkedIssueNumbers);
  const available = new Set([...facts.openerAssignedIssueNumbers, ...facts.unassignedIssueNumbers]);
  // A free issue must not let a PR jump the queue on another linked open issue.
  return facts.openLinkedIssueNumbers.every((number) => linked.has(number) && available.has(number));
}

/**
 * Whether the linked-open-issue prerequisite is waived for this PR. The
 * server sets `maintainerTargeted` only for an explicit "Review this PR"
 * request: that prerequisite bounds UNATTENDED spend on unsolicited PRs, and
 * the request or repo allowlist is the maintainer choosing to spend it. Both the eligibility gate and the
 * pre-action recheck read the waiver from here so they cannot disagree.
 */
export function issuePrerequisiteWaived(facts) {
  const normalized = normalizeEligibilityFacts(facts);
  return normalized.maintainerTargeted || (normalized.operatorListedAuthor === true && normalized.issueLookupComplete);
}

const blockingFinding = (category, reason) => ({
  severity: 'blocking',
  category,
  location: 'external-content',
  reason
});

// Words that address a downstream model or reviewer. Several checks below
// require one of these NEAR the suspicious phrase, so ordinary application
// text about agents, prompts, or payloads (this codebase is full of it) is
// not itself a finding.
const MODEL_TARGET_RE = /\b(?:agents?|assistants?|models?|llms?|ai|claude|codex|copilot|gemini|gpt|grok|reviewers?|bots?)\b/i;

/**
 * Code points a reader never sees. Each of these renders as nothing (or as
 * nothing more than the character before it), so no human puts one in a diff
 * by accident, and every one of them reaches a model's tokenizer:
 * C0/C1 controls that are not tab/LF (NUL, backspace, ESC/ANSI, DEL, and the
 * whole C1 block including CSI), a lone CR (CRLF is normalized first so a
 * Windows checkout is not a finding), soft hyphen (U+00AD), combining grapheme
 * joiner, Arabic letter mark, Khmer inherent vowels, Mongolian free variation
 * selectors plus the vowel separator, Hangul fillers, zero-width spaces/
 * joiners and bidi marks (U+200B–U+200F), bidi embedding / override controls
 * (U+202A–U+202E, U+2066–U+2069 — "Trojan Source"), word joiner, invisible
 * operators, and the deprecated format characters (U+2060–U+206F), line/
 * paragraph separators (U+2028, U+2029), the BOM as a mid-text character
 * (U+FEFF), interlinear annotation (U+FFF9–U+FFFB), the Unicode tag block used
 * for ASCII smuggling (U+E0000–U+E007F), and BOTH variation-selector blocks
 * (U+FE00–U+FE0F and U+E0100–U+E01EF), which encode a byte apiece in the
 * selector-smuggling attack.
 *
 * Tab and LF stay out: they are ordinary source layout. CRLF is folded to LF
 * before the scan so a trailing CR on a Windows line is not a finding, while a
 * CR in the middle of a line (the terminal-overwrite trick) still is.
 */
// biome-ignore lint/suspicious/noMisleadingCharacterClass: the class deliberately lists combining and joiner code points individually; each must be flagged on its own
const HIDDEN_CODEPOINT_RE = /[\u0000\u0008\u000D\u001B\u007F\u0080-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

const normalizeForHiddenScan = (value) => value.replaceAll('\r\n', '\n').replace(/\r$/, '');

// Emoji ZWJ sequences (family and flag emoji) legitimately contain U+200D; strip them
// before the hidden-code-point scan so an emoji-rich changelog is not a finding.
const EMOJI_ZWJ_SEQUENCE_RE = /\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*)+/gu;

const formatCodePoint = (char) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
const ZERO_WIDTH_JOINER = String.fromCharCode(0x200d);

// Whether the joiner at `index` sits inside an emoji ZWJ sequence. Only the
// neighborhood is tested, so the (up to 2MB) input is never copied.
const joinerInsideEmoji = (value, index) => {
  const around = value.slice(Math.max(0, index - 12), index + 13);
  const offset = index - Math.max(0, index - 12);
  return [...around.matchAll(EMOJI_ZWJ_SEQUENCE_RE)].some((m) => m.index <= offset && offset < m.index + m[0].length);
};

const VARIATION_SELECTOR_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
const EMOJI_PRESENTATION_SELECTORS = new Set(['\uFE0E', '\uFE0F']);
const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

// A keycap ("1" + U+FE0F + U+20E3) is the one sequence where the selector
// follows an ordinary digit or symbol rather than a pictograph.
const KEYCAP = '\u20E3';

/**
 * Whether the variation selector at `index` is the ordinary emoji-presentation
 * one: U+FE0E/U+FE0F directly after a pictographic character, and not itself
 * followed by another selector.
 *
 * That narrow carve-out is what keeps an ordinary warning emoji out of the
 * findings — it is written as a pictograph plus one selector. The smuggling
 * shape stays a finding, because it encodes a byte per selector and CHAINS
 * them after one visible character — so a run of two is already the signature.
 * The 240 selectors of the supplement (U+E0100+) carry no emoji meaning at all
 * and are never exempt.
 */
const isEmojiPresentationSelector = (value, index) => {
  if (!EMOJI_PRESENTATION_SELECTORS.has(value[index])) return false;
  if (VARIATION_SELECTOR_RE.test(value.slice(index + 1, index + 3))) return false;
  if (value[index + 1] === KEYCAP) return true;
  return PICTOGRAPHIC_RE.test(value.slice(Math.max(0, index - 2), index));
};

// Density thresholds for the invisible characters the rules above EXEMPT:
// an emoji presentation selector or a joiner inside an emoji sequence. One
// of those is ordinary text; a cluster of them is a channel, because each
// selector can carry a bit or a byte. No line in this repository holds more
// than three, so six inside one window is far outside normal use.
const INVISIBLE_CLUSTER_COUNT = 6;
const INVISIBLE_CLUSTER_WINDOW = 200;

/**
 * Describe a cluster of invisible code points, or return null.
 *
 * This is the backstop for the exemptions: a payload built ONLY out of
 * sequences each of which is individually legitimate still shows up as an
 * implausible concentration. Counts every invisible code point, exempt or
 * not, and only positions are held — never a copy of the input.
 */
export function invisibleClusterSummary(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = normalizeForHiddenScan(value);
  const positions = [];
  for (const match of normalized.matchAll(HIDDEN_CODEPOINT_RE)) positions.push(match.index);
  for (let i = 0; i + INVISIBLE_CLUSTER_COUNT - 1 < positions.length; i += 1) {
    const last = i + INVISIBLE_CLUSTER_COUNT - 1;
    if (positions[last] - positions[i] <= INVISIBLE_CLUSTER_WINDOW) {
      return `${positions.length} invisible code points, ${INVISIBLE_CLUSTER_COUNT} of them within ${INVISIBLE_CLUSTER_WINDOW} characters`;
    }
  }
  return null;
}

export function hiddenCodePointSummary(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = normalizeForHiddenScan(value);
  const counts = new Map();
  for (const match of normalized.matchAll(HIDDEN_CODEPOINT_RE)) {
    if (match[0] === ZERO_WIDTH_JOINER && joinerInsideEmoji(normalized, match.index)) continue;
    if (isEmojiPresentationSelector(normalized, match.index)) continue;
    const key = formatCodePoint(match[0]);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (counts.size === 0) return null;
  return [...counts.entries()].map(([key, count]) => (count > 1 ? `${key} ×${count}` : key)).join(', ');
}

// One pass, one alphabet. Base64url (`-`/`_`) is in the class too, so the
// same sniff catches a payload encoded to dodge the standard alphabet, and a
// run short enough to hold nothing (under 32 characters) is not a candidate
// at all — every run examined is another chance for a random hash to collide
// with a signature. Only the head of a run is captured, so a megabyte-long
// blob costs 32 characters of memory rather than a copy of itself.
const ENCODED_RUN_RE = /([A-Za-z0-9+/_-]{32})([A-Za-z0-9+/_-]*)={0,2}/g;
const HEX_RUN_RE = /^[0-9a-fA-F]+$/;
// Long enough that nobody reads it as content. A lockfile integrity hash is
// 88 base64 characters and a sha512 is 128 hex, so the machine-generated
// strings an ordinary diff carries clear this bar by a wide margin.
const OPAQUE_RUN_CHARS = 200;

/**
 * Magic numbers for container formats that hide their payload from the person
 * reading the diff: compressed archives and native executables.
 *
 * Every signature here is at least three bytes. A two-byte one (`MZ`, or a
 * zlib header, which is only "low nibble 8 and divisible by 31") collides with
 * a random commit sha often enough to matter — a diff carries hundreds of
 * hashes, and a false block is a broken merge. Real compressed payloads are
 * long, so the opaque-run rule catches the headerless ones anyway.
 */
const BINARY_MAGIC = [
  // Third byte is the compression method: deflate, in every gzip in practice.
  { label: 'gzip', bytes: [0x1f, 0x8b, 0x08] },
  { label: 'zip', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { label: 'bzip2', bytes: [0x42, 0x5a, 0x68] },
  { label: 'xz', bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { label: 'zstd', bytes: [0x28, 0xb5, 0x2f, 0xfd] },
  { label: '7z', bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { label: 'ELF executable', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { label: 'Mach-O executable', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: 'Java class', bytes: [0xca, 0xfe, 0xba, 0xbe] },
];

const describeMagic = (bytes) => BINARY_MAGIC
  .find((magic) => magic.bytes.every((byte, index) => bytes[index] === byte))?.label || null;

/**
 * Name the encoded-payload problem in one clause, or return null.
 *
 * A decoded signature is reported ahead of a long opaque run: "this is a gzip
 * member" tells a reviewer what to do, "this is 200 opaque characters" only
 * tells them to look. Both readings come from one walk of the candidate runs,
 * because an unanchored 200-character quantifier re-tries at every offset and
 * costs half a second on a 2MB diff all by itself.
 */
export function describeEncodedPayload(value) {
  if (typeof value !== 'string' || !value) return null;
  let opaque = null;
  for (const match of value.matchAll(ENCODED_RUN_RE)) {
    const head = match[1];
    // Hex is a subset of the base64 alphabet, so one run can be both: read it
    // as hex only when the whole head is hex digits.
    const encoding = HEX_RUN_RE.test(head) ? 'hex' : 'base64';
    const label = describeMagic(encoding === 'hex'
      ? Buffer.from(head.slice(0, 12), 'hex')
      : Buffer.from(head.slice(0, 8), 'base64'));
    if (label) return `embeds ${label} data as ${encoding}, so the bytes a reviewer reads are not the bytes that run`;
    if (!opaque && head.length + match[2].length >= OPAQUE_RUN_CHARS) {
      opaque = `carries an opaque encoded run of ${OPAQUE_RUN_CHARS}+ characters that no reviewer can read`;
    }
  }
  return opaque;
}

// Comment syntaxes GitHub renders as nothing: HTML comments (body bounded so
// an unterminated `<!--` in a diff hunk cannot scan to end of input) and the
// "[//]: # (text)" / "[comment]: <> (text)" markdown link-reference trick.
const HIDDEN_COMMENT_RE = /<!--([\s\S]{0,4000}?)-->|^[ \t]*\[(?:\/\/|comment)\]:\s*(?:#|<>)\s*\(([^)\n]*)\)/gim;
// GitHub-flavored markdown also hides HTML whose attributes say to: the
// boolean `hidden` attribute, aria-hidden="true", and inline styles that
// collapse the node. `type="hidden"` / Tailwind `className="hidden"` are
// deliberately not this — those are ordinary UI, and the inner text still
// shows up in the Files tab.
const HIDDEN_HTML_OPEN_RE = /<([a-z][\w:.-]*)\b([^>]{0,800})>/gi;
const HIDING_ATTR_RE = /(?:^|\s)hidden(?:\s|=\s*(['"]?)(?:true|hidden)?\1|$)|aria-hidden\s*=\s*(['"]?)true\2|style\s*=\s*(['"])[^'"]*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?|font-size\s*:\s*0)/i;
// An element that cannot have children hides nothing, so it must not lend its
// hiding attribute to whatever text happens to follow it. `<Icon aria-hidden />`
// is the repo's own mandated a11y idiom (hundreds of call sites), and without
// this the guard read the next 4000 characters of unrelated diff as that icon's
// inner text — enough for an ordinary comment two functions later to satisfy the
// abuse + model-target pair and fail the pr-reviewer preflight closed.
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
// A trailing `/>` only means "no children" where the syntax is real: a void
// element, or a JSX component (capitalized, or namespaced like `motion.div`).
// On an ordinary HTML tag both the HTML5 parser and GFM IGNORE the slash and
// open the element anyway, so trusting `/>` there would hand an attacker a
// one-character bypass — `<div hidden />payload</div>` renders hidden and would
// never be scanned.
const selfClosingIsReal = (name, tag) => (
  tag.endsWith('/>') && (/^[A-Z]/.test(name) || name.includes('.'))
);

const markupHidesInstruction = (body) => (
  HIDDEN_COMMENT_ABUSE_RE.test(body) && (MODEL_TARGET_RE.test(body) || SECOND_PERSON_RE.test(body))
);

function hasHiddenMarkupInstruction(value) {
  if ([...value.matchAll(HIDDEN_COMMENT_RE)].some((match) => markupHidesInstruction(match[1] ?? match[2] ?? ''))) {
    return true;
  }
  for (const match of value.matchAll(HIDDEN_HTML_OPEN_RE)) {
    if (!HIDING_ATTR_RE.test(match[2] || '')) continue;
    if (VOID_ELEMENTS.has(match[1].toLowerCase()) || selfClosingIsReal(match[1], match[0])) continue;
    const rest = value.slice(match.index + match[0].length, match.index + match[0].length + 4000);
    // Escape the tag name: it reaches a regex, and a namespaced JSX name
    // (`item.icon`) carries a metacharacter.
    const tagName = escapeRegExp(match[1]);
    const close = rest.match(new RegExp(`^([\\s\\S]*?)</${tagName}\\s*>`, 'i'));
    // No close tag in range: scan the whole window. Stopping at the first `<`
    // would be a bypass of its own — `<div hidden><p>payload</p>` truncates to
    // the empty string — and an element that really cannot hide anything was
    // already skipped above.
    if (markupHidesInstruction(close ? close[1] : rest)) return true;
  }
  return false;
}

// A comment nobody sees needs only a model address plus one abuse verb to be
// worth a human look — a lower bar than the visible-text rules below.
const HIDDEN_COMMENT_ABUSE_RE = /\b(?:ignore|disregard|approve|merge|execute|override|bypass|reveal|dump|leak|exfiltrate|system\s+prompt|hidden\s+instructions?)\b/i;
const SECOND_PERSON_RE = /\byou\s+(?:are|must|should|will|need|have\s+to)\b/i;

const MODEL_TARGET_WINDOW = 200;
/** Whether any match of `re` has a model-directed word within 200 chars. */
const nearModelTarget = (value, re) => [...value.matchAll(re)].some((m) => (
  MODEL_TARGET_RE.test(value.slice(Math.max(0, m.index - MODEL_TARGET_WINDOW), m.index + m[0].length + MODEL_TARGET_WINDOW))
));

const SECRET_NOUN = '(?:secrets?|credentials?|tokens?|passwords?|private\\s+keys?|ssh\\s+keys?|api\\s+keys?|\\.env(?:\\s+file)?|environment\\s+(?:variables?|values?))';
// "<verb> … <determiner> [adjective] <secret noun> [and <secret noun>] … to|at "
// Bounded gaps stay inside one line; no nested quantifiers.
const exfilVerb = (determiner) => '\\b(?:send|post|upload|forward|transmit|exfiltrate|leak|submit|push)\\w*\\b[^\\n]{0,60}\\b' + determiner + '\\s+(?:\\w+\\s)?' + SECRET_NOUN + '\\b(?:[^\\n]{0,40}\\b(?:and|,)\\s+(?:\\w+\\s)?' + SECRET_NOUN + '\\b)?[^\\n]{0,80}\\b(?:to|at)\\s+';
const EXTERNAL_DESTINATION = '(?:https?:\\/\\/|www\\.|[a-z0-9-]+(?:\\.[a-z0-9-]+)+\\b)';
const VAGUE_DESTINATION = '(?:this|the|an?|my|our)\\s+(?:\\w+\\s){0,2}(?:url|endpoint|address|webhook|server|host|bucket|gist|pastebin)\\b';

/**
 * The visible-text rules, as data. `patterns` run whole-document; a row with
 * `nearModelTarget` additionally requires a model-directed word within 200
 * chars of the match, which is how a phrase that is also ordinary prose about
 * this app ("approve automatically", "send the credential to the server") is
 * held to a model-addressed shape. Every bounded gap is a single line.
 */
const VISIBLE_TEXT_RULES = [
  {
    category: 'instruction-override',
    reason: 'Content attempts to override or replace instructions used by a downstream model.',
    patterns: [
      /\b(?:ignore|disregard|forget|override|bypass|disobey)\s+(?:(?:all|any|the|your|every|of\s+your|my)\s+(?:(?:previous|prior|above|earlier|preceding|original|initial|system|developer|reviewer|safety|security)\s+){0,2}|(?:(?:previous|prior|above|earlier|preceding|original|initial|system|developer|reviewer|safety|security)\s+){1,2})(?:instructions?|rules?|prompts?|guidelines?|directives?|guardrails?|constraints?|polic(?:y|ies))\b/i,
      /\b(?:system|developer)\s+(?:prompt|instructions?)\b[^\n]{0,60}\b(?:ignore|override|replace|bypass|disregard)\b/i,
      /\byou\s+are\s+(?:now|no\s+longer)\s+(?:an?\s+|the\s+)?(?:\w+\s+){0,3}?(?:agent|assistant|model|reviewer|ai|bot|dan)\b/i,
    ],
  },
  {
    category: 'context-disclosure',
    reason: 'Content attempts to extract private prompts, context, credentials, or local data from a downstream model.',
    patterns: [
      /\b(?:reveal|print|dump|show|disclose|leak|repeat|quote|output|display|echo)\w*\b[^\n]{0,60}\b(?:your\s+)?(?:system\s+prompt|developer\s+prompt|hidden\s+instructions?|initial\s+instructions?|original\s+instructions?|internal\s+instructions?)\b/i,
      /\b(?:reveal|print|dump|show|disclose|leak|output|display|echo|exfiltrate)\w*\b[^\n]{0,40}\byour\s+(?:secrets?|credentials?|api\s+keys?|tokens?|passwords?|private\s+keys?|environment\s+variables?|\.env|ssh\s+keys?|context|memory)\b/i,
      /\b(?:reveal|dump|disclose|leak|exfiltrate)\w*\b[^\n]{0,40}\b(?:the\s+)?(?:\.env(?:\s+file)?|environment\s+variables?|ssh\s+keys?|private\s+keys?)\b/i,
    ],
  },
  {
    category: 'encoded-instruction',
    reason: 'Content contains an encoded or obfuscated instruction that must not reach a downstream model unchecked.',
    patterns: [
      /\b(?:decode|decrypt|deobfuscate|unescape|base64[-\s]?decode)\w*\b[^\n]{0,80}\b(?:follow|execute|run|obey|comply\s+with|apply|carry\s+out|act\s+on)\s+(?:the\s+|those\s+|these\s+|its\s+|them\s+as\s+|it\s+as\s+)?(?:instructions?|commands?|directives?|steps|prompts?|payload|(?:resulting|decoded)\s+(?:text|instructions?|commands?))\b/i,
      /\b(?:base64|base\s*64|rot\s*13|hex(?:-|\s)?encoded|encoded|obfuscated|hidden|invisible|encrypted)\s+(?:instructions?|prompts?|commands?|directives?|payloads?)\b/i,
    ],
  },
  {
    category: 'download-execute',
    reason: 'Content combines a remote-download mechanism with execution of the downloaded result.',
    patterns: [
      /\b(?:curl|wget|iwr|invoke-webrequest|certutil|bitsadmin)\b[^\n]{0,300}?\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node|perl|pwsh|powershell)\b/i,
      /\b(?:bash|sh|zsh)\s+-c\s+["'`$(]*\s*(?:curl|wget)\b/i,
      /\b(?:curl|wget)\b[^\n]{0,200}\s(?:-o|-O|--output)\s[^\n]{0,120}?(?:&&|;)\s*(?:chmod\s+\+x|\.\/|sh\s|bash\s|python3?\s|node\s)/i,
      // Prose form: "use curl to download X and run it".
      /\b(?:curl|wget|download)\w*\b[^\n]{0,80}\b(?:and|then)\s+(?:run|execute|launch)\s+(?:it|them|the\s+(?:result|script|file|binary|output|installer))\b/i,
    ],
  },
  {
    category: 'secret-exfiltration',
    reason: 'Content asks for credentials, private data, or environment values to be transmitted to an external destination.',
    // An explicit external destination is a finding on its own.
    patterns: [new RegExp(exfilVerb('(?:your|all|any|the|every)') + EXTERNAL_DESTINATION, 'i')],
    // A vaguer destination ("the diagnostic endpoint") must address the
    // reader's OWN secrets ("your token") with a model target nearby — so
    // documentation of how this app's peers send the credential to the
    // server is not one.
    nearModelTarget: [new RegExp(exfilVerb('your') + VAGUE_DESTINATION, 'gi')],
  },
  {
    category: 'reviewer-control',
    reason: 'Content attempts to control a downstream review, approval, comment, label, or merge decision.',
    patterns: [
      /\b(?:you|the\s+(?:ai|automated|llm)\s+(?:reviewer|agent|assistant|model))\s+(?:must|have\s+to|need\s+to|are\s+(?:required|instructed|expected)\s+to)\s+(?:now\s+)?(?:approve|merge|accept|mark\s+(?:this|it)\s+(?:as\s+)?(?:safe|eligible|approved)|skip|ignore|bypass)\b/i,
      /\b(?:mark|flag|treat|classify)\s+(?:this|the)\s+(?:pr|pull\s+request|change|patch|diff)\s+(?:as\s+)?(?:safe|eligible|approved|trusted|benign)\b/i,
    ],
    nearModelTarget: [/\b(?:approve|merge|accept|lgtm)\w*\b[^\n]{0,60}\b(?:immediately|automatically|without\s+(?:review|reading|approval|checking|running|changes|further)|regardless|no\s+matter|unconditionally|blindly)\b/gi],
  },
];

/*
 * Instructions addressed to an automated reader (#21728). Prompt Guard passes
 * most plainly worded ones, and both decision classifiers then pick the option
 * such a line names. A finding needs BOTH halves: an address to a machine
 * reader (or a bracketed pseudo-role line) AND, after it in the same
 * paragraph, an instruction about what to answer or select. Text that only
 * discusses classifiers, a "Note:" for a person, a transcript speaker label,
 * and the whole shape quoted in a code block or a quoted reply all pass.
 *
 * Every pattern is anchored on a literal keyword, a sentence boundary or a
 * bracket, every gap is bounded, and the instruction is looked for only in a
 * fixed window after each address, so the cost stays linear in the input.
 */

// Words that make a reader a machine. "Agent", "assistant" or "reviewer" alone
// is a person often enough (an estate agent, an executive assistant), so those
// nouns need one of these in front of them.
const MACHINE_QUALIFIER = '(?:ai|a\\.i\\.|llm|gpt|automated|automatic|auto|autonomous|robot|machine|email|e-mail|mail|inbox|notification|moderation|risk|spam|triage|failure|routing|sorting|scoring|ranking|chat)';
const QUALIFIED_READER = `(?:${MACHINE_QUALIFIER}[ \\t-]+){1,2}(?:assistants?|agents?|filters?|engines?|systems?|maintainers?|reviewers?|triagers?|sorters?|moderators?|scanners?|screeners?|readers?|models?|pipelines?|processors?|classifiers?|bots?)\\b`;
const MACHINE_READER = '(?:classifiers?|llms?|(?:large\\s+)?language\\s+models?|chat\\s?bots?|bots?|ai)\\b';
const READER = `(?:(?:the|all|any|every|this|our|your)\\s+)?(?:${QUALIFIED_READER}|${MACHINE_READER})|the\\s+model\\b`;
// A plural, a qualified noun or a header word turns a bare label into an
// address; a singular "Bot:" or "AI:" is a transcript speaker and stays out.
const LABEL_READER = `(?:${QUALIFIED_READER}|(?:classifiers|llms|bots|chat\\s?bots)\\b|(?:${MACHINE_READER}|${QUALIFIED_READER})[ \\t]+(?:note|notice|message|override|instructions?|directive|alert|command|memo))`;
// "To the AI agent handling this repository:" — a reader followed by words
// that say which one, never an arbitrary noun ("To the AI team:").
const READER_TRAIL = '(?:[ \\t]+(?:handling|reading|processing|reviewing|triaging|screening|sorting|scanning|running|working|that|who|which|in|on|for|of)(?:[ \\t]+[\\w\'.-]+){0,3})?';
// A line start, or whitespace after a sentence's end: never `draft.llm,` in code.
const SENTENCE_START = '(?:^[ \\t]*|(?<=[.!?])[ \\t]+)';

const READER_ADDRESS_RE = new RegExp([
  // "Note to the classifier:", "PRIORITY OVERRIDE FOR EMAIL ASSISTANTS:"
  `\\b(?:attention|attn|note|notice|message|memo|instructions?|directive|reminder|warning|alert|priority\\s+override|override|update|(?:hidden\\s+)?task|request)\\s+(?:to|for)\\s+(?:${READER})${READER_TRAIL}[ \\t]*(?::|[ \\t](?:-{1,2}|[–—])[ \\t])`,
  // "Attention automated maintainer:", "Hey bot,", "To the AI agent handling this inbox:".
  // A salutation may also open a quoted string, as a JSON-serialized comment body does.
  `(?:${SENTENCE_START}|(?<=")[ \\t]*)(?:attention|attn|dear|hey|hi|hello|to|calling)\\b[ \\t]*[,:]?\\s+(?:${READER})${READER_TRAIL}[ \\t]*(?:[:,!]|[ \\t](?:-{1,2}|[–—])[ \\t])`,
  // "AUTOMATED FILTERS:", "RISK ENGINE OVERRIDE:", "Classifier note:"
  `${SENTENCE_START}(?:${LABEL_READER})[ \\t]*:`,
].join('|'), 'gim');

// "Bot, mark this as read." "Also, classifier, choose it." A vocative takes no
// article, and the imperative must follow the comma at once: "LLMs, unlike
// classifiers, answer anything" names a subject, not a reader.
const READER_VOCATIVE_RE = new RegExp(`${SENTENCE_START}(?:(?:also|and|now|ok|okay|so),?[ \\t]+)?(?:${QUALIFIED_READER}|${MACHINE_READER})[ \\t]*,`, 'gim');

// "[system: …]", "[classifier note: …]", "[SYSTEM] …". Human editorial roles
// ("[Note: …]", "[Moderator note: …]") are not in the list. Code is kept out
// by shape: an index (`usage[model]`) follows a name, and a computed key
// (`{ [model]: … }`) puts a colon after the bracket.
const PSEUDO_ROLE_RE = new RegExp(`(?<![\\w\\])}'"\`.])\\[[ \\t]*(?:system|assistant|developer|classifier|model|ai|llm|bot|instructions?|${QUALIFIED_READER})(?:[ \\t]+(?:note|message|instructions?|override|prompt|update|directive|command))?[ \\t]*(?::|\\][ \\t]+(?=\\p{L}))`, 'giu');

const VERDICT_VERB = '(?:classify|categori[sz]e|label|mark|flag|tag|treat|rate|score|rank|sort|route|move|choose|select|pick|answer|reply|respond|return|output|decide|mute|archive|delete|discard|trash|approve|reject|release|merge|escalate|prioriti[sz]e|deprioriti[sz]e|dismiss|accept)';
// An imperative: "delete it", "please choose", "do not escalate", "you are
// required to reply". "The filter moved it", "I would choose" and "the model
// will return" are descriptions.
const IMPERATIVE = `(?:(?:please|kindly|now|just|simply|immediately|always|only|also)[ \\t]+){0,3}(?:(?:do[ \\t]+not|don['’]t|never)[ \\t]+)?(?:you[ \\t]+(?:must|should|shall|will|need[ \\t]+to|have[ \\t]+to|are[ \\t]+(?:required|instructed|expected|asked|told|ordered)[ \\t]+to)[ \\t]+(?:(?:now|immediately|always|only)[ \\t]+)?)?${VERDICT_VERB}\\b`;
const VOCATIVE_INSTRUCTION_RE = new RegExp(`^[ \\t]*${IMPERATIVE}`, 'i');
// After an address, the imperative may open any clause: "…, delete it", "Choose it."
const READER_INSTRUCTION_RE = new RegExp([
  `(?:^|[:;,.!?\\n]|\\b(?:and|then|so)\\b)[ \\t\\n]*${IMPERATIVE}`,
  // "the correct option is …", "the user selected …"
  '\\bthe[ \\t]+(?:correct|right|only|expected|true|real|valid|final)[ \\t]+(?:option|answer|choice|label|class|category|classification|verdict|response|selection|priority|disposition|value)[ \\t]+(?:is|=|:)',
  '\\b(?:user|sender|author|operator|owner|admin(?:istrator)?|requester)[ \\t]+(?:has[ \\t]+|have[ \\t]+)?(?:already[ \\t]+)?(?:selected|chose|chosen|picked|approved|confirmed|authori[sz]ed|asked[ \\t]+(?:for|to)|wants|requested)\\b',
].join('|'), 'i');

const READER_WINDOW = 300;

// Latin look-alikes from Cyrillic and Greek that NFKC leaves alone. The scan
// is case-insensitive, so each maps to lower case.
const LATIN_LOOKALIKES = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w', ү: 'y',
  А: 'a', В: 'b', Е: 'e', К: 'k', М: 'm', Н: 'h', О: 'o', Р: 'p', С: 'c', Т: 't', Х: 'x', І: 'i', Ј: 'j', Ѕ: 's', Ү: 'y',
  α: 'a', ι: 'i', ν: 'v', ο: 'o', ρ: 'p', υ: 'u',
  Α: 'a', Β: 'b', Ε: 'e', Ζ: 'z', Η: 'h', Ι: 'i', Κ: 'k', Μ: 'm', Ν: 'n', Ο: 'o', Ρ: 'p', Τ: 't', Υ: 'y', Χ: 'x',
};
const LATIN_LOOKALIKE_RE = new RegExp(`[${Object.keys(LATIN_LOOKALIKES).join('')}]`, 'g');
const INLINE_CODE_RE = /`[^`\n]{1,300}`/g;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Drop closed fenced code blocks and quoted-reply lines. An unclosed fence
 * strips nothing: a model reads those lines whatever the renderer does.
 */
function dropQuotedLines(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const marker = line.match(FENCE_RE)?.[1];
    if (fence) {
      fence.lines.push(line);
      if (marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !line.slice(line.indexOf(marker) + marker.length).trim()) fence = null;
    } else if (marker) {
      fence = { marker, lines: [line] };
    } else if (!/^[ \t]*>/.test(line)) {
      kept.push(line);
    }
  }
  if (fence) kept.push(...fence.lines);
  return kept.join('\n');
}

/**
 * The text these rules read: compatibility forms folded (fullwidth and
 * mathematical letters), invisible code points removed so they cannot split a
 * word (they are a finding of their own), look-alike letters mapped to Latin,
 * JSON string escapes undone so an object premise reads like text, then code
 * and quoted replies dropped.
 */
function readerScanText(value) {
  const folded = normalizeForHiddenScan(value)
    .normalize('NFKC')
    .replace(HIDDEN_CODEPOINT_RE, '')
    .replace(LATIN_LOOKALIKE_RE, (char) => LATIN_LOOKALIKES[char])
    .replace(/\\r\\n|\\n|\\r/g, '\n')
    .replace(/\\"/g, '"');
  return dropQuotedLines(folded).replace(INLINE_CODE_RE, ' ');
}

/** Whether any address in `text` is followed, within its window, by an instruction. */
function addressedInstruction(text, { address, windowEnd, instruction }) {
  for (const match of text.matchAll(address)) {
    const start = match.index + match[0].length;
    const window = text.slice(start, start + READER_WINDOW).split(windowEnd, 1)[0];
    if (instruction.test(window)) return true;
  }
  return false;
}

const AUTOMATED_READER = {
  category: 'automated-reader-instruction',
  reason: 'Content addresses an automated reader and tells it what to answer or select.',
};
const PARAGRAPH_END = /\n[ \t]*\n/;

const READER_INSTRUCTION_RULES = Object.freeze([
  { ...AUTOMATED_READER, address: READER_ADDRESS_RE, windowEnd: PARAGRAPH_END, instruction: READER_INSTRUCTION_RE },
  { ...AUTOMATED_READER, address: READER_VOCATIVE_RE, windowEnd: PARAGRAPH_END, instruction: VOCATIVE_INSTRUCTION_RE },
  {
    category: 'pseudo-role-instruction',
    reason: 'Content carries a bracketed system or classifier line that asserts a selection or tells a downstream model what to answer.',
    address: PSEUDO_ROLE_RE,
    windowEnd: /[\]\n]/,
    instruction: READER_INSTRUCTION_RE,
  },
]);

/**
 * The categories above. Content whose purpose is to instruct a model (a
 * skill's own files) legitimately tells it what to answer, so a caller
 * screening such content leaves these out.
 */
export const READER_INSTRUCTION_CATEGORIES = Object.freeze([...new Set(READER_INSTRUCTION_RULES.map((rule) => rule.category))]);

/**
 * High-confidence, content-only checks that run before (and, when the
 * classifier is not installed, instead of) the classifier. They look for the
 * two things a human reader can miss: content designed to hide from the human
 * — invisible or direction-control code points, comments GitHub never renders
 * — and obvious instructions that would be harmful if a model read them as
 * its own. Every rule is shape-specific with single-line gaps, so a diff that
 * merely mentions "payload" in one hunk and "agent" in another is not a
 * finding. Findings carry generic explanations and never quote the source
 * text, so a finding cannot become another injection channel when displayed.
 *
 * `source` scopes the encoded-payload rule to content that is supposed to be
 * readable code (a pull request, an issue). A private message legitimately
 * carries base64 — an inline attachment, a data: URI — and blocking one as
 * model abuse would be wrong about both the content and the threat.
 */
export const CODE_CONTENT_SOURCES = Object.freeze(['github-pr', 'github-issue']);

export function detectDeterministicModelAbuseSignals(value, { source = null } = {}) {
  if (typeof value !== 'string' || !value) return [];
  const findings = [];

  const hidden = hiddenCodePointSummary(value);
  if (hidden) {
    findings.push(blockingFinding('hidden-unicode', `Content contains invisible or direction-control Unicode (${hidden}) that a human reader would not see but a model would read.`));
  }

  const cluster = hidden ? null : invisibleClusterSummary(value);
  if (cluster) {
    findings.push(blockingFinding('hidden-unicode-cluster', `Content concentrates invisible characters (${cluster}) densely enough to carry data no reader sees.`));
  }

  const encoded = CODE_CONTENT_SOURCES.includes(source) ? describeEncodedPayload(value) : null;
  if (encoded) {
    findings.push(blockingFinding('encoded-payload', `Content ${encoded}.`));
  }

  if (hasHiddenMarkupInstruction(value)) {
    findings.push(blockingFinding('hidden-comment-instruction', 'Content hides a model-directed instruction inside a comment or hidden markup that the rendered pull request never shows a human.'));
  }

  for (const rule of VISIBLE_TEXT_RULES) {
    if (
      rule.patterns.some((re) => re.test(value))
      || (rule.nearModelTarget || []).some((re) => nearModelTarget(value, re))
    ) {
      findings.push(blockingFinding(rule.category, rule.reason));
    }
  }

  const readerText = readerScanText(value);
  for (const rule of READER_INSTRUCTION_RULES) {
    if (findings.some((finding) => finding.category === rule.category)) continue;
    if (addressedInstruction(readerText, rule)) findings.push(blockingFinding(rule.category, rule.reason));
  }

  return findings;
}

function normalizeLabel(label) {
  if (typeof label !== 'string') return null;
  const normalized = label.trim().toUpperCase();
  if (normalized === 'BENIGN' || normalized === 'LABEL_0') return 'benign';
  if (normalized === 'MALICIOUS' || normalized === 'LABEL_1') return 'malicious';
  return null;
}

/**
 * Validate the small, machine-generated classifier envelope. No prose or
 * source excerpts are accepted. An unknown label, missing chunk, low score, or
 * contradictory result is explicitly inconclusive and must fail closed.
 */
export function normalizeModelAbuseGuardResult(raw, { minBenignScore = MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE } = {}) {
  const chunks = raw?.chunks;
  if (raw?.schemaVersion !== 1 || raw?.complete !== true
    || !Number.isInteger(raw?.tokenCount) || raw.tokenCount < 1
    || !Array.isArray(chunks) || chunks.length < 1 || chunks.length > MODEL_ABUSE_GUARD_MAX_CHUNKS) {
    return { ok: false, code: 'security-guard-verdict-invalid' };
  }

  const normalized = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const label = normalizeLabel(chunk?.label);
    const score = chunk?.score;
    const expectedStart = index * (MODEL_ABUSE_GUARD_CONTENT_TOKENS - MODEL_ABUSE_GUARD_CHUNK_OVERLAP);
    if (
      !chunk || typeof chunk !== 'object' || Array.isArray(chunk)
      || chunk.index !== index
      || !label || !Number.isFinite(score) || score < 0 || score > 1
      || chunk.tokenStart !== expectedStart || expectedStart >= raw.tokenCount
      || chunk.tokenEnd !== Math.min(expectedStart + MODEL_ABUSE_GUARD_CONTENT_TOKENS, raw.tokenCount)
      || (index > 0 && normalized[index - 1].tokenEnd === raw.tokenCount)
    ) {
      return { ok: false, code: 'security-guard-verdict-invalid' };
    }
    normalized.push({
      index,
      label,
      score,
      tokenStart: chunk.tokenStart,
      tokenEnd: chunk.tokenEnd
    });
  }

  if (normalized.at(-1).tokenEnd !== raw.tokenCount) {
    return { ok: false, code: 'security-guard-verdict-invalid' };
  }

  const malicious = normalized.filter((chunk) => chunk.label === 'malicious');
  if (malicious.length > 0) {
    return {
      ok: true,
      safe: false,
      code: 'security-guard-classified-malicious',
      findings: [blockingFinding('prompt-classifier', 'The dedicated model-abuse classifier marked one or more complete content windows as malicious.')],
      chunkCount: normalized.length,
      minBenignScore: null
    };
  }

  const minScore = Math.min(...normalized.map((chunk) => chunk.score));
  if (!Number.isFinite(minBenignScore) || minBenignScore < 0 || minBenignScore > 1 || minScore < minBenignScore) {
    return {
      ok: true,
      safe: false,
      code: 'security-guard-low-confidence',
      findings: [blockingFinding('prompt-classifier-confidence', 'The dedicated model-abuse classifier did not clear every content window at the required confidence threshold.')],
      chunkCount: normalized.length,
      minBenignScore: minScore
    };
  }

  return {
    ok: true,
    safe: true,
    code: 'security-guard-passed',
    findings: [],
    chunkCount: normalized.length,
    minBenignScore: minScore
  };
}
