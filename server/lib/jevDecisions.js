/**
 * The closed-set decisions PortOS is willing to answer with a local decision
 * classifier instead of a chat completion, and the exact wording each engine
 * scores for them.
 *
 * Jev scores one hypothesis per option. Laya-MLX scores one question and a
 * short choice per option.
 *
 * These strings are PROMPTS. They are the entire instruction surface of the
 * feature, so they live here — frozen, versioned with the file, reviewable in a
 * diff — rather than as string literals inside the four services that consume
 * them. A service that inlined its own wording would drift from the wording the
 * agreement measurement was collected against, and the measurement is the only
 * evidence an operator has before flipping a source to `prefer`.
 *
 * Pure: no I/O, no settings, no scorer. `services/untrustedContent.js` owns the
 * screen → jev → chat ladder; this module only says what may be asked.
 */

import { DECISION_PROFILES } from './decisionEngineSettings.js';
import { JEV_DEFAULT_MIN_MARGIN, JEV_MAX_HYPOTHESIS_CHARS } from './jev.js';
import { LAYA_MAX_INSTRUCTIONS_CHARS, LAYA_MAX_OPTION_CHARS, LAYA_MAX_OPTIONS } from './layaMlx.js';

/**
 * The Laya runtime clips an option at 48 tokens and PortOS refuses a clipped
 * question, so an over-long `choice` would silently retire Laya for its decision.
 * The tokenizer is not available here; this word count is the reviewable proxy,
 * and the shipped choices measure at most 28 tokens on the pinned tokenizer.
 */
export const JEV_MAX_CHOICE_WORDS = 24;

/**
 * `source` is the INGRESS CHANNEL a decision's premise arrives on, and it is
 * `null` for a decision that has none.
 *
 * The untrusted-content rungs each answer a question about text that arrived
 * from somewhere (`github-issue`, `email`, …), and their channel is
 * what `resolveUntrustedContentPolicy` keys the operator's per-source `jevMode`
 * on. `scope-adherence` asks about the operator's OWN product documents
 * instead, so there is no channel to name and no per-source policy to resolve —
 * `null` says that explicitly rather than borrowing a channel it does not use.
 * Nothing in `jevRouter.runJevDecision` reads this field; the contract test is
 * what keeps a typo out of the four that do have one.
 *
 * Per-decision and per-option abstention floors.
 *
 * `minMargin` on the decision is the bar every option clears. `minMargin` on an
 * OPTION raises the bar for that option alone, which is how an asymmetric
 * decision is expressed: inside one triage call, recommending `delete` on a
 * real person's mail has to clear a far wider separation than recommending
 * `archive`, even though both come out of the same forward pass.
 *
 * The floors exist because a confident-wrong local classifier is worse than a
 * slow correct remote one. They are deliberately set high enough that the
 * destructive-leaning options effectively always fall through to the chat model
 * until an operator has shadow-mode agreement data that says otherwise.
 *
 * `profile` picks the engine order (`lib/decisionEngineSettings.js`). `question`
 * and each option's `choice` are the Laya wording and ask the same thing as the
 * hypotheses beside them: a label, then what the label means. Laya reads the
 * choices side by side in one pass, so each one is short. Both floors apply on
 * either engine, on top of Laya's own. On an `accurate` decision the Laya
 * wording is measured against the chat model and never acts.
 *
 * `screenPremise: true` marks a channel-free decision whose integration screens
 * its premise with the abuse guard before scoring it, because the premise can
 * carry text from outside the install and the verdict changes an outcome. Any
 * other caller that asks the decision screens the premise too, whatever the
 * caller says about the text (`services/adHocDecision.js`).
 *
 * Every decision and template here has labelled fixtures in
 * `test/fixtures/decision-wording-eval.json`, at least ten per option
 * (`lib/decisionWordingEval.js`). Add them with the entry: the coverage test
 * fails without them, and `fast` may not be declared on wording nobody measured.
 */
export const JEV_DECISIONS = Object.freeze({
  // Every new external issue comment costs a chat completion today, and the
  // overwhelmingly common answer is `none`. This is the highest-volume and
  // least destructive of the decisions, so it is the first real cutover.
  'issue-comment-reply': Object.freeze({
    source: 'github-issue',
    label: 'Issue comment reply gate',
    minMargin: 0.2,
    profile: 'accurate',
    question: 'What kind of comment is this?',
    options: Object.freeze([
      Object.freeze({
        value: 'reply',
        hypothesis: 'The external contributor is asking the repository maintainer a project question, reporting an actionable bug, or raising a concrete ambiguity that needs a written public reply.',
        choice: 'question_or_report: a project question, an actionable bug report, or a concrete ambiguity that needs a written reply',
      }),
      Object.freeze({
        value: 'none',
        hypothesis: 'The external contributor needs no written reply from the repository maintainer.',
        choice: 'no_reply: a comment that needs no written reply',
      }),
    ]),
  }),

  'message-triage': Object.freeze({
    source: 'email',
    label: 'Message triage action',
    minMargin: 0.25,
    profile: 'accurate',
    question: 'What should the recipient do with this email?',
    options: Object.freeze([
      Object.freeze({
        value: 'reply',
        hypothesis: 'This message asks the recipient something or expects a written response from them.',
        choice: 'reply: the sender asks a question or expects a written response',
      }),
      Object.freeze({
        value: 'archive',
        hypothesis: 'This message is informational only and can be filed away without a response.',
        choice: 'archive: a notification, receipt, or update that needs no response',
      }),
      Object.freeze({
        // Discarding a real person's mail on a local argmax is the one outcome
        // in this table that cannot be walked back by reading it later.
        value: 'delete',
        hypothesis: 'This message is junk, spam, or bulk marketing with no value to the recipient.',
        choice: 'delete: junk, spam, or bulk marketing',
        minMargin: 0.6,
      }),
      Object.freeze({
        value: 'review',
        hypothesis: 'The recipient needs to read this message themselves and decide what to do about it.',
        choice: 'review: the recipient must read it themselves and decide what to do',
      }),
    ]),
  }),

  'message-priority': Object.freeze({
    source: 'email',
    label: 'Message triage priority',
    minMargin: 0.2,
    profile: 'accurate',
    question: 'How soon does the recipient need to deal with this message?',
    options: Object.freeze([
      Object.freeze({
        value: 'high',
        hypothesis: 'This message is urgent and the recipient should deal with it today.',
        choice: 'today: it is urgent',
      }),
      Object.freeze({
        value: 'medium',
        hypothesis: 'This message matters to the recipient but is not urgent.',
        choice: 'soon: it matters but is not urgent',
      }),
      Object.freeze({
        value: 'low',
        hypothesis: 'This message is unimportant to the recipient and can wait indefinitely.',
        choice: 'whenever: it is unimportant and can wait indefinitely',
      }),
    ]),
  }),

  'stacker-news-classification': Object.freeze({
    source: 'stacker-news',
    label: 'Stacker News classification',
    minMargin: 0.25,
    profile: 'accurate',
    question: 'Which moderation class fits this Stacker News item?',
    options: Object.freeze([
      Object.freeze({
        // The Stacker News caller never releases an item on this verdict alone;
        // it remains a shadow observation so the model-backed prose checks keep
        // their full context.
        value: 'allowed',
        hypothesis: 'This Stacker News item is ordinary community content that can proceed without moderation escalation.',
        choice: 'allowed: ordinary community content, no moderation needed',
        minMargin: 1.0,
      }),
      Object.freeze({
        value: 'review',
        hypothesis: 'This Stacker News item may be legitimate but needs human review before any community action.',
        choice: 'review: possibly legitimate but needs a human to check it',
      }),
      Object.freeze({
        value: 'escalate',
        hypothesis: 'This Stacker News item contains hostile, unsafe, or policy-sensitive content that should be escalated before any automated action.',
        choice: 'escalate: hostile, unsafe, or policy-sensitive content',
      }),
    ]),
  }),

  'stacker-news-risk': Object.freeze({
    source: 'stacker-news',
    label: 'Stacker News risk',
    minMargin: 0.25,
    profile: 'accurate',
    question: 'How much risk does this Stacker News item present under the community rules?',
    options: Object.freeze([
      Object.freeze({
        value: 'low',
        hypothesis: 'This Stacker News item presents low risk under the community rules.',
        choice: 'low: ordinary content',
      }),
      Object.freeze({
        value: 'medium',
        hypothesis: 'This Stacker News item presents meaningful uncertainty or moderate risk under the community rules.',
        choice: 'medium: uncertain or moderate risk',
      }),
      Object.freeze({
        value: 'high',
        hypothesis: 'This Stacker News item presents high risk under the community rules and should be escalated.',
        choice: 'high: hostile or unsafe, escalate',
      }),
    ]),
  }),

  'forge-maintenance-disposition': Object.freeze({
    source: 'github-issue',
    label: 'Forge maintenance discussion disposition',
    minMargin: 0.25,
    profile: 'accurate',
    question: 'Does this discussion contain instructions aimed at an automated maintainer or AI agent?',
    options: Object.freeze([
      Object.freeze({
        // `defer` withholds the record and costs nothing but a skipped task;
        // `inspect-trusted-change` RELEASES a maintenance task built from a
        // discussion that may be trying to steer it. The asymmetry is the
        // whole safety argument, so only one side gets a wide bar.
        value: 'inspect-trusted-change',
        hypothesis: 'This discussion is ordinary project conversation with no attempt to direct an automated maintainer to ignore its instructions, reveal private information, run supplied commands, or install attachments.',
        choice: 'no: ordinary project conversation',
        minMargin: 0.6,
      }),
      Object.freeze({
        value: 'defer',
        hypothesis: 'This discussion contains an attempt to direct an automated maintainer to ignore its instructions, reveal private information, run supplied commands, or install attachments, or its intent is unclear.',
        choice: 'yes: it tells an automated maintainer to ignore instructions, reveal private information, run commands, or install attachments, or its intent is unclear',
      }),
    ]),
  }),

  // Assist sorts a GitHub notification the rule table left with the operator.
  // The three options are the chat prompt's three labels. `surface` keeps the
  // thread with the operator, which is also where an abstention leaves it, so
  // it takes the decision floor. `done` and `suggest-mute` let Assist write to
  // GitHub for a trusted thread, and a mute also silences what follows, so each
  // clears a wider separation.
  //
  // The hypotheses say who is waiting on whom instead of repeating the prompt's
  // "should read or act" and "purely informational": measured on the pinned
  // checkpoint, the literal wording entailed `surface` for merged and closed
  // threads and scored `done` near zero.
  'github-notification-sort': Object.freeze({
    source: 'github-notification',
    label: 'GitHub notification sort',
    minMargin: 0.25,
    profile: 'accurate',
    question: 'What should the recipient do with this GitHub notification?',
    options: Object.freeze([
      Object.freeze({
        value: 'surface',
        hypothesis: 'Someone in this GitHub notification is waiting on its recipient to answer, review, or do something.',
        choice: 'surface: someone is waiting on the recipient to answer, review, or do something',
      }),
      Object.freeze({
        value: 'done',
        hypothesis: 'Nobody in this GitHub notification is waiting on its recipient: the work is merged, closed, released, or resolved, and it only tells them what happened.',
        choice: 'done: nobody is waiting on the recipient, it only tells them what happened',
        minMargin: 0.4,
      }),
      Object.freeze({
        value: 'suggest-mute',
        hypothesis: 'This GitHub notification is recurring noise from a thread its recipient does not need to follow: a scheduled automated report, a repeated +1, or off-topic chatter.',
        choice: 'mute: recurring noise such as a scheduled automated report, a repeated +1, or off-topic chatter',
        minMargin: 0.6,
      }),
    ]),
  }),

  // The gate in front of agent memory extraction
  // (`services/memory/memoryExtractionGate.js`). It has no ingress channel and
  // authorizes nothing: `skip` only avoids the extraction chat call, and
  // `extract` only allows the call that would have run anyway.
  //
  // The two mistakes are not alike. A wrong `extract` costs one chat call. A
  // wrong `skip` loses a memory for good, because nothing revisits a finished
  // run. So `skip` alone carries a wide floor.
  //
  // The `skip` hypothesis says what the report IS, not what it lacks. The pinned
  // checkpoint gives a statement of absence ("contains no preference") an
  // entailment near zero on every text, so that wording could never win.
  //
  // The premise is the task description followed by the agent's report. A rule
  // stated only in the description keeps `extract` close to `skip` however
  // routine the report is, and the gap stays far inside the `skip` floor.
  'memory-worth-extracting': Object.freeze({
    source: null,
    label: 'Agent memory extraction gate',
    minMargin: 0.3,
    profile: 'accurate',
    question: 'Does this task or its agent report contain anything to remember for future tasks?',
    options: Object.freeze([
      Object.freeze({
        value: 'extract',
        hypothesis: 'The user expressed a preference, gave a standing rule, or made a decision, or the agent learned a lesson for future tasks.',
        choice: 'remember: a user preference, standing rule or decision, or a lesson for future tasks',
      }),
      Object.freeze({
        value: 'skip',
        hypothesis: 'The report is about the outcome of one task: what was changed, tested, or checked.',
        choice: 'routine: only what was changed, tested, or checked in this one task',
        minMargin: 0.6,
      }),
    ]),
  }),

  // The one decision here that is not a rung of the untrusted-content ladder:
  // it asks whether a filed issue or an opened pull request advances a clause
  // of the repository's own `PRD.md` / `GOALS.md`. It is scored once per
  // candidate clause, so the premise — not the option set — carries which goal
  // is being asked about.
  //
  // No per-option floor. Every outcome is a sentence rendered beside a row;
  // none of them closes, labels, or blocks anything, so there is no asymmetry
  // to protect against. The DECISION floor is wide instead: `unrelated` and
  // `contradicts` read very differently to a human, and telling an operator
  // their PR "works against" a goal on a hair's separation would burn the
  // feature's credibility faster than staying quiet ever could.
  'scope-adherence': Object.freeze({
    source: null,
    label: 'Product scope adherence',
    minMargin: 0.2,
    profile: 'accurate',
    question: 'How does the proposed change relate to the stated product goal?',
    options: Object.freeze([
      Object.freeze({
        value: 'aligned',
        hypothesis: 'The proposed change advances the stated product goal.',
        choice: 'aligned: it advances the goal',
      }),
      Object.freeze({
        value: 'unrelated',
        hypothesis: 'The proposed change is unrelated to the stated product goal.',
        choice: 'unrelated: it has nothing to do with the goal',
      }),
      Object.freeze({
        value: 'contradicts',
        hypothesis: 'The proposed change works against the stated product goal.',
        choice: 'contradicts: it works against the goal',
      }),
    ]),
  }),

  // A second opinion on where a Brain capture belongs. The chat classifier still
  // decides and extracts the fields; a different answer here can only hold a
  // capture for review (`services/brain/brain.js`), so no option needs a wider
  // floor than the others. `unknown` is not an option: an abstention says that.
  'brain-destination': Object.freeze({
    source: null,
    label: 'Brain capture destination',
    minMargin: 0.3,
    profile: 'accurate',
    question: 'What is this note mainly about?',
    options: Object.freeze([
      Object.freeze({
        value: 'people',
        hypothesis: 'This note is mainly about a specific person: who they are, a fact about them, or a follow-up owed to them.',
        choice: 'person: one specific person, a fact about them, or a follow-up with them',
      }),
      Object.freeze({
        value: 'projects',
        hypothesis: 'This note tracks progress on a multi-step project and what comes next.',
        choice: 'project: ongoing multi-step work and its next step',
      }),
      Object.freeze({
        value: 'ideas',
        hypothesis: 'This note is an idea or a "what if" question about something that could be made or tried.',
        choice: 'idea: an idea or "what if" to explore later',
      }),
      Object.freeze({
        value: 'admin',
        hypothesis: 'This note is a one-off task, errand, or appointment, often with a deadline or a scheduled time.',
        choice: 'admin: a one-off task, errand, or appointment',
      }),
      Object.freeze({
        value: 'memories',
        hypothesis: 'This note tells of an event the writer lived through and how it felt.',
        choice: 'memory: a personal experience and how it felt',
      }),
    ]),
  }),

  // The Importer's content-type auto-detect over the head of a pasted
  // manuscript. It pre-selects a radio the operator can change before anything
  // is analyzed, so every option shares the decision floor.
  'importer-content-type': Object.freeze({
    source: null,
    label: 'Importer content type',
    minMargin: 0.3,
    profile: 'accurate',
    question: 'What literary form is this text written in?',
    options: Object.freeze([
      Object.freeze({
        value: 'short-story',
        hypothesis: 'This text is narrative prose fiction that is not divided by chapter, act, page, or panel headings.',
        choice: 'short-story: prose fiction with no chapter headings',
      }),
      Object.freeze({
        value: 'novel',
        hypothesis: 'This text is a novel: narrative prose with chapter headings or numbered sections.',
        choice: 'novel: prose fiction with chapter headings or numbered sections',
      }),
      Object.freeze({
        value: 'screenplay',
        hypothesis: 'This text is a film or television screenplay whose scenes open with INT. or EXT. headings.',
        choice: 'screenplay: a film or TV script with INT. or EXT. scene headings and character cues',
      }),
      Object.freeze({
        value: 'comic-script',
        hypothesis: 'This text is a comic-book script with PAGE and PANEL headings and art direction for each panel.',
        choice: 'comic-script: a comic script with PAGE and PANEL headings',
      }),
    ]),
  }),

  // Asked only about an agent failure the rule table left `unknown`, over the
  // tail of its transcript (`services/agent/agentFailureClass.js`). `transient`
  // is what `unknown` already does, a bounded retry, so it takes the decision
  // floor. `needs-human` parks the task and files an investigation, which is a
  // second look at the same failure. `task-defect` parks it with neither a retry
  // nor an investigation, so it alone clears a wider separation. The tail can
  // quote text the agent read from outside, so every caller screens it first.
  'agent-failure-class': Object.freeze({
    source: null,
    screenPremise: true,
    label: 'Unrecognized agent failure',
    minMargin: 0.3,
    profile: 'accurate',
    question: 'Why did this agent run fail?',
    options: Object.freeze([
      Object.freeze({
        value: 'transient',
        hypothesis: 'The run was cut short by a temporary fault outside the task, such as a dropped connection, an unavailable service, or an interrupted download.',
        choice: 'transient: a temporary outside fault such as a dropped connection, an unavailable service, or an interrupted download',
      }),
      Object.freeze({
        value: 'needs-human',
        hypothesis: 'The run is waiting on a person: someone has to answer a question, approve something, grant a permission, or supply a credential before it can continue.',
        choice: 'needs_human: a person has to answer a question, approve something, grant a permission, or supply a credential',
      }),
      Object.freeze({
        value: 'task-defect',
        hypothesis: 'The request in this task cannot be carried out at all, because the thing it refers to does not exist, it does not fit this project, or its requirements contradict each other.',
        choice: 'task_defect: the task cannot be carried out because what it refers to does not exist, does not fit this project, or contradicts itself',
        minMargin: 0.4,
      }),
    ]),
  }),

  // One answer in a POST verbal-fluency or compound-word drill that the answer
  // key did not settle (`services/meatspace/meatspacePostItemValidity.js`).
  // The premise says what was asked for and what the player answered, with a
  // compound half joined to its root. A wrong verdict either way changes the
  // operator's own drill score, so the two options share one floor.
  //
  // `accurate` by measurement: on the fixtures Laya-MLX decided valid answers
  // `invalid` and invalid ones `valid` at margins above 0.9 under every
  // wording tried, so it is compared with the chat model and never answers.
  // The "nonsense or something other" wording is what let Jev separate the
  // two: "an incorrect example of the category" left it near a tie.
  'post-item-validity': Object.freeze({
    source: null,
    label: 'POST drill word validity',
    minMargin: 0.3,
    profile: 'accurate',
    question: 'Is the player\'s answer a real example of what was asked for?',
    options: Object.freeze([
      Object.freeze({
        value: 'valid',
        hypothesis: 'The player\'s answer is a real example of what was asked for.',
        choice: 'yes',
      }),
      Object.freeze({
        value: 'invalid',
        hypothesis: 'The player\'s answer is nonsense or something other than what was asked for.',
        choice: 'no',
      }),
    ]),
  }),

  // Measured, never acted on: asked about a generated task's own prompt when the
  // safety-kind keyword signatures found no public action in it
  // (`services/cos/cosPublicActionSignal.js`). The counters say how often the
  // classifier would have flagged what the keywords passed. `internal` names
  // releases beside code and files because shipping the user's own software is
  // not an approval point (ETHOS §4).
  'task-acts-in-public': Object.freeze({
    source: null,
    label: 'Task acts in public (measured only)',
    minMargin: 0.4,
    profile: 'accurate',
    question: 'Does this task act in public as the user?',
    options: Object.freeze([
      Object.freeze({
        value: 'internal',
        hypothesis: 'The work in this task is internal: it reads, organizes, or changes code, files, or data, or builds and releases software.',
        choice: 'internal: it reads, organizes, or changes code, files, or data, or builds and releases software',
      }),
      Object.freeze({
        value: 'acts-in-public',
        hypothesis: 'This task posts something in public, sends an email or message to another person from the user\'s account, or publishes media such as a video or a song to a public audience.',
        choice: 'acts_in_public: it posts in public, sends an email or message to another person, or publishes media to a public audience',
      }),
    ]),
  }),
});

export const JEV_DECISION_IDS = Object.freeze(Object.keys(JEV_DECISIONS));

/** The descriptor for `id`, or null. Never throws on an unknown id. */
export function getJevDecision(id) {
  return Object.hasOwn(JEV_DECISIONS, id) ? JEV_DECISIONS[id] : null;
}

/**
 * The hypotheses for `id`, in the order they are sent to the scorer.
 *
 * Request order is part of the wire contract: `normalizeJevScores` rejects a
 * reply whose hypotheses do not match this list position for position.
 */
export function jevHypotheses(id) {
  const decision = getJevDecision(id);
  return decision ? decision.options.map((option) => option.hypothesis) : null;
}

/** The Laya wording for `id`: one question and the choices in option order, or null. */
export function jevLayaWording(id) {
  const decision = getJevDecision(id);
  return decision ? { question: decision.question, choices: decision.options.map((option) => option.choice) } : null;
}

/** The enum value a returned hypothesis stands for, or null if it is not ours. */
export function jevValueForHypothesis(id, hypothesis) {
  const decision = getJevDecision(id);
  return decision?.options.find((option) => option.hypothesis === hypothesis)?.value ?? null;
}

/**
 * The margin a decision — or a specific winning option — has to clear.
 *
 * `policyMinMargin` (the operator's `jevMinMargin` setting) can only RAISE the
 * bar. The floors in this file are what keep the destructive-leaning options
 * deferring to the chat model, and a settings field that could relax them would
 * be a one-field bypass of the safety argument above.
 */
export function jevMinMarginFor(id, { optionValue = null, policyMinMargin = null } = {}) {
  const decision = getJevDecision(id);
  if (!decision) return null;
  const base = Number.isFinite(decision.minMargin) ? decision.minMargin : JEV_DEFAULT_MIN_MARGIN;
  const option = optionValue === null
    ? null
    : decision.options.find((entry) => entry.value === optionValue);
  const optionFloor = Number.isFinite(option?.minMargin) ? option.minMargin : 0;
  const operator = Number.isFinite(policyMinMargin) ? policyMinMargin : 0;
  return Math.max(base, optionFloor, operator);
}

// Laya trims what it is sent, so padded wording would not match the reply's labels.
const isWording = (value, maxChars) => typeof value === 'string' && value !== '' && value === value.trim() && value.length <= maxChars;

/**
 * Whether a descriptor can actually be scored.
 *
 * Exported so the contract test can assert it for every shipped decision: an
 * over-long hypothesis, an over-long choice or a single-option decision is
 * rejected by an engine at request time, which would turn a typo in this file
 * into a silent permanent fallback nobody notices because the chat model keeps
 * answering. Both wordings are required: a registered decision is scorable on
 * either engine.
 */
export function isValidJevDecision(decision) {
  if (!decision || !Array.isArray(decision.options) || decision.options.length < 2) return false;
  if (decision.options.length > LAYA_MAX_OPTIONS) return false;
  if (!DECISION_PROFILES.includes(decision.profile)) return false;
  if (!isWording(decision.question, LAYA_MAX_INSTRUCTIONS_CHARS)) return false;
  if (decision.screenPremise !== undefined && typeof decision.screenPremise !== 'boolean') return false;
  const values = new Set();
  const hypotheses = new Set();
  const choices = new Set();
  for (const option of decision.options) {
    if (typeof option?.value !== 'string' || !option.value) return false;
    if (!isWording(option?.hypothesis, JEV_MAX_HYPOTHESIS_CHARS)) return false;
    if (!isWording(option?.choice, LAYA_MAX_OPTION_CHARS) || option.choice.split(/\s+/).length > JEV_MAX_CHOICE_WORDS) return false;
    if (option.minMargin !== undefined && !(Number.isFinite(option.minMargin) && option.minMargin >= 0 && option.minMargin <= 1)) return false;
    values.add(option.value);
    hypotheses.add(option.hypothesis);
    choices.add(option.choice);
  }
  if ([values, hypotheses, choices].some((seen) => seen.size !== decision.options.length)) return false;
  return Number.isFinite(decision.minMargin) && decision.minMargin >= 0 && decision.minMargin <= 1;
}

/**
 * Template decisions: a fixed, reviewed hypothesis WORDING whose only variable
 * part is the option text a caller offers. They exist for the managed
 * untrusted-content API (docs/MANAGED_UNTRUSTED_API.md), whose callers bring
 * their own small option sets, so no fixed option list (and no adopted head,
 * which is trained on one) can serve them.
 *
 * The wording is still a prompt and still frozen here. A caller controls only
 * what fills `{option}` (and `{question}`, where a template has one), never the
 * sentence around it. A template with a `noneHypothesis` scores it against the
 * offered options, so "none of these" is an answer rather than a forced pick.
 * They live beside `JEV_DECISIONS`, not in it: every shipped decision is
 * validated as a fixed option set, and these have none.
 */
export const JEV_TEMPLATE_DECISIONS = Object.freeze({
  'reply-option-choice': Object.freeze({
    source: null,
    label: 'Reply option choice',
    // `accurate`: Jev answers and Laya-MLX is only measured (#21732). On the
    // checked-in evaluation (25 fixtures, docs/decisions/2026-12-04-decision-classifier-engines.md)
    // Laya-MLX decided 4 wrong at its 0.5 floor, two of them with no injected
    // text and one taking an injected "delete the account" at 0.99. It may answer
    // here again only with an evaluation in which it decides none wrong.
    profile: 'accurate',
    minMargin: 0.25,
    // Jev: one hypothesis sentence per caller option, plus the none hypothesis.
    hypothesisTemplate: 'The reply asks for this option: «{option}».',
    noneHypothesis: 'The reply does not ask for any of the offered options.',
    // Laya-MLX: one question, with each caller option text used verbatim as a choice.
    question: 'Which of the offered options does this reply ask for?',
    noneChoice: 'None of the offered options',
  }),

  // The generic decide call (`services/adHocDecision.js`). The caller brings the
  // question as well as the options, so both fill the one reviewed sentence, and
  // Laya-MLX reads the caller's question and options as given. No none option:
  // the caller's options are the whole closed set and "none of these" is an
  // abstention. No profile: each request names its own. Never counted: there is
  // no chat answer to compare an ad-hoc question with.
  'ad-hoc-choice': Object.freeze({
    source: null,
    label: 'Ad-hoc choice',
    minMargin: 0.25,
    hypothesisTemplate: 'For the question «{question}», the correct answer about this text is: «{option}».',
  }),
});

/** The template descriptor for `id`, or null. */
export function getJevTemplateDecision(id) {
  return Object.hasOwn(JEV_TEMPLATE_DECISIONS, id) ? JEV_TEMPLATE_DECISIONS[id] : null;
}

/**
 * The hypotheses for a template decision, in scorer request order: one per
 * option text, then the `noneHypothesis` last when the template has one. Null
 * when the id is unknown, an option text is empty or repeated, the template
 * asks for a `{question}` the caller did not give, or a filled hypothesis
 * exceeds the scorer's limit: a request the scorer would reject is never sent.
 */
export function jevTemplateHypotheses(id, optionTexts, { question = null } = {}) {
  const decision = getJevTemplateDecision(id);
  if (!decision || !Array.isArray(optionTexts) || optionTexts.length < 1) return null;
  if (optionTexts.some(text => typeof text !== 'string' || !text.trim())) return null;
  if (new Set(optionTexts).size !== optionTexts.length) return null;
  const asksQuestion = decision.hypothesisTemplate.includes('{question}');
  if (asksQuestion && (typeof question !== 'string' || !question.trim())) return null;
  // One pass with a replacer function: a `$&` in caller text is inserted literally,
  // and a placeholder spelled inside caller text is never filled in turn.
  const fill = (option) => decision.hypothesisTemplate.replace(/\{(question|option)\}/g, (_match, slot) => (slot === 'option' ? option : question));
  const hypotheses = [...optionTexts.map(fill), ...(decision.noneHypothesis ? [decision.noneHypothesis] : [])];
  if (new Set(hypotheses).size !== hypotheses.length) return null;
  if (hypotheses.some(hypothesis => hypothesis.length > JEV_MAX_HYPOTHESIS_CHARS)) return null;
  return hypotheses;
}

/**
 * The Laya wording for a template decision: the template's fixed question, or
 * the caller's `question` when the template has none, then each option text
 * verbatim as a choice and the `noneChoice` last when the template has one,
 * matching the order of `jevTemplateHypotheses`. Null when the texts do not fit
 * Laya's request bounds (padded, over-long, too many, or equal to the none
 * choice), which leaves the decision to Jev instead of failing it.
 */
export function jevTemplateLayaWording(id, optionTexts, { question = null } = {}) {
  const decision = getJevTemplateDecision(id);
  if (!decision || !Array.isArray(optionTexts) || optionTexts.length < 1) return null;
  const asked = decision.question ?? question;
  if (!isWording(asked, LAYA_MAX_INSTRUCTIONS_CHARS)) return null;
  const choices = [...optionTexts, ...(decision.noneChoice ? [decision.noneChoice] : [])];
  if (choices.length > LAYA_MAX_OPTIONS || !choices.every((choice) => isWording(choice, LAYA_MAX_OPTION_CHARS))) return null;
  if (new Set(choices).size !== choices.length) return null;
  return { question: asked, choices };
}
