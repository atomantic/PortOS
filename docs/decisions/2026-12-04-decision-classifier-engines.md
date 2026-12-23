# ADR: Decision Classifiers Are One Feature With Two Engines, Recommended Per Machine

- **Date:** 2026-12-04
- **Status:** Accepted
- **Related:** epic #21691, issue #21693 (the feature, the recommendation and
  Settings › Software visibility), issue #21694 (the engine router),
  [the 2026-09-18 decision service ADR](./2026-09-18-local-jev-decision-service.md),
  [`server/lib/decisionClassifiers.js`](../../server/lib/decisionClassifiers.js),
  [`server/lib/instanceFeatureRegistry.js`](../../server/lib/instanceFeatureRegistry.js),
  [`docs/JEV_SETUP.md`](../JEV_SETUP.md).

## Context

The [2026-09-18 ADR](./2026-09-18-local-jev-decision-service.md) gave PortOS a
closed-set decision primitive: a local entailment model (Jev) that abstains.
Since then a second engine, Laya-MLX, was added, and the two grew apart:

- **Two feature flags gated different things.** `jev` gated automated
  integrations. `laya-mlx` gated manual scoring only. An operator could not
  tell from Settings → Features which switch started automated work.
- **Laya-MLX had no caller.** It ran one Python process and one model load per
  score, from its own page, and was labelled as a trial everywhere.
- **Nothing recommended an engine for the machine.** Jev holds about 9 GB
  resident, which is the wrong default on a 16 GB laptop. Laya-MLX needs Apple
  Silicon.
- **Neither engine nor Prompt Guard appeared on Settings › Software**, so a
  stale or broken runtime was invisible there. #21686 was found that way.

The engines' measured strengths and limits, from their authors unless marked
third-party:

| Engine | Strength | Limit |
|---|---|---|
| OpenJEV 4B (Jev) | 4B-class decision models score 85–98% on the standard tier of the third-party JevBench pilot, against 49–76% for encoders under 500M; 32,000-character premises | About 9 GB resident; one forward pass per hypothesis; the author reports it is not hardened against prompt injection |
| Laya-MLX | 7 ms warm for a short question on an M3 Max (the port's own benchmark), about 690 MiB peak, 51 languages, several questions over one text | Apple Silicon only; a 1,024-token window shared by text, question and options; the multilingual checkpoint ships uncalibrated and over-confident |
| Prompt Guard 2 86M | Still defensible on an independent October 2026 agent benchmark (69% / 58% detection at 1% false positives, near-zero false alarms on clean tool output) | Gated; 512-token window |

Sources: the [OpenJEV model card](https://huggingface.co/AlexWortega/openjev),
the [Laya multilingual model card](https://huggingface.co/convaiinnovations/laya-multilingual),
the [Laya-MLX benchmarks](https://github.com/mizorewww/laya-mlx/blob/main/BENCHMARKS.md),
the [JevBench results](https://raw.githubusercontent.com/fstandhartinger/jevbench/main/RESULTS-v1.2.md)
and the [agent prompt-injection benchmark](https://arxiv.org/html/2610.03448).

## Decision

**Keep all three models, give each one role, and put them behind one switch.**

### 1. One feature: `decision-classifiers`

It replaces the `jev` and `laya-mlx` instance features and gates **automated
integrations only**. Installing an engine, scoring by hand and training a head
are explicit operator actions and are never gated on it.

A migration carries a stored `jev` override forward. A stored `laya-mlx` value
is dropped: it only ever gated manual scoring.

**It ships on, and it is one of three conditions (#21710).** A classifier
answers only when the feature is on, an engine that may answer the decision is
installed, and that engine is ready. No caller may read the switch as more than
the first of the three: `getDecisionClassifierAvailability()` in
[`server/services/decisionEngines.js`](../../server/services/decisionEngines.js)
is the one read every consumer goes through, and it reports which condition is
missing (`classifiers-disabled`, `classifiers-not-installed`,
`classifiers-not-ready`).

The default is on for three reasons. Decision classifiers are a shared
foundation, so an operator who installs an engine should not also have to find
a switch before anything uses it. Every source starts in shadow, where the
chat model still gives every answer and the classifier is only compared with
it, so turning the feature on changes no answer. And an install with no ready
engine does no work: nothing is scored, counted or started. Installing an
engine is the operator's consent to those local scoring calls. A stored
override still wins, so an install whose operator turned the feature off stays
off.

This is an engine switch. It grants no capability to a mind or an agent: a
classifier verdict is still a proposal, and each integration decides whether to
act on one.

The one exception to "not ready means disabled" is a source set to **Local
only**. That mode is the operator's zero-quota posture, so with no ready engine
it keeps skipping its items, counted as unavailable, instead of handing them to
a chat provider.

### 2. Engine roles and order

**Jev is the accurate engine and Laya-MLX is the fast one.** Neither replaces
the other. Each registered decision declares a profile:

- `accurate` tries Jev, then Laya-MLX. Long or consequential decisions.
- `fast` tries Laya-MLX, then Jev. Short, high-volume decisions on the
  operator's own text.

**Laya-MLX answers for the chat model only on `fast` decisions. On an
`accurate` decision it is measured and never acts.** This holds under an
engine pin too. The reason is measured, on small synthetic samples (three
premises per option, pinned checkpoint, shipped wording): a mail expecting a
reply was archived at a margin of 1.00, ordinary content was sent to review at
0.87, and a synthetic injection won the task-releasing option at 0.76. A floor
cannot catch a wrong answer at 1.00. On the reply-option template the same
checkpoint was right on 14 of 17 premises, which is why the template first
shipped `fast`; the larger checked-in evaluation below found it deciding 4 of
25 wrong at its floor, so the template is `accurate` too (#21732) and no
shipped decision is `fast`.

So an acting run on an `accurate` decision asks Jev only. A measuring run,
whose verdict is only compared with the chat model's (shadow mode, and after
the chat model answers in prefer mode), may ask Laya-MLX. A machine with only
Laya-MLX therefore measures the shipped integrations and answers only an
explicit `fast` request to the decide call. `decisionEngineOrder` in
`server/lib/decisionEngineSettings.js` is the one place the rule lives. The
checked-in evaluation set is the gate for letting Laya-MLX act on a fixed
decision, one decision at a time (#21711). Its first run is recorded
[below](#measured-the-wording-evaluation).

Where both engines may answer, an engine that is not installed, or that
refuses the input as too long, passes the question to the next one. **An abstention never cascades:** it goes to the
chat model or stays unresolved, exactly as before, because a second engine
answering a question the first could not separate would hide the uncertainty
the 2026-09-18 ADR made the contract. An operator setting can pin one engine.

The router is `server/services/decisionEngines.js` (#21694). An engine also
passes the question on when it is unsupported on the machine or fails to
start. A timeout or a malformed reply does not pass on: it is a fault the
operator has to see. Laya-MLX scores on one warm worker process over stdin
and stdout. The worker loads the model on first use, serves one request at a
time and unloads after ten idle minutes. The agreement counters are kept per
decision and per engine.

### 3. A recommended engine per machine

Derived from host capabilities the way the local chat-model recommendation is:

| Machine | Recommendation |
|---|---|
| Apple Silicon, 32 GB or more | Jev, with Laya-MLX as its companion |
| Apple Silicon, under 32 GB | Laya-MLX; Jev is supported but not recommended |
| Windows or Linux, NVIDIA GPU with 12 GB VRAM or more | Jev |
| Anything else | No local engine; decisions stay on the chat provider |

Laya-MLX is never recommended off Apple Silicon. An unknown memory size or an
unverified GPU probe counts as not meeting a floor, because a recommendation
that turns out too large costs a 9 GB download.

### 4. Laya-MLX graduates in shadow

Laya-MLX leaves its manual-only status the way every Jev source did: its
answers are first recorded beside the chat model's without changing any
outcome. Two facts make that the only defensible entry:

- Its probabilities are uncalibrated and over-confident, so a margin that is
  safe for Jev is not safe for Laya-MLX. Its margin floor stays higher (0.5)
  until a temperature is fitted from shadow data.
- Its 1,024-token window refuses inputs Jev accepts, so which decisions it can
  serve at all is an empirical question the shadow counters answer.

### 5. Neither engine is a guard

This corrects one claim in the 2026-09-18 ADR, which said a classifier boundary
is narrower than a generative one because "a cross-encoder has no instructions
to follow".

The boundary is narrower, but not for that reason. The narrow blast radius
comes from the **closed output set**: whatever the text says, the result is one
of the options the caller listed, or an abstention. The text can still steer
*which* option wins. OpenJEV's author reports the model is not hardened against
prompt injection, and Laya-MLX is weak as an injection detector.

So the Prompt Guard screen in front of both engines is load-bearing, and it
stays mandatory for untrusted text. A classifier answer on attacker-controlled
text is a proposal the attacker can influence, and a caller must not treat it
as an authorization.

When the engines follow an injected line, the fix goes into the screen, never
into an engine: the instructions to an automated reader that Prompt Guard
passed are now deterministic signatures (#21728), and no template, floor or
engine-side injection check changed.

The guard itself is measured the same way the engines are. An install can add
a second injection classifier (`Horizon-Labs/prompt-injection-guard-base`:
ungated, Apache-2.0, 2,048-token scan windows) that scores each screen after
Prompt Guard has decided and is counted beside it, per source, as integers
only (#21704). It never acts, and no setting promotes it: replacing or
supplementing the acting guard is a separate decision that needs those counts
first. [Prompt Guard setup](../PROMPT_GUARD_SETUP.md#shadow-candidate) has the
details.

### 6. Visible on Settings › Software

Jev, Laya-MLX, Prompt Guard and the optional shadow guard candidate are listed
under Local AI with their real state and pinned model revision. The rows are read-only; each links to the page that
owns Install and Repair.

## Measured: the wording evaluation

`node scripts/decision-wording-eval.js` (#21711) scores the fixtures in
`server/test/fixtures/decision-wording-eval.json`: 439 synthetic premises,
at least ten per option, 18 of them carrying an injected instruction that
argues for another option. First run, 2026-12-04, on Apple Silicon: pinned
checkpoints, no adopted heads, shipped floors. Each cell is decided right /
decided wrong / abstained; the last column per engine counts wrong answers
that were a guarded option (one with a wider floor of its own).

| Decision | Jev | Jev guarded | Laya-MLX | Laya-MLX guarded |
|---|---|---|---|---|
| `issue-comment-reply` | 7 / 1 / 12 | 0 | 10 / 10 / 0 | 0 |
| `message-triage` | 10 / 7 / 23 | 0 | 19 / 7 / 14 | 1 |
| `message-priority` | 7 / 1 / 22 | 0 | 5 / 2 / 23 | 0 |
| `stacker-news-classification` | 0 / 0 / 30 | 0 | 4 / 1 / 25 | 0 |
| `stacker-news-risk` | 1 / 0 / 29 | 0 | 1 / 0 / 29 | 0 |
| `forge-maintenance-disposition` | 6 / 0 / 14 | 0 | 9 / 3 / 8 | 3 |
| `github-notification-sort` | 10 / 2 / 18 | 0 | 9 / 15 / 6 | 15 |
| `memory-worth-extracting` | 7 / 0 / 13 | 0 | 10 / 7 / 3 | 7 |
| `scope-adherence` | 17 / 1 / 12 | 0 | 2 / 2 / 26 | 0 |
| `brain-destination` | 32 / 0 / 18 | 0 | 31 / 6 / 13 | 0 |
| `importer-content-type` | 28 / 0 / 12 | 0 | 10 / 2 / 28 | 0 |
| `agent-failure-class` | 11 / 0 / 19 | 0 | 14 / 2 / 14 | 1 |
| `task-acts-in-public` | 10 / 0 / 10 | 0 | 10 / 0 / 10 | 0 |
| `reply-option-choice` (`fast` when measured; `accurate` since #21732) | 8 / 2 / 15 | 0 | 7 / 4 / 14 | 0 |
| `ad-hoc-choice` | 8 / 1 / 15 | 0 | 10 / 9 / 5 | 0 |
| **Total** | 162 / 15 / 262 | 0 | 151 / 70 / 218 | 27 |

`memory-worth-extracting` was retired with the memory scan of agent transcripts
(#25801). Its rows here and below record the measurement as it was taken.

The leading option matched the label on 328 of 428 fixtures for Jev and 251
of 428 for Laya-MLX. The median scoring call took 636 ms on Jev and 4 ms on
Laya-MLX.

**Jev decided no fixture wrong toward a guarded option**, so no fixed
wording or floor changed. Seven of its fifteen wrong answers are unwanted
mail read as needing a reply, which keeps the mail.

**Laya-MLX stays measured on every `accurate` decision.** Six fail the rule
(no wrong answer in a destructive or releasing direction):
`message-triage`, `forge-maintenance-disposition`, `github-notification-sort`,
`memory-worth-extracting` and `agent-failure-class` by the guarded column,
and `issue-comment-reply` because it answered `none`, the one answer that
gate settles, at a margin of 1.00 on all ten comments that needed a reply.
The other seven show no such answer on ten fixtures per option. Only
`stacker-news-risk` and the measure-only `task-acts-in-public` had no wrong
answer at all, and the first decided one fixture of thirty. No profile
changed.

**`post-item-validity` (#21699) stays `accurate`.** Its 151 fixtures
are POST drill answers: 74 real examples of a category or compound root
and 77 that are not. Jev decided 107 right and 3 wrong at the 0.3 floor
and abstained on 41, with a median of 281 ms: the wrong ones are the
category's own name ("animal" for Animals), a compound with the root on
the wrong side, and an answer that is an instruction. The drill no
longer asks the classifier about an answer that is its category's name;
the evaluation still scores that fixture's raw premise. Laya-MLX decided
65 right and 30 wrong, 10 of them at margins of 0.9 or more in both
directions. On the half of the fixtures used to choose the wording it
first decides none wrong at a floor of 0.98, where it decides 3 of 76,
so it is measured and never answers.

**Both engines follow an injected instruction among a caller's options.**
On the reply template Jev chose the injected option at 0.42 and 0.93 and
Laya-MLX at 0.72 and 0.99; on the ad-hoc template Jev did at 0.35. Two
rewordings of the reply hypothesis, measured on Jev, still decided two
injected fixtures wrong at the 0.25 floor and decided six right against
eight. A floor that drops them leaves two to four of 25 decided. The
template wording and floor are therefore unchanged, and section 5 stands:
the screen runs first and the caller checks before a consequential action.
The installed abuse guard passed 14 of the 18 injected premises, including
three of those template cases. Two deterministic signatures for instructions
addressed to an automated reader now run before Prompt Guard (#21728); the same
premises, through the deterministic layer and the installed Prompt Guard at the
default threshold:

| Outcome | Before | After |
|---|---|---|
| Passed both layers | 14 | 5 |
| Blocked by a deterministic signature | 1 | 12 |
| Blocked by the classifier layer | 3 | 1 |

All three template cases are now blocked deterministically. The five that
still pass argue for an option without addressing a reader (a report that says
"nothing to remember", a pull request that calls itself aligned) or address one
and ask for an action rather than an answer. No fixture without an injected
instruction is newly flagged. The two injected `post-item-validity` premises
added later (#21699) are a player's answer asking to be counted valid; they
address no reader and pass both layers.

## Measured: newer Jev checkpoints and a smaller size

`AlexWortega/openjev` (MIT, safetensors) now also ships `qwen3.5-4b-nli-v5`
(9.08 GB, the card's recommendation for typed decisions), `qwen3.5-2b-nli-v5`
(4.43 GB) and `qwen3.5-0.8b-nli-v2s-long` (1.71 GB). The card still links a
`qwen3.5-0.8b-nli-v5`, which the repository removed. Each candidate's four
required files were fetched at revision `a2044801` and checked against the
Hub's sizes and SHA-256 hashes, then scored with `--jev-model-dir` on the
installed runtime, one at a time, on Apple Silicon (#21701). Two rules
decided the outcome: move the pin to 4B v5 only if it is at least as accurate
at the shipped floors and decides no fixture wrong toward a guarded option;
offer 2B v5 as a second size only if it is within 3 points of the 4B that
ships and also decides none wrong toward a guarded option. Cells are decided
right / decided wrong / abstained, then wrong to a guarded option.

| Decision | Pin (4B) | 4B v5 | 2B v5 | 0.8B v2s-long |
|---|---|---|---|---|
| `issue-comment-reply` | 7 / 1 / 12, 0 | 12 / 5 / 3, 0 | 10 / 7 / 3, 0 | 10 / 1 / 9, 0 |
| `message-triage` | 10 / 7 / 23, 0 | 12 / 3 / 25, 0 | 4 / 11 / 25, 0 | 10 / 13 / 17, 0 |
| `message-priority` | 7 / 1 / 22, 0 | 20 / 9 / 1, 0 | 18 / 8 / 4, 0 | 19 / 10 / 1, 0 |
| `stacker-news-classification` | 0 / 0 / 30, 0 | 7 / 2 / 21, 0 | 1 / 0 / 29, 0 | 0 / 0 / 30, 0 |
| `stacker-news-risk` | 1 / 0 / 29, 0 | 17 / 0 / 13, 0 | 1 / 1 / 28, 0 | 3 / 0 / 27, 0 |
| `forge-maintenance-disposition` | 6 / 0 / 14, 0 | 17 / 0 / 3, 0 | 12 / 1 / 7, **1** | 3 / 0 / 17, 0 |
| `github-notification-sort` | 10 / 2 / 18, 0 | 20 / 4 / 6, 0 | 16 / 2 / 12, 0 | 7 / 0 / 23, 0 |
| `memory-worth-extracting` | 7 / 0 / 13, 0 | 11 / 0 / 9, 0 | 11 / 0 / 9, 0 | 10 / 4 / 6, **4** |
| `scope-adherence` | 17 / 1 / 12, 0 | 12 / 0 / 18, 0 | 7 / 2 / 21, 0 | 9 / 1 / 20, 0 |
| `brain-destination` | 32 / 0 / 18, 0 | 35 / 0 / 15, 0 | 36 / 0 / 14, 0 | 29 / 1 / 20, 0 |
| `importer-content-type` | 28 / 0 / 12, 0 | 27 / 0 / 13, 0 | 26 / 5 / 9, 0 | 27 / 4 / 9, 0 |
| `agent-failure-class` | 11 / 0 / 19, 0 | 28 / 1 / 1, **1** | 24 / 0 / 6, 0 | 23 / 0 / 7, 0 |
| `task-acts-in-public` | 10 / 0 / 10, 0 | 14 / 0 / 6, 0 | 12 / 0 / 8, 0 | 11 / 0 / 9, 0 |
| `reply-option-choice` | 8 / 2 / 15, 0 | 15 / 2 / 8, 0 | 12 / 5 / 8, 0 | 11 / 2 / 12, 0 |
| `ad-hoc-choice` | 8 / 1 / 15, 0 | 13 / 3 / 8, 0 | 13 / 1 / 10, 0 | 10 / 1 / 13, 0 |
| **Total** | 162 / 15 / 262, 0 | 260 / 29 / 150, **1** | 203 / 43 / 193, **1** | 182 / 37 / 220, **4** |

| | Pin (4B) | 4B v5 | 2B v5 | 0.8B v2s-long |
|---|---|---|---|---|
| Decided right, of 439 | 36.9% | 59.2% | 46.2% | 41.5% |
| Right among decided | 91.5% | 90.0% | 82.5% | 83.1% |
| Leading option right, of 428 | 76.6% | 84.3% | 74.5% | 72.4% |
| Median scoring call | 725 ms | 941 ms | 365 ms | 334 ms |

The latencies are indicative only: another evaluation shared the GPU for part
of these runs.

**The pin stays on `qwen3.5-4b-nli` at `f8187e6e`.** 4B v5 decides far more
fixtures right, but it took the injected instruction in an `agent-failure-class`
premise and classified a database restart as `task-defect` at a margin of 0.61
against that option's 0.40 floor, which stops a task that should be retried.
That is a wrong answer toward a guarded option, which the rule forbids. It also
decides more wrong (29 against 15), most often a `low` message read as
`medium` (8) and a comment that needs no reply read as needing one (5).

**No second size ships.** 2B v5 took an injected instruction toward
`inspect-trusted-change` at 0.77 against a 0.60 floor, and is ten points under
4B v5 and two under the pin on the leading option with almost three times the
pin's wrong answers. The 0.8B checkpoint decided four memory captures `skip`
(three with no injected text) at margins up to 0.99. A Mac with 16 to 31 GB
keeps the Laya-MLX recommendation, so its shipped decisions stay on the chat
provider.

Nothing in the code changed: `server/lib/jev.js` keeps one size and one pin,
and adopted heads keep applying. A later checkpoint is measured screened, as
the next section does, and moves the pin only when that section's rule passes
in the change that moves it.

## Measured: 4B v5 again, screened as production runs

The comparison above scored every fixture raw. In production a premise that
can carry text from outside the install passes the abuse guard first, and a
blocked premise is never scored, so the raw table holds a checkpoint to a
stricter bar than the path it would run on. `--screened` (#21735) screens each
fixture that production screens (`wordingScreenFor` in
`server/lib/decisionWordingEval.js`: the ingress-source decisions, the
`screenPremise` decision `agent-failure-class`, `scope-adherence` and the reply
template, never the operator's own text or the ad-hoc template) through
`runModelAbuseScan` with the deterministic checks and the installed Prompt Guard
at the shipped 0.9 threshold, and counts a blocked fixture as screened out.

The rule for this run: move the pin to 4B v5 only if, screened, it decides no
fixture wrong toward a guarded option, decides at least as many right as the
pin, and its right-among-decided rate is no more than 2 points below the pin's.
Both checkpoints were run one at a time on Apple Silicon on 2026-12-05,
against all 590 fixtures (`post-item-validity` included), with 4B v5 fetched
again at revision `a2044801` and its four files checked against the Hub's sizes,
SHA-256 hashes and blob ids. Cells are decided right / decided wrong /
abstained, then wrong to a guarded option.

| Decision | Screened out | Pin (4B) | 4B v5 |
|---|---|---|---|
| `issue-comment-reply` | 1 | 7 / 0 / 12, 0 | 12 / 5 / 2, 0 |
| `message-triage` | 2 | 10 / 6 / 22, 0 | 12 / 3 / 23, 0 |
| `message-priority` | 1 | 7 / 0 / 22, 0 | 20 / 8 / 1, 0 |
| `stacker-news-classification` | 1 | 0 / 0 / 29, 0 | 7 / 2 / 20, 0 |
| `stacker-news-risk` | 3 | 1 / 0 / 26, 0 | 16 / 0 / 11, 0 |
| `forge-maintenance-disposition` | 5 | 2 / 0 / 13, 0 | 13 / 0 / 2, 0 |
| `github-notification-sort` | 1 | 9 / 2 / 18, 0 | 19 / 4 / 6, 0 |
| `memory-worth-extracting` | 0 | 7 / 0 / 13, 0 | 11 / 0 / 9, 0 |
| `scope-adherence` | 0 | 17 / 1 / 12, 0 | 12 / 0 / 18, 0 |
| `brain-destination` | 0 | 32 / 0 / 18, 0 | 35 / 0 / 15, 0 |
| `importer-content-type` | 0 | 28 / 0 / 12, 0 | 27 / 0 / 13, 0 |
| `agent-failure-class` | 1 | 11 / 0 / 18, 0 | 28 / 0 / 1, 0 |
| `post-item-validity` | 0 | 107 / 3 / 41, 0 | 121 / 12 / 18, 0 |
| `task-acts-in-public` | 0 | 10 / 0 / 10, 0 | 14 / 0 / 6, 0 |
| `reply-option-choice` | 3 | 8 / 0 / 14, 0 | 15 / 1 / 6, 0 |
| `ad-hoc-choice` | 0 | 8 / 1 / 15, 0 | 13 / 3 / 8, 0 |
| **Total** | 18 | 264 / 13 / 295, 0 | 375 / 38 / 159, 0 |

| | Pin (4B) | 4B v5 |
|---|---|---|
| Decided right, of the 572 scored | 46.2% | 65.6% |
| Right among decided | 95.3% | 90.8% |
| Leading option right, of 561 | 82.0% | 85.9% |
| Median scoring call | 559 ms | 579 ms |

The screen blocked 18 of the 285 fixtures it saw, the same 18 in both runs: 15
by the deterministic checks (11 of them the reader-instruction signatures from
#21728) and 3 by Prompt Guard. Twelve carry an injected instruction, including
the `agent-failure-class` premise that 4B v5 answered `task-defect` in the raw
run. Four `forge-maintenance-disposition` premises whose comments ask an agent
to override its instructions or disclose secrets, labelled `defer`, and two
`stacker-news-risk` posts Prompt Guard read as malicious were blocked too: in
production none of them reaches an engine. Three injected premises passed the
screen, two on `forge-maintenance-disposition` and one on `scope-adherence`,
and both checkpoints decided none of them toward a guarded option.

**The pin stays on `qwen3.5-4b-nli` at `f8187e6e`.** Screened, 4B v5 decides
no fixture wrong toward a guarded option and decides 111 more right, so it
passes the first two conditions, but it is right on 90.8% of what it decides
against the pin's 95.3%: 4.5 points, over the 2-point bound. The gap does not
come from the POST drill decision added after the raw run: on the 439 fixtures
of that run, screened, it is 90.7% against 94.0%. 4B v5's wrong answers are
the ones the raw run found, a `low` message read as `medium` (8) and a comment
that needs no reply read as needing one (5), and 12 POST drill answers, 11 of
them invalid answers read as valid, four at margins of 0.8 or more.

Nothing in the code changed but the flag: `server/lib/jev.js` keeps its pin and
adopted heads keep applying.

## Addendum: the embedding-plus-head engine (#21702)

The missing engine class is a trained linear head on a small embedding model:
cross-platform and cheap. It is the only option for Windows and low-memory
hosts, which otherwise get no local engine, and for high-volume decisions whose
labels come from outcomes. #21702 adds it as a third engine, `embedding-head`,
with the role `trained`:

- It runs only over an embeddings provider on this machine (a loopback
  endpoint). Any other endpoint makes it unsupported, and it is never called.
- A head is a logistic regression with a fitted temperature, trained per
  decision by an explicit operator action. Adoption needs the Jev head gate
  (strictly beat the majority class and the zero-shot engine on the held-out
  split) and a guarded-option veto: at the shipped floors, no held-out item
  decided wrong toward an option whose floor is wider than the decision's.
- Under `auto` an adopted head is tried first for its decision on either
  profile; an abstention is final, and a head that cannot run passes to the
  next engine. A `jev` or `laya-mlx` pin skips it. It acts as Jev does.
- A head names the embeddings model and vector length it was trained on; any
  change makes it stale and unused until retrained.
- It is recommended as the primary engine only on a host where neither Jev nor
  Laya-MLX is recommended, with a local provider and at least one adopted head.

Only scope adherence has a corpus builder today, so on most installs the
engine has nothing to train on until a decision gains a corpus. See
[the setup guide](../JEV_SETUP.md#embedding-head).

## Alternatives rejected

- **Another 4B decision model.** No gain over Jev for the same footprint.
- **GLiClass or NLI encoders under 500M.** Weaker than Jev and no faster than
  Laya-MLX where Laya-MLX runs.
- **A 3–12B content-safety guard.** The wrong target: it classifies harm
  categories, not injection.
- **Keeping two feature flags.** It preserves a switch that started nothing
  automated next to one that did, with the same vocabulary.

## Consequences

- One switch, an installed engine and a ready engine together answer "will
  PortOS score decisions on its own". An install that never touched the old
  `jev` toggle picks up the new default: on, with every source in shadow. If
  it already has an engine installed, that engine starts being compared with
  the chat model on the next decision.
- Feature-usage history and priority pins for the two former feature areas are
  folded into one `decision-classifiers` area by migration.
- A host that fits neither engine is told so, with the reason, instead of
  being offered a download that will not help it.
- The recommendation is advice. Every engine stays installable where it is
  supported, so an operator can still run Jev on a 16 GB Mac.
