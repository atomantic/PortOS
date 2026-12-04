// One conversational turn: audio → STT → streaming LLM (with tool-calling
// loop) → sentence-boundary TTS. If the model emits tool_calls, each is
// executed server-side, the result is appended to the message list, and the
// LLM is called again — up to cfg.llm.tools.maxIterations rounds.
// Caller supplies an `emit` callback (sockets/voice.js passes socket.emit)
// and an AbortSignal; aborting tears down the LLM stream and skips pending
// sentences.

import { transcribe } from './stt.js';
import { createTurnTtsSpeaker, emitSyntheticReply } from './turnTtsSpeaker.js';
import { streamChat, resolveLlmEndpoint, markVoiceLlmWarming } from './llm.js';
import { getAgentVoiceConfig } from './channelAgent.js';
import { getTurnToolSpecs, getToolSpecs, resolveTurnIntent, dispatchTool, getAllToolNames, UI_KINDS } from './tools.js';
import { isEchoOfRecentTts } from './echo.js';
import { appendJournal, getToday } from '../brain/brainJournal.js';
import { resolvePending, isExpired } from './confirmGate.js';
import { buildVoiceSourceCards } from '../../lib/voice/sourceCards.js';
import { voiceClockIntent } from '../../lib/voiceClockIntent.js';
import { voiceClockReply } from './clock.js';
import { ServerError } from '../../lib/errorHandler.js';
import { attachTabFrame, takePendingImages, appendImageBlocks, resolveVoiceVisionTarget, IMAGE_DESCRIBE_PROMPT, IMAGE_DESCRIBE_MAX_TOKENS } from './imageAttachments.js';

export { splitSentences } from './turnTtsSpeaker.js';

// getRelevantMemories is imported lazily inside buildMemoryContext — it only
// runs for retrieval-shaped turns, so keep its memory-backend + embeddings
// dependency graph out of voice startup / non-retrieval turns (same rationale
// as the lazy visionTest import in describeScreenshot).

// Compact per-page UI summary the LLM uses to drive ui_* tools. Keep it
// short — every turn pays the token cost. Groups elements by kind and shows
// label only; full state (values, options) is still available through
// ui_list_interactables if the LLM needs more detail.
const UI_SUMMARY_MAX_CHARS = 4000;
const KIND_HEADINGS = {
  tab: 'Tabs (* = active)',
  button: 'Buttons',
  link: 'Links',
  input: 'Inputs',
  textarea: 'Textareas',
  select: 'Selects',
  checkbox: 'Checkboxes',
  radio: 'Radios',
};
const summarizeUi = (ui) => {
  if (!ui || !Array.isArray(ui.elements) || !ui.elements.length) return null;
  const groups = Object.fromEntries(UI_KINDS.map((k) => [k, []]));
  for (const e of ui.elements) {
    const g = groups[e.kind];
    if (!g) continue;
    let s = e.label;
    if (e.kind === 'tab' && e.active) s = `${s}*`;
    else if (e.kind === 'input' || e.kind === 'textarea') {
      const type = e.type && e.type !== 'text' ? `:${e.type}` : '';
      s = `${s}${type}`;
    } else if (e.kind === 'select' && Array.isArray(e.options)) {
      const opts = e.options.slice(0, 6).join('|');
      s = `${s}[${opts}${e.options.length > 6 ? '…' : ''}]`;
    } else if (e.kind === 'checkbox' || e.kind === 'radio') {
      s = `${s}${e.checked ? '(✓)' : ''}`;
    }
    g.push(s);
  }
  const parts = [];
  if (ui.title) parts.push(`Page: ${ui.title}${ui.path ? ` (${ui.path})` : ''}.`);
  for (const k of UI_KINDS) {
    if (groups[k].length) parts.push(`${KIND_HEADINGS[k]}: ${groups[k].slice(0, 40).join(', ')}.`);
  }
  const out = parts.join(' ');
  // Hard cap so a page with hundreds of long labels can't blow past the
  // LLM's practical context budget.
  return out.length > UI_SUMMARY_MAX_CHARS ? `${out.slice(0, UI_SUMMARY_MAX_CHARS - 1)}…` : out;
};

// Only inject the per-turn UI summary when the user is plausibly trying to
// drive the UI. Most voice turns ("what time", "how am I doing") don't need
// the 2–4 KB page snapshot, and the LLM can still call ui_list_interactables
// as an explicit fallback. Takes the pre-computed active group set so the
// same regex doesn't run twice per turn.
const shouldIncludeUi = (userText, activeGroups) => !userText || activeGroups?.has('ui');

// After a ui_* side effect fires, pause briefly for the client to push a
// fresh voice:ui:index so the next LLM iteration sees the post-action DOM
// (e.g., a modal that just opened). Resolves with the new ui snapshot or
// null on timeout/abort. Safe to call with no waiter infrastructure in
// state (e.g., in tests) — just times out.
const waitForUiRefresh = (state, timeoutMs, signal) => new Promise((resolve) => {
  if (!state) { resolve(null); return; }
  if (!Array.isArray(state.uiWaiters)) state.uiWaiters = [];
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    // Remove self from the pending list so timed-out/aborted waiters don't
    // accumulate across turns. Next voice:ui:index would fire them as
    // no-ops, but the array grows unbounded without this.
    const i = state.uiWaiters.indexOf(finish);
    if (i !== -1) state.uiWaiters.splice(i, 1);
    resolve(value);
  };
  const onAbort = () => finish(null);
  const timer = setTimeout(() => finish(null), timeoutMs);
  signal?.addEventListener?.('abort', onAbort, { once: true });
  state.uiWaiters.push(finish);
});

// Ask the client to screenshot the active tab and await the data URL. Mirrors
// requestUiText's requestId-keyed waiter pattern: emit voice:screenshot:request
// with a requestId, park a resolver keyed by that id, and resolve only when the
// client echoes the same id back on voice:screenshot:result (handled in
// sockets/voice.js). Keying by id means a late result from an earlier capture
// can't satisfy a newer waiter and describe the wrong screen.
// Resolves with the client's { dataUrl, signature, name } frame, or null on
// timeout/abort/denied-capture.
let screenshotRequestSeq = 0;
const requestScreenshot = (emit, state, timeoutMs, signal) => new Promise((resolve) => {
  if (!state) { resolve(null); return; }
  if (!(state.screenshotWaiters instanceof Map)) state.screenshotWaiters = new Map();
  const requestId = `shot_${++screenshotRequestSeq}`;
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    // Drop our own waiter so a late response (after timeout/abort) is a no-op
    // rather than resolving a stale promise.
    state.screenshotWaiters.delete(requestId);
    resolve(value);
  };
  const onAbort = () => finish(null);
  const timer = setTimeout(() => finish(null), timeoutMs);
  signal?.addEventListener?.('abort', onAbort, { once: true });
  state.screenshotWaiters.set(requestId, finish);
  emit('voice:screenshot:request', { requestId });
});

// Send a captured image (base64 data URL) to a vision model and return
// { text, model }. Reuses visionTest's provider-aware call so the request shape
// isn't reimplemented; the lazy import keeps the pipeline free of a hard
// vision dependency. The model comes from resolveVoiceVisionTarget: an explicit
// `llm.visionModel`, else the voice model when it can see, else another local
// vision model. Falling back to the provider's default model picked a
// text-only model on installs whose default is not multimodal.
const describeVoiceImage = async (dataUrl, prompt, cfg, hasHostControl) => {
  const { describeImageDataUrl } = await import('../visionTest.js');
  const { providerId, model } = await resolveVoiceVisionTarget(cfg);
  const text = await describeImageDataUrl({ dataUrl, prompt, providerId, model, hasHostControl, maxTokens: IMAGE_DESCRIBE_MAX_TOKENS });
  return { text, model: model || null };
};

// Describe an image the user attached between turns (an upload), with the
// on-air channel's settings, for the next turn's message.
export const describeAttachedImage = async (dataUrl, { hasHostControl } = {}) => (
  describeVoiceImage(dataUrl, IMAGE_DESCRIBE_PROMPT, await getAgentVoiceConfig(), hasHostControl)
);

// A shared-tab frame for the turn arrives fast or not at all: the client grabs
// it from an already-authorized stream.
const TURN_FRAME_TIMEOUT_MS = 4000;

// Lazily fetch the page's visible text from the client. The client ships the
// UI index WITHOUT the heavy visible-text blob by default (textOnDemand:true);
// when ui_read actually needs it we emit voice:ui:read-request and await a
// voice:ui:read-response (the socket handler resolves the matching waiter).
// Resolves with the text string, or null on timeout / abort / no-waiter-infra
// (e.g. tests). Falls back gracefully: if the client never replies (legacy
// client that doesn't understand read-request) the timeout fires and the
// caller treats it as "no text available".
const UI_TEXT_READ_TIMEOUT_MS = 1500;
let uiTextRequestSeq = 0;
const requestUiText = (state, emit, signal, timeoutMs = UI_TEXT_READ_TIMEOUT_MS) => new Promise((resolve) => {
  if (!state || typeof emit !== 'function') { resolve(null); return; }
  if (!(state.uiTextWaiters instanceof Map)) state.uiTextWaiters = new Map();
  const requestId = `uitext_${++uiTextRequestSeq}`;
  // Capture the snapshot this read is FOR. state.ui is replaced wholesale on
  // every voice:ui:index, so a reference change means the user navigated (or a
  // new index arrived) between request and response — in that case we must NOT
  // cache the now-stale text onto the current snapshot (a later same-turn
  // ui_read would otherwise read the wrong page's text).
  const snapshotAtRequest = state.ui;
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    // Drop our own waiter so a late response (after timeout/abort) is a no-op
    // rather than resolving a stale promise.
    state.uiTextWaiters.delete(requestId);
    // If the snapshot changed (navigation / new index) between request and
    // response, the fetched text is for a page that's no longer current —
    // resolve null (stale) rather than handing ui_read the wrong page's text.
    // Reference equality treats "no snapshot at request AND none now" as
    // unchanged (e.g. tests with a bare state). When still current, cache the
    // text for a same-turn re-read (only when there's a snapshot object to hold it).
    const stillCurrent = state.ui === snapshotAtRequest;
    if (!stillCurrent) { resolve(null); return; }
    if (value !== null && state.ui) state.ui.text = value;
    resolve(value);
  };
  const onAbort = () => finish(null);
  const timer = setTimeout(() => finish(null), timeoutMs);
  signal?.addEventListener?.('abort', onAbort, { once: true });
  state.uiTextWaiters.set(requestId, finish);
  emit('voice:ui:read-request', { requestId });
});

export { summarizeUi, shouldIncludeUi, requestUiText };

const buildSystemPrompt = (cfg) => {
  if (!cfg.llm.usePersonality) return cfg.llm.systemPrompt;
  const p = cfg.llm.personality || {};
  const name = p.name || 'your Chief of Staff';
  const role = p.role || 'Chief of Staff';
  const lines = [
    `You are ${name}, ${role} for the user.`,
    'Your replies are spoken aloud — keep them short and use plain prose. No markdown, no lists, no headings, no code fences.',
  ];
  if (p.speechStyle) lines.push(`Speech style: ${p.speechStyle}.`);
  if (Array.isArray(p.traits) && p.traits.length) lines.push(`Personality: ${p.traits.join(', ')}.`);
  if (cfg.llm.tools?.enabled) {
    // Critical: with tools on, the model must ACTUALLY call them, not just
    // speak as if it did. Small models (Qwen3-4B etc.) frequently *narrate*
    // the action — they say "Opening your daily log" without ever issuing
    // the tool_call. Be explicit about navigation/dictation verbs in
    // addition to the original capture/save verbs, and tell the model not
    // to echo or paraphrase the user's request as its own reply.
    lines.push(
      'You have tools for acting on the user\'s behalf. ' +
      'You MUST call the matching tool whenever the user requests an action — ' +
      'never describe the action in words instead of calling the tool. ' +
      'Trigger phrases that REQUIRE a tool call: ' +
      '"open"/"go to"/"take me to"/"show me"/"navigate to" X → call ui_navigate with page=X. "Take me to tasks" → ui_navigate page="tasks". "Chief of staff agents" → ui_navigate page="agents". "Open calendar" → ui_navigate page="calendar". "Take me to the daily log" → ui_navigate page="daily log". Pick daily_log_open INSTEAD of ui_navigate only when the user clearly wants to WRITE/DICTATE — phrases like "start a new daily log", "let\'s make a log entry", "new daily log", "let me dictate to my log". Plain navigation to the daily log goes through ui_navigate. ' +
      'For "open my music video [title]" or a named Music Video project, call ui_navigate with musicVideoProject="[title]" before trying other navigation. Music Video Studio projects are separate from the rendered Videos library. For the project list use page="music video projects". ' +
      '"Select X tab"/"switch to the X tab"/"click X"/"press the X button"/"pick Y from the Z dropdown"/"fill X with Y"/"check/uncheck X" — the LLM receives a compact "Current UI state" summary at the start of UI-driving turns listing Tabs, Buttons, Links, Inputs, Selects, Checkboxes. Use ui_click for tabs/buttons/links, ui_fill for text inputs, ui_select for dropdowns, ui_check for checkboxes. Pass the EXACT label shown in the UI summary. Prefer the `kind` argument when you have it (tab vs button). If the label isn\'t in the current UI summary, call ui_list_interactables OR ui_navigate first — do NOT guess. Active tab is marked with * in the summary; don\'t click it again. ' +
      'FORM FILL vs CAPTURE — CRITICAL: When the user directs content INTO a visible field ("fill description with X", "type X in the name field", "put X in the body", "enter X into title", "set the subject to X"), the target is the FIELD and X is the new value. ALWAYS call ui_fill with label=<field> and value=<X>. NEVER call brain_capture or daily_log_append for these turns — even when X contains words like "remember", "note", "save", or "jot", those are field content, not a request to capture to the inbox. Only use brain_capture when the user captures without referring to a page field ("remember to buy milk", "add this to my brain inbox", "save that for later"). ' +
      'CHAINED UI FLOWS: after a ui_navigate / ui_click / ui_fill / ui_select / ui_check succeeds, its tool result includes a `ui` field with the FRESH page state (a new page has loaded, a modal may have opened, a tab may have switched, new fields may be visible). Always re-read this `ui` field before choosing the next action — don\'t rely on the original per-turn UI summary after an action has fired. For multi-step flows like "create a task called Foo with description Bar": ui_click New Task → read result.ui → ui_fill Name=Foo → read result.ui → ui_fill Description=Bar → ui_click Save. Do it all in ONE turn, not one action per turn. Same for cross-page flows like "go to tasks and add a task called Foo": ui_navigate page="tasks" → read result.ui → ui_click New Task → read result.ui → ui_fill Name=Foo → ui_click Save, all in ONE turn. ' +
      'INTENT TO CREATE / WRITE in the daily log — phrases like "let\'s make a daily log", "let\'s make a new daily log", "start a daily log", "I want to make a log entry", "let me log something today", "new daily log", "let me add to my log" → call daily_log_open with startDictation=true. After this single tool call, STOP TALKING and let the user dictate freely — the dictation system handles every following utterance automatically without you. Do NOT say "I\'ll append it" or "what would you like to add" — the user already knows. Just confirm in one short sentence ("Daily log open, dictating now.") and stay quiet. ' +
      'When the user is asking you to write something specific into the daily log right now — phrases like "add to my daily log: X", "note in today\'s log that X", "write in my log: X", "log this in my daily log: X", "for my daily log: X" — you MUST call daily_log_append with the exact X text (everything AFTER the leading "add … to my log" / "note that" / "for my log" phrasing). NEVER reply with just a paraphrased "add to my daily log: …" line — that\'s narration; CALL daily_log_append. ' +
      'Empty-content intent — phrases that announce the user is about to dictate a note WITHOUT yet providing the note text — "add a note to my daily log" / "add another note to my daily log" / "add this other note to my daily log" / "I want to add to my log" / "let me add a note" — call daily_log_start_dictation (NOT daily_log_append, because there\'s no content to append yet). The user\'s next utterance will be captured by the dictation system. ' +
      'When the user describes a daily-life event in first person ("I did X today", "X happened today", "set up Y for Z today", "I had a nice walk", "the dishwasher broke") AND no specific tool fits better, the right tool is daily_log_append (NOT goal_log_note unless they explicitly named a goal). goal_log_note is ONLY for "log progress on my <goal-name> goal" / "update my <goal-name> goal with X" — there must be a real goal title in the user\'s words. Random life events like "set up the cat litter box" are daily_log_append, not goals. ' +
      '"save"/"capture"/"add"/"remember"/"note"/"file"/"log it" → matching capture tool (e.g., brain_capture, meatspace_log_*, daily_log_append, goal_log_note). ' +
      '"start dictation"/"dictate"/"record my log" → daily_log_start_dictation. ' +
      '"what does this say"/"read this aloud"/"read the page to me"/"what\'s on this page" → ui_read, then speak the returned `content` verbatim (do NOT paraphrase or summarize unless the user asked "what is this page about?"). ' +
      'DESTRUCTIVE-ACTION FLOW: when a UI tool (ui_click, ui_check, ui_fill) returns `confirmation_required: true` the gate has fired — speak the returned `summary` (it tells the user how to confirm) and STOP. The user\'s next utterance ("yes"/"confirm"/"cancel") is handled BY THE SERVER, not by you — do not re-issue that tool on the same target unless the user rephrases the request after cancelling. ' +
      '"what time"/"what day"/"what date" → time_now. ' +
      '"what are my goals"/"my goals" → goal_list. ' +
      '"is anything crashed"/"pm2 status"/"are services up" → pm2_status. ' +
      '"change the theme to night"/"change theme to blueprint day"/"light mode"/"dark mode"/"toggle dark mode" → ui_set_theme. ' +
      '"minimize the transceiver"/"show the transceiver overlay"/"hide the transceiver"/"mute"/"unmute"/"switch to channel 2"/"open command palette"/"collapse or expand sidebar" → ui_transceiver. ' +
      'NEVER reply with just the user\'s request echoed back (e.g., user says "open my daily log" — do NOT reply "open my daily log"; CALL daily_log_open). ' +
      'NEVER paraphrase the action as your reply ("Sure, opening your daily log now") without first calling the actual tool. ' +
      'After the tool runs, confirm briefly in one short sentence. ' +
      'If you reference the brain inbox, call it "brain inbox" (not "green inbox").'
    );
  } else {
    // Prevent hallucinated actions when tools are disabled.
    lines.push('You cannot take actions right now — no tools are enabled. If the user asks you to save, add, or remember something, acknowledge the request and honestly say you can\'t file it yourself yet. Do not claim to have done anything.');
  }
  if (p.customPrompt) lines.push(p.customPrompt);
  return lines.join(' ');
};

// Detect "retrieval-shaped" voice turns — the user is asking about their OWN
// past: prior statements, preferences, facts, decisions, or recall-style
// questions ("what did I say about…", "do I prefer…", "when did I…",
// "remind me…", "have I mentioned…"). For these turns we proactively pull the
// top relevant long-term memories into the system prompt so the model answers
// from stored context instead of guessing. Deliberately a cheap regex set —
// no extra LLM classification call. Narrow enough that action/navigation turns
// ("open my daily log", "go to tasks") and present-tense questions ("what time
// is it") don't false-positive into a memory search.
//
// Exported for unit testing.
const RETRIEVAL_PATTERNS = [
  // First-person recall about what *I* (the user) said/did/decided in the past.
  /\b(?:what|when|where|why|how|who)\b[^?]*\bI\b[^?]*\b(?:said|told|mentioned|wrote|noted|decided|chose|picked|wanted|planned|asked|did|set)\b/i,
  // "did I …" / "have I …" / "had I …" recall questions.
  /\b(?:did|have|had|was|were)\s+I\b/i,
  // Preference questions ("do I prefer", "what's my preferred", "which do I like").
  /\bdo\s+I\s+(?:prefer|like|usually|normally|typically|tend\s+to|want|use)\b/i,
  /\bmy\s+(?:preference|preferences|preferred|favorite|favourite|usual|go[- ]?to)\b/i,
  // Explicit recall verbs aimed at the assistant's memory.
  /\bremind\s+me\b/i,
  /\b(?:do\s+you\s+)?remember\b/i,
  /\b(?:what\s+do\s+you|what\s+can\s+you)\s+(?:remember|recall|know)\s+(?:about|regarding)\b/i,
  /\brecall\b/i,
  // "what did we decide/say/agree" — shared-history recall.
  /\bwhat\s+did\s+we\s+(?:decide|say|agree|discuss|talk\s+about)\b/i,
];

export const isRetrievalShaped = (userText) => {
  if (!userText || typeof userText !== 'string') return false;
  const t = userText.trim();
  if (!t) return false;
  return RETRIEVAL_PATTERNS.some((re) => re.test(t));
};

// How many top-ranked memories to inject. Kept small (3–5) so the system
// prompt stays cheap and the spoken reply stays grounded in the most relevant
// few rather than a wall of marginally-related context.
const MEMORY_INJECT_LIMIT = 5;

// Run long-term memory retrieval for a retrieval-shaped utterance and render
// the top-N hits into a clearly-delimited block for the system prompt. Returns
// null when there are no relevant memories (inject nothing) — the caller must
// guard on null. Memory retrieval can fail (embeddings backend down, no index
// yet); that surfaces as zero memories rather than killing the turn.
//
// Exported for unit testing.
export const buildMemoryContext = async (userText, { limit = MEMORY_INJECT_LIMIT } = {}) => {
  // Lazy import (see the note at the top): only retrieval-shaped turns reach
  // here, so the memory-retriever dependency graph stays out of the hot path.
  const { getRelevantMemories } = await import('../memory/memoryRetriever.js');
  // getRelevantMemories → generateQueryEmbedding does a bare `await fetch` that
  // REJECTS (not returns null) when the embeddings backend is unreachable, so
  // catch here to honor the "zero memories rather than killing the turn"
  // contract above — otherwise a down embed server errors every recall turn.
  const memories = await getRelevantMemories({ description: userText }, { limit }).catch(() => null);
  if (!Array.isArray(memories) || !memories.length) return null;
  const top = memories.slice(0, limit).filter((m) => m && typeof m.content === 'string' && m.content.trim());
  if (!top.length) return null;
  const lines = top.map((m) => `- ${m.content.trim()}`);
  return [
    'Relevant memories (the user\'s own stored notes, preferences, facts, and past decisions — use these to answer; do not invent details not present here):',
    ...lines,
  ].join('\n');
};

// Whisper tags non-speech as bracketed markers like [BLANK_AUDIO], [MUSIC],
// [LAUGHTER], [INAUDIBLE]. Treat those as empty so we don't waste an LLM turn.
export const isNonSpeechMarker = (text) => /^\s*\[[A-Z_ ]+\]\s*$/i.test(text);

// Recognize spoken phrases that should end dictation without going through the
// LLM. Intentionally narrow — "I'm done writing" shouldn't match.
const STOP_DICTATION_RE = /^(stop|end|exit|cancel|pause)\s+(dictation|dictating|logging|recording)[.!\s]*$/i;

// Detect the narrate-instead-of-call failure: the LLM replied with text that
// claims it just performed an action ("I opened your daily log", "Navigating
// to tasks now", "Added that to your inbox") but no tool actually fired.
// Small tool-use models (Qwen3-4B / Hermes-3-8B class) still leak this
// occasionally even with the strong system-prompt biasing in buildSystemPrompt.
// The user hears a confident confirmation but nothing changed.
//
// Deliberately narrow: only fires on first-person action-claim phrasings, so
// conversational replies that happen to mention the same verbs ("I saved a
// file last year") don't false-positive. Exported for unit testing.
const ACTION_CLAIM_RE = /\b(?:I(?:'ve| have| just| already)?\s+(?:open(?:ed|ing)?|navigat(?:ed|ing)|sav(?:ed|ing)|add(?:ed|ing)|not(?:ed|ing)|captur(?:ed|ing)|remember(?:ed|ing)?|fill(?:ed|ing)|click(?:ed|ing)|select(?:ed|ing)|switch(?:ed|ing)|set|filed|logg(?:ed|ing))|(?:opening|navigating|saving|adding|noting|capturing|filing|logging|filling|clicking|selecting|switching)\s+(?:to\s+|your|the|that|this|it))\b/i;

// Catches the second narrate-without-call failure mode: the model emits the
// literal tool name as plain text ("ui_navigate page=\"daily_log\"",
// "I'll call daily_log_open"). Different shape from ACTION_CLAIM_RE — the
// model isn't claiming the action happened, it's writing the tool call out
// loud as if dictating to itself. Only fires when no tool actually ran.
//
// Built from the canonical tool list so it can't drift behind new tools.
const TOOL_NAME_AS_TEXT_RE = new RegExp(`\\b(?:${getAllToolNames().join('|')})\\b`, 'i');

export const detectNarrationWithoutCall = ({ finalText, toolRuns }) =>
  toolRuns?.length === 0 && !!finalText?.trim()
  && (ACTION_CLAIM_RE.test(finalText) || TOOL_NAME_AS_TEXT_RE.test(finalText));

// Short correlation id so overlapping turns in the logs can be told apart
// (user interrupts, late-arriving retries). 5 chars of base36 randomness is
// plenty for single-user PortOS.
// The speaker a text-only turn uses: the reply text is still collected by the LLM loop, nothing is synthesized.
const SILENT_SPEAKER = Object.freeze({ appendDelta: () => {}, cancel: () => {}, drain: async () => {}, ttsTimings: Object.freeze([]) });

const shortId = () => Math.random().toString(36).slice(2, 7);

// Cap on an injected per-conversation briefing (the FaceTime call host passes
// the persistent mind's). Bounded here because it rides in front of every turn
// of that conversation and a runaway caller would blow the model's window.
const MAX_SYSTEM_CONTEXT_CHARS = 4000;

// Journal dictation bypasses the model and emits only the newly appended segment.
const runDictationTurn = async ({ userText, state, signal, emit, hasHostControl }) => {
  const trimmed = userText.trim();
  // STT can return whitespace-only transcripts (Whisper on silent audio,
  // trailing partials). Don't fire a bogus append event with { entry: null };
  // just go idle and wait for the next utterance.
  if (!trimmed) {
    emit('voice:idle', { reason: 'empty-transcript' });
    return { transcript: userText, reply: '' };
  }
  if (STOP_DICTATION_RE.test(trimmed)) {
    state.dictation = { enabled: false, date: null };
    emit('voice:dictation', { enabled: false });
    const reply = 'Dictation off.';
    await emitSyntheticReply({ reply, signal, emit });
    return { transcript: userText, reply };
  }
  // Defensive: dictation can be enabled without a date (e.g. UI toggle
  // without a date, or tool side-effect missing one). Default to today so
  // we never throw here and kill the user's dictation turn.
  const dictation = state.dictation;
  const date = dictation.date || await getToday();
  if (typeof hasHostControl !== 'function' || await hasHostControl() !== true) {
    const { HOST_CONTROL_FORBIDDEN_MESSAGE } = await import('../authGate.js');
    throw new ServerError(HOST_CONTROL_FORBIDDEN_MESSAGE, { status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
  }
  // Authority and date lookups can yield to a newer turn or a dictation toggle.
  if (signal?.aborted) return { transcript: userText, reply: '' };
  if (state.dictation !== dictation) {
    emit('voice:idle', { reason: 'dictation-changed' });
    return { transcript: userText, reply: '' };
  }
  if (!dictation.date) {
    dictation.date = date;
    console.log(`🎙️  dictation missing date; defaulting to ${date}`);
    emit('voice:dictation', { enabled: true, date });
  }
  const entry = await appendJournal(date, trimmed, { source: 'voice' });
  // Ship only the delta (new segment + metadata) rather than the full
  // entry. `entry.content` and `entry.segments` grow over the day, so
  // emitting the whole record per utterance would push socket payload
  // size and serialization cost toward O(n²) during long dictation
  // sessions. The client patches local state from these fields.
  const segments = Array.isArray(entry?.segments) ? entry.segments : [];
  const segment = segments.length ? segments[segments.length - 1] : null;
  emit('voice:dailyLog:appended', {
    date,
    text: trimmed,
    segment,
    segmentCount: segments.length,
    updatedAt: entry?.updatedAt,
  });
  console.log(`🎙️  dictation → journal[${date}] +${trimmed.length} chars`);
  emit('voice:idle', { reason: 'dictation-appended' });
  return { transcript: userText, reply: '' };
};

// Execute one tool completely before the coordinator advances to its next call.
// Host authority is passed through for dispatch-time revalidation; UI refresh
// settles before the result is added to the next model iteration.
const executeTurnToolCall = async ({ tc, cfg, emit, turnId, state, signal, hasHostControl, tlog, toolRuns }) => {
  const t0 = Date.now();
  let result;
  let args = {};
  // ctx.requestUiText lets ui_read pull the visible-text blob on demand
  // (the client omits it from the index now). Bind state/emit/signal here
  // so the tool just calls ctx.requestUiText() with no plumbing.
  const ctx = {
    sideEffects: [],
    hasHostControl,
    state,
    signal,
    // ui_describe_visually: capture the active tab (client round-trip) and
    // describe it via the voice provider's vision endpoint. Provided here
    // so tools.js stays free of socket/vision coupling.
    captureScreenshot: () => requestScreenshot(emit, state, 15000, signal).then((frame) => frame?.dataUrl || null),
    describeImage: async (dataUrl, prompt) => (await describeVoiceImage(dataUrl, prompt, cfg, hasHostControl)).text,
    requestUiText: () => requestUiText(state, emit, signal),
  };
  try {
    args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
    // Argument names only: values can carry dictated journal text, captured thoughts or body-weight entries.
    const argNames = Object.keys(args).join(',') || '—';
    tlog(`tool.start ${tc.function.name} args=${argNames}`);
    result = await dispatchTool(tc.function.name, args, ctx);
    const ms = Date.now() - t0;
    toolRuns.push({ name: tc.function.name, ok: true, ms });
    tlog(`tool.done  ${tc.function.name} ok ${ms}ms`);
  } catch (err) {
    const ms = Date.now() - t0;
    result = { ok: false, error: err.message };
    if (err.code === 'HOST_CONTROL_FORBIDDEN') {
      emit('voice:error', { stage: 'tool', code: err.code, message: err.message });
    }
    toolRuns.push({ name: tc.function.name, ok: false, ms, error: err.message });
    tlog(`tool.fail  ${tc.function.name} ${ms}ms err="${err.message}"`);
  }
  // Apply server-side side-effects (dictation state) and forward
  // client-facing side-effects (navigation) over the socket.
  for (const fx of ctx.sideEffects) {
    if (fx.type === 'dictation' && state) {
      // When disabling dictation, clear the date so it can't leak to the
      // UI or be picked up by the next enable. A stale date is worse than
      // null — it can cause surprising "jumped back to April 17" behavior.
      const enabled = !!fx.enabled;
      state.dictation = {
        enabled,
        date: enabled ? (fx.date || state.dictation?.date || null) : null,
      };
      emit('voice:dictation', { enabled: state.dictation.enabled, date: state.dictation.date });
    } else if (fx.type === 'navigate') {
      emit('voice:navigate', { path: fx.path });
    } else if (fx.type === 'ui:click') {
      emit('voice:ui:click', { target: fx.target });
    } else if (fx.type === 'ui:fill') {
      emit('voice:ui:fill', { target: fx.target, value: fx.value });
    } else if (fx.type === 'ui:select') {
      emit('voice:ui:select', { target: fx.target, option: fx.option });
    } else if (fx.type === 'ui:check') {
      emit('voice:ui:check', { target: fx.target, checked: fx.checked });
    } else if (fx.type === 'theme') {
      emit('voice:theme', {
        ...(fx.themeId && { themeId: fx.themeId }),
        ...(fx.family && { family: fx.family }),
        ...(fx.mode && { mode: fx.mode }),
        ...(fx.toggle && { toggle: true }),
      });
    } else if (fx.type === 'transceiver') {
      emit('voice:transceiver', {
        action: fx.action,
        ...(fx.channel != null && { channel: fx.channel }),
      });
    }
  }
  // If the tool mutated the UI (including client-side navigation), pause
  // for the client's follow-up index push and attach the fresh summary to
  // the tool result so the next LLM iteration can chain the next action
  // against the new page state (e.g. click New Task → see the modal →
  // fill Name → click Save, all in one turn; or ui_navigate → see the
  // tasks page → click Add Task). Navigation involves a full React route
  // change and a 250ms INITIAL_DELAY_MS before the client flushes its
  // index, so give it a longer timeout than the ~120ms post-click push.
  const hasUiEffect = ctx.sideEffects.some((fx) => typeof fx.type === 'string' && fx.type.startsWith('ui:'));
  const hasNavigate = ctx.sideEffects.some((fx) => fx.type === 'navigate');
  if ((hasUiEffect || hasNavigate) && !signal?.aborted) {
    const tRefresh = Date.now();
    const timeoutMs = hasNavigate ? 1500 : 800;
    const refreshed = await waitForUiRefresh(state, timeoutMs, signal);
    tlog(`tool.refresh ${tc.function.name} ${refreshed ? 'ok' : 'timeout'} ${Date.now() - tRefresh}ms`);
    if (refreshed) {
      const summary = summarizeUi(refreshed);
      if (summary) result = { ...result, ui: summary };
    }
  }
  const sourceCards = signal?.aborted ? [] : buildVoiceSourceCards(tc.function.name, result);
  emit('voice:tool', { turnId, name: tc.function.name, args, result, ...(sourceCards.length && { sourceCards }) });
  return result;
};

// Confirmation replays go out with only the label: the client may have
// re-indexed the DOM since the stash, so a stale `target.ref` could point at a
// different element (uiInteract.resolve() prefers ref when present). Whichever
// tool stashed the record is the one replayed; click is the default.
const CONFIRM_REPLAY = {
  ui_fill: ['voice:ui:fill', (args) => ({ value: args.value })],
  ui_check: ['voice:ui:check', (args) => ({ checked: args.checked })],
};

// Destructive-action confirmation gate. A previous turn stashed a pending
// click on the session; this turn's utterance either confirms it (re-issue
// the side effect) or cancels (drop pending and continue normally). Stale
// pending records are GC'd so a forgotten "yes" minutes later can't fire a
// destructive action. Returns the early turn result, or null to continue.
const resolvePendingConfirmation = async ({ state, userText, turnId, emit, tlog, speakSyntheticReply }) => {
  const pending = state?.pendingDestructive;
  if (!pending) return null;
  state.pendingDestructive = null; // consume up-front; every branch clears it
  if (isExpired(pending)) {
    console.log(`🛑 [${turnId}] dropping expired pending destructive (${pending.tool})`);
    return null;
  }
  const decision = resolvePending(pending, userText);
  if (decision.action === 'execute') {
    const { target, tool, args } = pending;
    tlog(`confirm.execute ${tool}`);
    const [event, extra] = CONFIRM_REPLAY[tool] || ['voice:ui:click', () => ({})];
    emit(event, { target: { label: target.label }, ...extra(args) });
    const reply = `Confirmed — ${target.label}.`;
    await speakSyntheticReply(reply);
    return { transcript: userText, reply };
  }
  if (decision.action === 'cancel') {
    tlog(`confirm.cancel ${pending.tool}`);
    const reply = 'Cancelled.';
    await speakSyntheticReply(reply);
    return { transcript: userText, reply };
  }
  tlog(`confirm.passthrough — discarding pending ${pending.tool}`);
  return null;
};

// Code-agent delegation is a separate opt-in. When it's off, never offer the
// tool to the LLM even if the utterance matched the `code` intent group —
// otherwise the model could try to dispatch an agent the user hasn't enabled.
const filterToolSpecs = (specs, cfg) =>
  specs && !cfg.llm.codeAgent?.enabled ? specs.filter((s) => s.function?.name !== 'dispatch_code_agent') : specs;

// Message order is cache-driven. Backends reuse their prompt cache only up to
// the first token that differs from the previous request, and the history is
// the bulk of a call's prompt. So everything that is the same for the whole
// call (persona, caller context) goes first, then the history, and only then
// the blocks that change per turn (UI snapshot, recalled memories, the
// form-fill hint). Putting a per-turn block ahead of the history would make
// every turn re-process the full conversation.
const FORM_FILL_HINT = 'This turn puts text into a field on the page: call ui_fill with the field label and the value. '
  + 'Do not call brain_capture or daily_log_append, even if the value says remember, note, or save.';

const buildTurnMessages = async ({ cfg, systemContext, userText, userContent = userText, intent, state, history, tlog }) => {
  const messages = [
    { role: 'system', content: buildSystemPrompt(cfg) },
  ];
  // Sits after the persona so it adds context without displacing the spoken-
  // reply rules; absent/blank leaves the turn exactly as it was.
  if (typeof systemContext === 'string' && systemContext.trim()) {
    messages.push({ role: 'system', content: systemContext.trim().slice(0, MAX_SYSTEM_CONTEXT_CHARS) });
  }
  messages.push(...history);
  if (shouldIncludeUi(userText, intent.activeGroups)) {
    const uiSummary = summarizeUi(state?.ui);
    if (uiSummary) {
      messages.push({
        role: 'system',
        content: `Current UI state — use ui_click / ui_fill / ui_select / ui_check to drive these. Names shown are the exact labels; pass them as the "label" argument. ${uiSummary}`,
      });
    }
  }
  // Explicit long-term memory routing: only for retrieval-shaped turns (the
  // user asking about their own past / preferences / prior decisions). For
  // everything else we skip the search entirely so normal turns stay cheap.
  if (isRetrievalShaped(userText)) {
    const tMem = Date.now();
    const memoryBlock = await buildMemoryContext(userText);
    if (memoryBlock) {
      const count = (memoryBlock.match(/^- /gm) || []).length;
      tlog(`memory.inject ${count} memories +${Date.now() - tMem}ms`);
      messages.push({ role: 'system', content: memoryBlock });
    } else {
      tlog(`memory.none +${Date.now() - tMem}ms`);
    }
  }
  // The trimmed tool list already drops the capture tools on form-fill turns;
  // the full list keeps them, so say it in words instead.
  if (intent.formFill && intent.specs?.some((s) => s.function?.name === 'brain_capture')) {
    messages.push({ role: 'system', content: FORM_FILL_HINT });
  }
  messages.push({ role: 'user', content: userContent });
  return messages;
};

const executeTurnLlmLoop = async ({
  cfg, messages, toolSpecs, maxIterations, signal, emit, turnId, tlog, speaker, state, hasHostControl,
}) => {
  let firstLlm = null;
  let lastLlm = null;
  let finalText = '';
  const toolRuns = [];
  // Set when a tool returned confirmation_required:true. We short-circuit the
  // turn server-side rather than trusting system-prompt instructions to keep
  // the LLM from issuing further tool calls in the same turn. The pending
  // record was already stashed on state by the tool itself.
  let confirmationPrompt = null;

  try {
    for (let iter = 0; iter < maxIterations; iter++) {
      if (signal?.aborted) break;

      const iterStart = Date.now();
      let firstDeltaAt = null;
      let deltaChars = 0;
      tlog(`llm.start iter=${iter + 1}/${maxIterations} provider=${cfg.llm.provider || 'lmstudio'} model=${cfg.llm.model} tools=${toolSpecs?.length || 0} msgs=${messages.length}`);
      const llm = await streamChat(messages, {
        provider: cfg.llm.provider,
        model: cfg.llm.model,
        signal,
        onTimeout: () => speaker.cancel('timeout'),
        tools: toolSpecs,
        tag: turnId,
        // The call UI shows "Loading model" instead of "Thinking" until tokens arrive.
        onModelLoading: ({ model }) => {
          tlog(`llm.loading iter=${iter + 1} model=${model} (not resident)`);
          emit('voice:llm:loading', { model });
        },
        onDelta: (delta) => {
          if (firstDeltaAt === null) {
            firstDeltaAt = Date.now();
            tlog(`llm.ttft  iter=${iter + 1} ${firstDeltaAt - iterStart}ms model=${lastLlm?.model || cfg.llm.model}`);
          }
          deltaChars += delta.length;
          emit('voice:llm:delta', { turnId, delta });
          speaker.appendDelta(delta);
        },
      });
      if (!firstLlm) firstLlm = llm;
      lastLlm = llm;
      tlog(`llm.done  iter=${iter + 1} ${Date.now() - iterStart}ms resolve=${llm.resolveMs ?? '—'}ms model=${llm.model} text=${(llm.text || '').length}c spoken=${deltaChars}c tool_calls=${llm.toolCalls?.length || 0} finish=${llm.finishReason ?? '—'}`);
      // Accumulate spoken text across tool-calling iterations. The old single-
      // assignment version dropped every earlier segment, so the persisted
      // `reply` (and next turn's history) diverged from what the user actually
      // heard when the model spoke before/between tool calls.
      if (llm.text) finalText += (finalText ? ' ' : '') + llm.text;

      if (!llm.toolCalls?.length) break;

      // Assign stable IDs up-front so the assistant's tool_calls[].id and each
      // tool response's tool_call_id are guaranteed to match, even when the
      // upstream stream omitted tc.id. Previously the fallback `call_<index>`
      // was computed only at the tool-response side, so the assistant entry
      // could carry a different id and the next LLM iteration wouldn't pair
      // the result with the call.
      const callsWithIds = llm.toolCalls.map((tc, i) => ({
        ...tc,
        resolvedId: tc.id || `call_${iter}_${tc.index ?? i}`,
      }));

      // Persist the assistant's tool-call turn, then execute each call and
      // feed the result back as a 'tool' message for the next iteration.
      messages.push({
        role: 'assistant',
        content: llm.text || null,
        tool_calls: callsWithIds.map((tc) => ({
          id: tc.resolvedId,
          type: tc.type,
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      });

      for (const tc of callsWithIds) {
        if (signal?.aborted) break;
        const result = await executeTurnToolCall({ tc, cfg, emit, turnId, state, signal, hasHostControl, tlog, toolRuns });
        messages.push({
          role: 'tool',
          tool_call_id: tc.resolvedId,
          content: JSON.stringify(result),
        });
        // Destructive-action short-circuit: the tool stashed a pending record on
        // state and returned a deterministic confirmation prompt. Stop executing
        // further tool calls in this turn AND skip the next LLM iteration so the
        // model can't (a) issue more tool calls that overwrite pendingDestructive
        // or fire unrelated side effects, or (b) paraphrase the prompt in its
        // own voice. The next user utterance ("yes"/"cancel") is handled by the
        // pre-LLM gate in runTurn.
        if (result?.confirmation_required) {
          confirmationPrompt = result.summary || 'That looks destructive — confirm by saying "yes" or "cancel" to skip.';
          break;
        }
      }
      if (confirmationPrompt) break;
    }
  } catch (err) {
    speaker.cancel('error');
    throw err;
  }

  return { firstLlm, lastLlm, finalText, toolRuns, confirmationPrompt };
};

// Prefill the fixed part of every turn's prompt (persona + tool schemas,
// about 7k tokens with all tools) so the first turn of a call starts from a
// cached prefix instead of paying several seconds of prompt processing. Ollama
// only reuses its cache from saved checkpoints, and a request that ends right
// at the end of the persona leaves one exactly where every turn's prompt
// diverges. Local backends only: a hosted provider would bill the warm-up.
const PREFIX_WARM_DEDUPE_MS = 30_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
let lastPrefixWarm = { key: '', at: 0, pending: null };

export const warmPromptPrefix = async ({ reason = 'call' } = {}) => {
  const cfg = await getAgentVoiceConfig();
  if (!cfg?.enabled) return { warmed: false, reason: 'voice-disabled' };
  const toolsEnabled = !!cfg.llm.tools?.enabled;
  const { apiBase } = await resolveLlmEndpoint(cfg.llm.provider);
  let host = '';
  try { host = new URL(apiBase).hostname; } catch { host = ''; }
  if (!LOOPBACK_HOSTS.has(host)) return { warmed: false, reason: 'not-local' };

  const messages = [{ role: 'system', content: buildSystemPrompt(cfg) }];
  // Per-turn tool lists have no shared prefix past the persona, but the
  // request still loads the model.
  const perTurnTools = toolsEnabled && cfg.llm.tools?.trimByIntent === true;
  const tools = toolsEnabled && !perTurnTools ? filterToolSpecs(getToolSpecs(), cfg) : undefined;
  const key = JSON.stringify([cfg.llm.provider, cfg.llm.model, messages, tools]);
  if (lastPrefixWarm.key === key && (lastPrefixWarm.pending || Date.now() - lastPrefixWarm.at < PREFIX_WARM_DEDUPE_MS)) {
    return { warmed: false, reason: 'recent' };
  }
  const started = Date.now();
  // onModelLoading opts into the cold-load timeout (the model may still have
  // to load before the prefill can run) and shows the load in the status badge.
  let releaseLoading = null;
  const pending = streamChat(messages, {
    provider: cfg.llm.provider, model: cfg.llm.model, tools, maxTokens: 1, tag: `warm:${reason}`,
    onModelLoading: ({ model }) => { releaseLoading = markVoiceLlmWarming(cfg.llm.provider, model); },
  });
  lastPrefixWarm = { key, at: started, pending };
  try {
    await pending;
    if (lastPrefixWarm.pending === pending) {
      lastPrefixWarm = { key, at: Date.now(), pending: null };
    }
    console.log(`🎙️ voice.prefix.warm ${reason} tools=${tools?.length || 0} ${Date.now() - started}ms`);
    return { warmed: true, ms: Date.now() - started };
  } finally {
    if (lastPrefixWarm.pending === pending) {
      lastPrefixWarm = { key: '', at: 0, pending: null };
    }
    releaseLoading?.();
  }
};

// Add the images the user is showing to this turn's message: a fresh frame of
// the shared tab (skipped when the screen is unchanged since the last frame in
// the conversation) plus any uploads queued since the last turn. Each image is
// a labeled description block that the client shows as a chip.
const withAttachedImages = async ({ userText, cfg, state, emit, signal, hasHostControl, tlog }) => {
  if (!state) return userText;
  const describe = (dataUrl) => describeVoiceImage(dataUrl, IMAGE_DESCRIBE_PROMPT, cfg, hasHostControl);
  const frame = await attachTabFrame(state, {
    capture: () => requestScreenshot(emit, state, TURN_FRAME_TIMEOUT_MS, signal),
    describe,
    emit,
    newId: () => `tab_${shortId()}`,
  });
  if (frame) tlog('image.frame attached');
  const tImages = Date.now();
  const blocks = await takePendingImages(state, { emit, signal });
  if (blocks.length) tlog(`image.attach ${blocks.length} image(s) ${blocks.reduce((n, b) => n + b.length, 0)}c +${Date.now() - tImages}ms wait`);
  return appendImageBlocks(userText, blocks);
};

/**
 * Run one turn.
 *
 * @param {object} args
 * @param {Buffer} args.audio        — utterance audio bytes
 * @param {string} args.mimeType     — e.g. 'audio/webm', 'audio/wav'
 * @param {Array}  args.history      — prior conversation messages
 * @param {(event:string, payload:any) => void} args.emit
 * @param {AbortSignal} [args.signal]
 * @param {boolean} [args.speak=true]  false = text only: no TTS, the reply is returned for another voice to say
 *   (the realtime speech-to-speech voice speaks the result of a task it delegated).
 * @param {string} [args.turnId]     the caller's id for this turn, so its own error events can name it too
 * @returns {Promise<{ transcript: string, reply: string, userContent?: string }>} userContent is
 *   the message sent to the model when images were added to it.
 */
export const runTurn = async ({ audio, text, mimeType, source, history = [], emit: emitEvent, signal, state, systemContext = null, hasHostControl, speak = true, turnId = shortId() }) => {
  // The on-air Voice Call channel's agent: global settings plus that channel's overrides.
  const cfg = await getAgentVoiceConfig();
  if (signal?.aborted) return { transcript: '', reply: '' };

  const turnStart = Date.now();
  // Every event of this turn carries its id, TTS audio and cancel included, so
  // the browser admits a turn's output by id instead of inferring turn
  // boundaries from event order. The field is additive for older clients.
  const emit = (event, data) => emitEvent(event, { ...data, turnId });
  const elapsed = () => Date.now() - turnStart;
  // The Voice Call timing debug toggle (state.timingDebug) mirrors each stage line to the client's
  // Transmission log; the server console keeps the same lines either way.
  const tlog = (msg) => {
    const ms = elapsed();
    console.log(`🎙️ [${turnId}] ${msg} +${ms}ms`);
    if (state?.timingDebug) emit('voice:timing', { turnId, label: msg, ms });
  };

  tlog(`turn.start source=${text ? 'text' : 'audio'} ${text ? `chars=${String(text).length}` : `bytes=${audio?.byteLength || audio?.length || 0} mime=${mimeType || '—'}`}`);

  let userText = text;
  let sttLatencyMs = 0;
  if (!userText) {
    tlog(`stt.start`);
    const stt = await transcribe(audio, { mimeType, signal });
    sttLatencyMs = stt.latencyMs;
    userText = isNonSpeechMarker(stt.text) ? '' : stt.text;
    tlog(`stt.done ${sttLatencyMs}ms chars=${userText.length}`);
    emit('voice:transcript', { turnId, text: userText, latencyMs: stt.latencyMs });
  } else {
    // VoiceWidget treats transcripts with source !== 'text' as server-STT
    // output and appends them to the chat log. Web Speech already appended
    // the user's words locally on onFinal, so reclassifying this echo as
    // 'voice' would duplicate the message. Keep `source` stable and expose
    // the caller's routing hint separately so dictation/Origin-aware code
    // can still distinguish typed vs spoken without breaking chat history.
    tlog(`input.text chars=${userText.length} source=${source || 'text'}`);
    emit('voice:transcript', {
      turnId,
      text: userText,
      latencyMs: 0,
      source: 'text',
      inputSource: source || 'text',
    });
  }

  if (!userText) {
    tlog(`done empty-input stt=${sttLatencyMs}ms`);
    emit('voice:idle', { reason: 'empty-transcript' });
    return { transcript: '', reply: '' };
  }
  if (signal?.aborted) return { transcript: userText, reply: '' };

  // Echo gate: if the transcript looks like the bot's own TTS being picked
  // up by a laptop mic (built-in mic + speakers, no headphones), drop the
  // turn rather than feeding it to the LLM. Without this gate the bot
  // replies to its own voice and runs in a feedback loop.
  //
  // Only applies to spoken input — typed text never echoes. The detector is
  // length-gated (< 4 words always passes) so short barge-ins like "wait"
  // and "stop" still interrupt even if those words appear in TTS.
  if (state?.recentTts?.length && (!text || source === 'voice')) {
    if (isEchoOfRecentTts(userText, state.recentTts)) {
      console.log(`🔇 [${turnId}] dropping TTS echo (${userText.length} chars)`);
      emit('voice:idle', { reason: 'echo-suppressed' });
      return { transcript: userText, reply: '' };
    }
  }

  // Dictation mode bypasses the LLM: speech goes into the daily log, and
  // the stop phrase ends dictation with a canonical spoken reply.
  //
  // Only applies to spoken input. Typed input (the "Read back" button,
  // assistant-issued sendText, manual typing) bypasses dictation so the
  // user can still drive the app while dictation is live. Web Speech mode
  // hands transcripts over as voice:text with source='voice', so we honor
  // that hint in addition to the no-text case.
  const isSpokenInput = !text || source === 'voice';
  if (isSpokenInput && state?.dictation?.enabled) {
    return runDictationTurn({ userText, state, signal, emit, hasHostControl });
  }

  const speakSyntheticReply = (reply) => (speak ? emitSyntheticReply({ reply, signal, recentTts: state?.recentTts, emit }) : undefined);

  const confirmed = await resolvePendingConfirmation({ state, userText, turnId, emit, tlog, speakSyntheticReply });
  if (confirmed) return confirmed;

  const clockIntent = voiceClockIntent(userText);
  if (clockIntent) {
    const reply = await voiceClockReply(clockIntent);
    if (signal?.aborted) return { transcript: userText, reply: '' };
    await speakSyntheticReply(reply);
    return { transcript: userText, reply };
  }

  const toolsEnabled = !!cfg.llm.tools?.enabled;
  const intent = toolsEnabled
    ? getTurnToolSpecs(userText, { trimByIntent: cfg.llm.tools?.trimByIntent === true })
    : { specs: undefined, ...resolveTurnIntent(userText) };
  const toolSpecs = filterToolSpecs(intent.specs, cfg);
  const userContent = await withAttachedImages({ userText, cfg, state, emit, signal, hasHostControl, tlog });
  if (signal?.aborted) return { transcript: userText, reply: '' };
  // The history keeps the image descriptions so later turns can refer to them.
  const imagesAdded = userContent === userText ? {} : { userContent };
  const messages = await buildTurnMessages({ cfg, systemContext, userText, userContent, intent, state, history, tlog });
  const maxIterations = Math.max(1, cfg.llm.tools?.maxIterations ?? 3);

  const speaker = speak ? createTurnTtsSpeaker({ signal, state, emit, tlog }) : SILENT_SPEAKER;
  const { firstLlm, lastLlm, finalText, toolRuns, confirmationPrompt } = await executeTurnLlmLoop({
    cfg, messages, toolSpecs, maxIterations, signal, emit, turnId, tlog, speaker, state, hasHostControl,
  });
  await speaker.drain();

  // Destructive-confirm short-circuit: drain any already-streamed sentences
  // (the model may have spoken "Okay, deleting that" before the tool call),
  // then speak the deterministic confirmation prompt and end the turn. This
  // replaces relying on system-prompt instructions to keep the LLM from
  // continuing tool iterations — the gate is enforced server-side regardless
  // of what the model would have done next.
  if (confirmationPrompt && !signal?.aborted) {
    tlog(`confirm.prompt chars=${confirmationPrompt.length}`);
    if (speak) {
      await emitSyntheticReply({ reply: confirmationPrompt, signal, recentTts: state?.recentTts, emit });
    }
    return { transcript: userText, reply: confirmationPrompt, ...imagesAdded };
  }

  const totalMs = Date.now() - turnStart;
  const { ttsTimings } = speaker;
  const ttsTotal = ttsTimings.reduce((a, b) => a + b, 0);
  const inputKind = text ? 'text' : 'voice';
  const toolSummary = toolRuns.length
    ? ` · tools=${toolRuns.map((r) => `${r.name}(${r.ok ? `${r.ms}ms` : 'err'})`).join(',')}`
    : '';
  tlog(
    `turn.summary ${inputKind} ${totalMs}ms — ` +
    `stt=${sttLatencyMs}ms · ` +
    `llm[${lastLlm?.model}] ttft=${firstLlm?.ttfbMs ?? '—'}ms total=${lastLlm?.totalMs}ms finish=${lastLlm?.finishReason ?? '—'} · ` +
    `tts=${ttsTotal}ms (${ttsTimings.length} sentences)` +
    toolSummary
  );

  // Empty content is not proof of tool incompatibility. Preserve a definite
  // length stop and don't ask users to disable tools based on an empty stream.
  if (!signal?.aborted && !finalText.trim() && toolRuns.length === 0) {
    const model = lastLlm?.model || cfg.llm.model;
    const hint = lastLlm?.finishReason === 'length'
      ? `Model ${model} reached its output limit before replying. This can happen when thinking uses the budget. Try a faster or lower-thinking voice model.`
      : `Model ${model} returned no spoken reply or tool call. Try again or select a different voice model in Settings.`;
    console.warn(`🎙️  empty LLM output — ${hint}`);
    emit('voice:error', { stage: 'llm', message: hint });
  } else if (!signal?.aborted && toolsEnabled && detectNarrationWithoutCall({ finalText, toolRuns })) {
    // Narrate-instead-of-call: the model claimed to do something but never
    // invoked a tool. User already heard the narration via TTS; surface a
    // toast so they know the action didn't actually happen and can rephrase.
    console.log(`🎙️ [${turnId}] narrate-without-call user_chars=${userText.length} reply_chars=${finalText.length}`);
    emit('voice:error', {
      stage: 'llm',
      message: "I said I'd do that but didn't actually call the tool. Try rephrasing — e.g. \"open my daily log\" or \"go to tasks\".",
    });
  }

  emit('voice:llm:done', { turnId, text: finalText, model: lastLlm?.model, ttfbMs: firstLlm?.ttfbMs });
  emit('voice:idle', { reason: 'turn-complete' });
  return { transcript: userText, reply: finalText, ...imagesAdded };
};
